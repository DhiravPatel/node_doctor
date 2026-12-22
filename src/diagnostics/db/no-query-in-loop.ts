import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getMethodName, getReceiverName, isFunctionLike, runsPerIteration } from "../../core/ast.ts";
import { collectDescendants } from "../../core/walk.ts";
import { constInitializer } from "../../core/scope.ts";
import { isDbReceiver } from "../../core/db-receiver.ts";
import { QUERY_METHODS } from "../../core/signals.ts";

/**
 * A database query inside a loop — the N+1. One query to list, then one query
 * per row: N round trips inside a single request, each holding a pool
 * connection. Invisible with five rows, catastrophic with five thousand.
 *
 * Uses *segment-aware* receiver matching to avoid the historical FP where the
 * token `em` (TypeORM's EntityManager) matched inside "it-em-s" and flagged
 * `items.find()`. Short hints must match a whole segment; longer hints may match
 * a sub-segment (`orderRepo` → `repo`).
 *
 * ❌ for (const o of orders) { o.items = await db.orderItem.findMany({ where: { orderId: o.id } }); }
 * ✅ const orders = await db.order.findMany({ include: { items: true } });
 * ✅ for (const o of orders) { const m = lookupTable.find((r) => r.id === o.id); }  // Array.find
 *
 * ## Loops that are not an N+1 (corpus-measured)
 *
 * An N+1 is one query PER ELEMENT of a collection. Measured on a 64k-file
 * corpus, four loop shapes that issue a query per iteration are something else,
 * and each is silent:
 *
 *  1. AT MOST ONCE — an unconditional `return`/`throw`/`break` follows the query
 *     (with no `continue` between), so the loop ends the first time it runs:
 *     a retry-on-conflict loop, "find the matching token, consume it, return".
 *  2. STRIDE LOOP — `for (…; i += BATCH)` walks a collection in slices; a query
 *     per slice (`insert(…).values(records.slice(i, i + BATCH))`) IS the
 *     batching fix, as is a per-chunk progress write.
 *  3. PAGINATED READ in a `while`/`do…while`/counting loop — `skip`/`take`/
 *     `offset`/`cursor`, a `.limit()`/`.offset()` chain, or SQL with `LIMIT`
 *     (directly or one binding away): paging through a table, or
 *     `DELETE … LIMIT n` until nothing is left. Batching done right.
 *  4. COUNTING LOOP NOT INDEXING ANYTHING — a `for (let depth = 0; …)` whose
 *     query never reads the counter, directly or through a binding derived from
 *     it: a bounded walk up a parent chain (each step needs the previous
 *     answer, so it cannot be batched), or a fixed number of attempts.
 *     `const u = users[i]; find(u.id)` still reaches `i` and still fires.
 *
 *  5. ONE STATEMENT PER TABLE — `TRUNCATE TABLE "${table}"`: the loop supplies
 *     the table's NAME. An identifier cannot be bound or put in an `IN` list, so
 *     there is no single query to batch into.
 *
 *  6. A LIST FIXED BY THE CODE — `for (const field of ["a", "b", "c"])`,
 *     `Object.keys(ALL_ROLES)`, `for (let i = 0; i < 3; i++)`. The number of
 *     queries is set when the code is written and does not grow with the data,
 *     which is what makes an N+1 dangerous.
 *
 *  7. A LIST OF STATEMENTS — `for (const stmt of statements) await db.query(stmt)`,
 *     `const { query, values } = queries[i]`: the loop supplies the SQL itself.
 *     Each pass runs a different statement (a migration file, a dump being
 *     restored), so there is no one query to batch them into.
 *
 * A `for…of`/`for…in` loop iterates a collection by construction, so only
 * shapes 1, 5, 6 and 7 apply to it.
 */

const LOOP_TYPES = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

/** The nearest enclosing loop, but stop at a function boundary. */
const enclosingLoopInSameFunction = (node: AstNode): AstNode | null => {
  let cur: AstNode | null | undefined = node.parent;
  while (cur) {
    if (isFunctionLike(cur)) return null; // crossed into a nested function
    // The loop's HEAD is not the loop: a `for…of` iterable and a `for` `init`
    // are each evaluated exactly once, so a query there is not an N+1.
    if (LOOP_TYPES.has(cur.type)) return runsPerIteration(node, cur) ? cur : null;
    cur = cur.parent;
  }
  return null;
};

/** Exits that end the loop when they run: return/throw always; an unlabeled break unless a switch intervenes. */
const isLoopExit = (stmt: AstNode, crossesSwitch: boolean): boolean =>
  stmt.type === "ReturnStatement" ||
  stmt.type === "ThrowStatement" ||
  (stmt.type === "BreakStatement" && !stmt.label && !crossesSwitch);

/** Does `stmt` contain a `continue` that targets the enclosing loop (not a nested one)? */
const containsContinue = (stmt: AstNode): boolean =>
  collectDescendants(
    stmt,
    (n) => n.type === "ContinueStatement",
    (n) => isFunctionLike(n) || LOOP_TYPES.has(n.type),
    true,
  ).length > 0;

/**
 * Shape 1: once the query has run, does control unconditionally leave the loop?
 * Climbs from the call to the loop; in each enclosing block, a later sibling that
 * exits — with no `continue` before it — means the query runs at most once.
 */
const runsAtMostOnce = (node: AstNode, loop: AstNode): boolean => {
  // Ancestors strictly between the call and the loop, innermost first.
  const chain: AstNode[] = [];
  for (let n: AstNode | null | undefined = node.parent; n && n !== loop; n = n.parent) chain.push(n);
  let cur: AstNode = node;
  for (const [i, block] of chain.entries()) {
    if (block.type === "BlockStatement" || block.type === "StaticBlock") {
      // A `break` here leaves the loop only if no switch sits between this block and the loop.
      const crossesSwitch = chain.slice(i + 1).some((n) => n.type === "SwitchStatement");
      const body = block.body as AstNode[];
      const at = body.indexOf(cur);
      for (const later of at >= 0 ? body.slice(at + 1) : []) {
        if (isLoopExit(later, crossesSwitch)) return true;
        if (containsContinue(later)) return false;
      }
    }
    cur = block;
  }
  return false;
};

/** Shape 2: `for (…; i += BATCH)` — a stride other than a literal 1. */
const isStrideLoop = (loop: AstNode): boolean => {
  if (loop.type !== "ForStatement") return false;
  const u = loop.update as AstNode | null;
  if (u?.type !== "AssignmentExpression" || (u.operator !== "+=" && u.operator !== "-=")) return false;
  const step = u.right as AstNode;
  return !(step?.type === "Literal" && step.value === 1);
};

const PAGINATION_KEYS = new Set(["skip", "take", "offset", "cursor", "startAfter", "after", "page", "pageSize", "limit"]);
const PAGINATION_METHODS = new Set(["limit", "offset", "skip", "take", "cursor", "range", "paginate", "startAfter"]);
const SQL_PAGE_RE = /\b(?:LIMIT|OFFSET|FETCH\s+(?:NEXT|FIRST))\b/i;

const literalText = (n: AstNode): string | null => {
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral") return ((n.quasis as AstNode[]) ?? []).map((q) => q.value?.cooked ?? q.value?.raw ?? "").join(" ");
  return null;
};

/** Is this expression a page marker: a pagination property or SQL that pages? */
const hasPageMarker = (expr: AstNode, ctx: DiagnosticContext, hops: number): boolean => {
  const hits = collectDescendants(
    expr,
    (n) => {
      if (n.type === "Property" && !n.computed) {
        const k = n.key?.type === "Identifier" ? n.key.name : n.key?.type === "Literal" ? String(n.key.value) : null;
        if (k && PAGINATION_KEYS.has(k)) return true;
      }
      const text = literalText(n);
      return text !== null && SQL_PAGE_RE.test(text);
    },
    isFunctionLike,
    true,
  );
  if (hits.length > 0) return true;
  if (hops <= 0) return false;
  // One binding away: `const paginatedQuery = \`… LIMIT ${n} OFFSET ${o}\``.
  for (const id of collectDescendants(expr, (n) => n.type === "Identifier", isFunctionLike, true)) {
    const binding = ctx.scope.getBinding(id.name, id);
    if (binding?.kind !== "import" && binding?.initNode && binding.initNode !== expr && !isFunctionLike(binding.initNode)) {
      if (hasPageMarker(binding.initNode, ctx, hops - 1)) return true;
    }
  }
  return false;
};

/** Shape 3: is the query paged — by its arguments, or by a `.limit()/.offset()` in its call chain? */
const isPaginatedQuery = (node: AstNode, ctx: DiagnosticContext): boolean => {
  // Walk outward through the fluent chain this call belongs to.
  for (let c: AstNode | null | undefined = node; c?.type === "CallExpression"; ) {
    const m = getMethodName(c);
    if (m && PAGINATION_METHODS.has(m)) return true;
    for (const arg of (c.arguments as AstNode[]) ?? []) if (hasPageMarker(arg, ctx, 1)) return true;
    const member: AstNode | null | undefined = c.parent;
    c = member?.type === "MemberExpression" && member.object === c ? member.parent : null;
  }
  // …and inward, for `db.select().from(t).limit(n)` reported at an inner call.
  const callee = node.callee as AstNode | undefined;
  for (let inner = callee?.type === "MemberExpression" ? (callee.object as AstNode) : null; inner?.type === "CallExpression"; ) {
    const m = getMethodName(inner);
    if (m && PAGINATION_METHODS.has(m)) return true;
    const ic = inner.callee as AstNode | undefined;
    inner = ic?.type === "MemberExpression" ? (ic.object as AstNode) : null;
  }
  return false;
};

/** The counter names a `for` loop's `init` declares or assigns. */
const counterNames = (loop: AstNode): Set<string> => {
  const names = new Set<string>();
  const init = loop.init as AstNode | null;
  if (init?.type === "VariableDeclaration") {
    for (const d of (init.declarations as AstNode[]) ?? []) if (d.id?.type === "Identifier") names.add(d.id.name);
  } else if (init?.type === "AssignmentExpression" && init.left?.type === "Identifier") {
    names.add(init.left.name);
  } else if (init?.type === "SequenceExpression") {
    for (const e of (init.expressions as AstNode[]) ?? []) {
      if (e.type === "AssignmentExpression" && e.left?.type === "Identifier") names.add(e.left.name);
    }
  }
  return names;
};

const isReferenceIdentifier = (n: AstNode): boolean => {
  const p = n.parent;
  if (p?.type === "MemberExpression" && p.property === n && !p.computed) return false;
  if (p?.type === "Property" && p.key === n && !p.computed && !p.shorthand) return false;
  return true;
};

const within = (n: AstNode, outer: AstNode): boolean => n.start >= outer.start && n.end <= outer.end;

/**
 * Shape 4: does `expr` read one of the loop's counters — directly, or through a
 * binding declared inside the loop whose initializer does (`const u = users[i]`)?
 */
const readsCounter = (expr: AstNode, counters: Set<string>, loop: AstNode, ctx: DiagnosticContext, depth: number): boolean => {
  for (const id of collectDescendants(expr, (n) => n.type === "Identifier", undefined, true)) {
    if (!isReferenceIdentifier(id)) continue;
    if (counters.has(id.name)) return true;
    if (depth <= 0) continue;
    const binding = ctx.scope.getBinding(id.name, id);
    const init = binding?.initNode;
    if (!binding || !init || binding.kind === "function" || binding.kind === "class" || binding.kind === "import") continue;
    if (!within(binding.declNode, loop.body as AstNode)) continue;
    if (readsCounter(init, counters, loop, ctx, depth - 1)) return true;
  }
  return false;
};

/** SQL that ends where a table (or other object) name goes, optionally quoted. */
const ENDS_BEFORE_OBJECT_NAME = /\b(?:FROM|INTO|UPDATE|TABLE|VIEW|JOIN|DATABASE|SCHEMA|INDEX|SEQUENCE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?["'`[]?$/i;

/** Shape 5: does the loop supply the name of the table this SQL addresses? */
const namesTableFromLoop = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  let sql = ((node.arguments as AstNode[]) ?? [])[0];
  if (sql?.type === "Identifier") sql = (ctx.scope.resolveIdentifier(sql)?.initNode as AstNode | undefined) ?? sql;
  if (sql?.type !== "TemplateLiteral") return false;
  const quasis = sql.quasis as AstNode[];
  return (sql.expressions as AstNode[]).some(
    (expr, i) =>
      ENDS_BEFORE_OBJECT_NAME.test(String(quasis[i]?.value?.cooked ?? "")) &&
      collectDescendants(expr, (n) => n.type === "Identifier", undefined, true).some((id) => {
        const declaration = isReferenceIdentifier(id) ? ctx.scope.resolveIdentifier(id)?.declNode : null;
        return !!declaration && within(declaration, loop);
      }),
  );
};

/** Methods whose first argument is the statement text, not a filter or an id. */
const STATEMENT_METHODS = new Set(["query", "execute", "exec", "raw", "unsafe", "run"]);
/** String methods that hand back the same statement, adjusted. */
const TEXT_METHODS = new Set(["replace", "replaceAll", "trim", "trimEnd", "toString"]);

/** Shape 7: is this text an element of what the loop walks, rather than SQL written in the loop? */
const comesFromLoopElement = (raw: AstNode | null | undefined, loop: AstNode, ctx: DiagnosticContext, hops: number): boolean => {
  const n = unwrapType(raw);
  if (!n || hops <= 0) return false;
  if (n.type === "ConditionalExpression") {
    return comesFromLoopElement(n.consequent, loop, ctx, hops) && comesFromLoopElement(n.alternate, loop, ctx, hops);
  }
  if (n.type === "MemberExpression") {
    return n.computed ? loop.type === "ForStatement" : comesFromLoopElement(n.object, loop, ctx, hops);
  }
  if (n.type === "CallExpression") {
    return TEXT_METHODS.has(getMethodName(n) ?? "") && comesFromLoopElement(n.callee?.object, loop, ctx, hops);
  }
  if (n.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(n);
  if (!binding || !within(binding.declNode, loop)) return false;
  if (loop.left && within(binding.declNode, loop.left as AstNode)) return true;
  return binding.kind === "const" && comesFromLoopElement(binding.initNode, loop, ctx, hops - 1);
};

const runsListedStatement = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean =>
  STATEMENT_METHODS.has(getMethodName(node) ?? "") &&
  comesFromLoopElement((node.arguments as AstNode[])?.[0], loop, ctx, 4);

/** Counting loops up to this literal bound are a fixed handful of queries. */
const FIXED_COUNT_LIMIT = 20;
const ARRAY_GROWERS = new Set(["push", "unshift", "splice"]);

const unwrapType = (n: AstNode | null | undefined): AstNode | null | undefined =>
  n && (n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression" || n.type === "ParenthesizedExpression")
    ? unwrapType(n.expression as AstNode)
    : n;

/** A literal array or object, or a \`const\` bound to one that nothing grows. */
const isFixedLiteral = (raw: AstNode | null | undefined, ctx: DiagnosticContext, objects: boolean): boolean => {
  const n = unwrapType(raw);
  if (n?.type === "ArrayExpression") return !(n.elements as (AstNode | null)[]).some((e) => !e || e.type === "SpreadElement");
  if (n?.type === "ObjectExpression") return objects && !(n.properties as AstNode[]).some((p) => p.type !== "Property");
  if (n?.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(n);
  const init = constInitializer(binding);
  if (!init || !isFixedLiteral(init, ctx, objects)) return false;
  return !collectDescendants(
    ctx.program,
    (c) =>
      c.type === "CallExpression" &&
      ARRAY_GROWERS.has(getMethodName(c) ?? "") &&
      c.callee?.object?.type === "Identifier" &&
      ctx.scope.resolveIdentifier(c.callee.object) === binding,
  ).length;
};

/** Shape 6: does this loop walk a list whose length the code fixes? */
const iteratesFixedList = (loop: AstNode, ctx: DiagnosticContext): boolean => {
  if (loop.type === "ForOfStatement" || loop.type === "ForInStatement") {
    const right = unwrapType(loop.right as AstNode);
    if (loop.type === "ForInStatement") return isFixedLiteral(right, ctx, true);
    if (isFixedLiteral(right, ctx, false)) return true;
    // `Object.keys(ROLES)` / `.values` / `.entries` of a literal object.
    const callee = right?.type === "CallExpression" ? (right.callee as AstNode) : null;
    return (
      callee?.type === "MemberExpression" &&
      callee.object?.type === "Identifier" &&
      callee.object.name === "Object" &&
      ["keys", "values", "entries"].includes(getMethodName(right) ?? "") &&
      isFixedLiteral((right!.arguments as AstNode[])[0], ctx, true)
    );
  }
  if (loop.type !== "ForStatement") return false;
  const test = loop.test as AstNode | null;
  const bound = test?.type === "BinaryExpression" && (test.operator === "<" || test.operator === "<=") ? (test.right as AstNode) : null;
  return bound?.type === "Literal" && typeof bound.value === "number" && bound.value <= FIXED_COUNT_LIMIT;
};

/** Is this per-iteration query actually an N+1 — one query per element of a collection? */
const isPerElementQuery = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  // A query in a loop's TEST or UPDATE re-runs unconditionally every iteration
  // (`for (…; i < (await db.user.count()); i++)`) — shapes 1, 2 and 4 reason
  // about the BODY and do not apply there.
  // Paging in a `while` condition is idiomatic
  // (`while ((rows = await db.find({ skip, take })).length)`), so only shape 3
  // applies there.
  for (const head of [loop.test, loop.update] as (AstNode | null | undefined)[]) {
    if (head && within(node, head)) {
      const whileLike = loop.type === "WhileStatement" || loop.type === "DoWhileStatement";
      return !(whileLike && isPaginatedQuery(node, ctx));
    }
  }
  if (runsAtMostOnce(node, loop) || namesTableFromLoop(node, loop, ctx)) return false;
  if (iteratesFixedList(loop, ctx) || runsListedStatement(node, loop, ctx)) return false;
  if (loop.type === "ForOfStatement" || loop.type === "ForInStatement") return true;
  if (isStrideLoop(loop)) return false;
  if (isPaginatedQuery(node, ctx)) return false;
  if (loop.type === "ForStatement") {
    const counters = counterNames(loop);
    const args = (node.arguments as AstNode[]) ?? [];
    // Include the receiver chain: `db.users.where({ id: ids[i] }).first()`.
    const reads = [...args, node.callee as AstNode].some((a) => a && readsCounter(a, counters, loop, ctx, 3));
    if (!reads) return false;
  }
  return true;
};

export const noQueryInLoop = defineDiagnostic({
  id: "no-query-in-loop",
  title: "Database query inside a loop (N+1)",
  severity: "error",
  category: "Performance",
  tags: ["db", "n+1", "performance"],
  recommendation:
    "Fetch the set in one round trip: a JOIN, a `WHERE id IN (...)`, or the ORM's eager-load (`include` / `with` / `populate`). A query per iteration is N round trips for one request.",
  create: (ctx) => ({
    CallExpression: (node) => {
      const method = getMethodName(node);
      if (!method || !QUERY_METHODS.has(method)) return;

      const receiver = getReceiverName(node);
      if (!receiver || !isDbReceiver(receiver)) return;

      const loop = enclosingLoopInSameFunction(node);
      if (!loop) return;
      if (!isPerElementQuery(node, loop, ctx)) return;

      ctx.report(
        node,
        "A database query runs once per loop iteration — N round trips for one request. Batch it into a single query.",
      );
    },
  }),
});
