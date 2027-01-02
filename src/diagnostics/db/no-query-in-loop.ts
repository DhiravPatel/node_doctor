import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import type { ModuleFacts, ProjectGraph } from "../../core/graph.ts";
import {
  getCalleeName,
  getMethodName,
  getObjectProperty,
  getReceiverName,
  isFunctionLike,
  rootObjectName,
  runsPerIteration,
  unwrapChain,
} from "../../core/ast.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";
import { isComposedByHand, isLongByThisFile } from "../../core/list-size.ts";
import { constInitializer, fixedNumber } from "../../core/scope.ts";
import { isDbReceiver, isTransactionHandle } from "../../core/db-receiver.ts";
import {
  FILTER_METHODS,
  SINGLE_READS,
  SINGLE_WRITES,
  isAwaitedSqlTag,
  isModelClass,
  isWaitedFor,
  isWriteQuery,
  queryProofOf,
  receiverOf,
  rootOf,
  type QueryProof,
} from "../../core/query-calls.ts";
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
 *     there is no single query to batch into. A whole subquery, `FROM (${sql})`, is no
 *     different.
 *
 *  6. A LIST FIXED BY THE CODE — `for (const field of ["a", "b", "c"])`, rows read `.limit(20)`,
 *     `Object.keys(ALL_ROLES)`, `for (let i = 0; i < 3; i++)`. The number of
 *     queries is set when the code is written and does not grow with the data,
 *     which is what makes an N+1 dangerous. The loop around it is judged instead:
 *     `for (const o of orders) for (const kind of ["a", "b"])` grows with the orders.
 *
 *  7. A LIST OF STATEMENTS — `for (const stmt of statements) await db.query(stmt)`,
 *     `const { query, values } = queries[i]`: the loop supplies the SQL itself.
 *     Each pass runs a different statement (a migration file, a dump being
 *     restored, a saved segment), so there is no one query to batch them into.
 *
 *  8. AN ENTITY BUILT IN MEMORY — TypeORM's and MikroORM's `repository.create(data)`
 *     returns an object and sends nothing; the `save(entity)` after it is the query,
 *     and is reported. Known by its use: not awaited, and handed to a `save` or, as the
 *     object to add fields to, to `Object.assign`.
 *
 *  9. THE ELEMENT IS ITSELF A LIST — `for (const batch of chunks)` with
 *     `{ id: { $in: batch } }` or `createMany({ data: batch })`: one query per
 *     batch, as in a stride loop. So is a `while` that takes `ids.splice(0, 500)` or
 *     walks a tree a whole level at a time (`{ parentId: { $in: frontier } }`). The element
 *     of `chunk(ids)` is a list even where a helper builds the condition: `inList(ids)`.
 *
 * 10. EACH STEP NEEDS THE LAST ANSWER — `while (id) { const u = await find({ id });
 *     id = u.managerId; }`: a walk up a chain. The next key is not known until the
 *     previous query returns, so no list of keys exists to batch.
 *
 * 11. LOADED ONCE — `if (!rates) rates = await db.rate.findMany()`, `rates ??= …`
 *     into a variable from outside the loop, by a query that reads nothing of the
 *     loop's own. Later passes reuse it.
 *
 * 12. THE OUTCOME OF A CLAIM — `const job = await Job.findOneAndUpdate(…); if (!job) continue;`
 *     then `Job.updateOne({ _id: job._id }, …)`, or a write made only `if` this pass's
 *     `updateOne` changed a row. The claim has no batched form, and a runner that saved the
 *     outcomes for the end would lose them all in a crash. A plain insert is still reported.
 *
 * 13. STATE AROUND AN OUTSIDE CALL — `await charge(sub); await Sub.updateOne(…)`: the pass
 *     calls a payment, mail or other service, and the write notes how that went. Kept back
 *     for one write at the end, a crash halfway would lose track of money already taken.
 *     Decided with the project in hand (`refute`), as the outside call is usually in
 *     another file. A read in such a loop is still reported.
 *
 * 14. A DATABASE PER ELEMENT — `const db = await tenantDb(tenant)` in the loop: each pass
 *     asks another database, and no single query reaches them all.
 *
 * 15. AFTER A FAILURE — a `catch` that sends the statement of its `try` once more: that one is
 *     reported already. And a loop that takes back what earlier passes wrote and gives up,
 *     `for (const c of claimed) await undo(c); return failed;`: it runs once, for a few rows.
 *
 * 16. A PACED LOOP — `await sleep(200)` in every pass: it spares an outside service, takes
 *     its time on purpose, and mostly reads each row again just before it acts on it.
 *
 * 17. A FEW THINGS PUT TOGETHER BY HAND — the cards of an ad, the discounts on one order, as
 *     they came with the request (`isComposedByHand`). Rows a query found are not that, and
 *     inserting them one by one is still reported: a bulk insert takes the list as it is.
 *
 * A `for…of`/`for…in` loop iterates a collection by construction, so shapes
 * 2, 3 and 4 do not apply to it.
 *
 * ## Error or warning
 *
 * What makes an N+1 dangerous is a list that grows. It is an error when this file gives a
 * reason to think one of the loops around the query is long: its list came with the request,
 * or from a query without a limit (`isLongByThisFile`). `for (const c of cart.coupons)` or
 * the rows of one contact are mostly a few, so without such a reason it is a warning.
 * A `while`, or a count that is not the length of a list, says nothing either way: an error.
 *
 * ## Queries that do not say so by name
 *
 * The connection of a transaction (`$transaction(async (tx) => …)`) can be called anything
 * and is known by where it comes from. An awaited `sql\`UPDATE …\`` is a query as well.
 *
 * A project's own wrapper, `const plans = new MongoHelper("plans")`, is one only when its
 * class proves it: the called method runs a query, and either has the name of a database
 * method or does nothing else. `create` puts such a call forward and `refute` drops it
 * unless the class was found and does.
 *
 * `await Contact.create({ … })` and `await new Contact({ … }).save()` insert one row. They get
 * their own message: a bulk insert can skip the save hooks they run. Silent when the
 * `catch` around it expects a duplicate key, since the insert then claims something.
 *
 * These are held to more than a query known by name: a loop over the keys of one object
 * (a handful), over groups or batches of rows, over ready-made filters, or one that ends at
 * the first hit stays silent, and so does any `while`.
 *
 * Mongoose and Sequelize models are receivers too, though `User` says nothing about a
 * database: the import does (`#models/user`), or the `mongoose.model(…)` it holds.
 *
 * A MongoDB `updateOne` whose result is read (`if (res.modifiedCount === 0)`) claims a
 * row, and `findOneAndUpdate` exists to do that. Neither has a batched form that gives
 * each caller its own answer, so only a write whose result is dropped is reported.
 */

const LOOP_TYPES = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

/** The nearest loop that runs this, but stop at a function boundary. */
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
  if (chain.some((n) => n.type === "ReturnStatement")) return true; // `return await db.user.create(row)`
  let cur: AstNode = node;
  for (const [i, block] of chain.entries()) {
    if (block.type === "BlockStatement" || block.type === "StaticBlock") {
      // A `break` here leaves the loop only if no switch, or loop of its own, sits between.
      const crossesSwitch = chain.slice(i + 1).some((n) => n.type === "SwitchStatement" || LOOP_TYPES.has(n.type));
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

/** What the query is given: its arguments, or the text and values of a tagged statement. */
const argumentsOf = (node: AstNode): AstNode[] =>
  node.type === "TaggedTemplateExpression" ? [node.quasi as AstNode] : ((node.arguments as AstNode[]) ?? []);

const calleeOf = (node: AstNode): AstNode => (node.type === "TaggedTemplateExpression" ? node.tag : node.callee) as AstNode;

/** The arguments given further along the chain: `batch` in `db.insert(rows).values(batch)`. */
const chainedArguments = (node: AstNode): AstNode[] => {
  const later: AstNode[] = [];
  for (let n = node; ; ) {
    const member = n.parent as AstNode | null | undefined;
    const call = member?.type === "MemberExpression" && member.object === n ? (member.parent as AstNode | null | undefined) : null;
    if (call?.type !== "CallExpression" || call.callee !== member) return later;
    later.push(...(call.arguments as AstNode[]));
    n = call;
  }
};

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

/** SQL that ends where a table (or other object) name goes, optionally quoted, or a query in its place: `FROM (`. */
const ENDS_BEFORE_OBJECT_NAME = /\b(?:FROM|INTO|UPDATE|TABLE|VIEW|JOIN|DATABASE|SCHEMA|INDEX|SEQUENCE)\s+(?:\(\s*|(?:IF\s+(?:NOT\s+)?EXISTS\s+)?["'`[]?)$/i;

/** Shape 5: does the loop supply the name of the table this SQL addresses, or of the MongoDB collection? */
const namesTableFromLoop = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  const source = calleeOf(node).object as AstNode | undefined;
  if (source?.type === "CallExpression" && getMethodName(source) === "collection") {
    const names = (source.arguments as AstNode[]).flatMap((arg) => collectDescendants(arg, (n) => n.type === "Identifier", undefined, true));
    if (names.some((id) => isReferenceIdentifier(id) && within(ctx.scope.resolveIdentifier(id)?.declNode ?? ctx.program, loop))) return true;
  }
  let sql: AstNode | undefined = argumentsOf(node)[0];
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
  // `${segment.query} LIMIT ${segment.count}`: the element's statement, with something added.
  if (n.type === "TemplateLiteral") return String((n.quasis as AstNode[])[0]?.value?.cooked ?? "").trim() === "" && comesFromLoopElement((n.expressions as AstNode[])[0], loop, ctx, hops);
  if (n.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(n);
  if (!binding || !within(binding.declNode, loop)) return false;
  if (loop.left && within(binding.declNode, loop.left as AstNode)) return true;
  return binding.kind === "const" && comesFromLoopElement(binding.initNode, loop, ctx, hops - 1);
};

const runsListedStatement = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  const given = (node.arguments as AstNode[] | undefined)?.[0];
  // `clickhouse.query({ query: segment.query })`
  const text = given?.type === "ObjectExpression" ? (["query", "sql", "text"].map((key) => getObjectProperty(given, key)?.value as AstNode | undefined).find(Boolean) ?? null) : given;
  return STATEMENT_METHODS.has(getMethodName(node) ?? "") && comesFromLoopElement(text, loop, ctx, 4);
};

/** Counting loops up to this literal bound are a fixed handful of queries. */
const FIXED_COUNT_LIMIT = 20;
const ARRAY_GROWERS = new Set(["push", "unshift", "splice"]);

const unwrapType = (n: AstNode | null | undefined): AstNode | null | undefined =>
  n && (n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression" || n.type === "ParenthesizedExpression")
    ? unwrapType(n.expression as AstNode)
    : n;

/** `if (name) changes.push({ name });` beside the array itself: one push, one element. */
const pushesOnce = (call: AstNode, list: AstNode): boolean => {
  if (getMethodName(call) !== "push" || (call.arguments as AstNode[]).some((a) => a.type === "SpreadElement")) return false;
  const block = list.parent?.parent?.parent as AstNode | null | undefined; // declarator, declaration, block
  for (let n = call.parent as AstNode | null | undefined; n; n = n.parent as AstNode | null | undefined) {
    if (n === block) return true;
    if (isFunctionLike(n) || /^(?:For|While|DoWhile)/.test(n.type)) return false;
  }
  return false;
};

/** A literal array or object, or a `const` bound to one that nothing grows out of sight. */
const isFixedLiteral = (raw: AstNode | null | undefined, ctx: LoopContext, objects: boolean): boolean => {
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
      ctx.scope.resolveIdentifier(c.callee.object) === binding &&
      !pushesOnce(c, binding!.declNode),
  ).length;
};

/** `for (const f of filtersFor(value))`, where every `return` of `filtersFor` writes its list out. */
const walksShortAnswer = (loop: AstNode, module: ModuleFacts, graph: ProjectGraph): boolean => {
  if (loop.type !== "ForOfStatement") return false;
  const list = unwrapType(loop.right as AstNode);
  const call = list?.type === "Identifier" ? unwrapType(constInitializer(module.scope.resolveIdentifier(list))) : list;
  const fn = call?.type === "CallExpression" ? graph.resolveCall(call, module.filePath)?.fn : null;
  if (!fn?.body || fn.async || fn.generator) return false;
  const returned =
    fn.body.type === "BlockStatement" ? collectDescendants(fn.body as AstNode, (n) => n.type === "ReturnStatement", isFunctionLike).map((r) => unwrapType(r.argument as AstNode | null)) : [unwrapType(fn.body as AstNode)];
  return returned.length > 0 && returned.every((r) => r?.type === "ArrayExpression" && !(r.elements as (AstNode | null)[]).some((e) => e?.type === "SpreadElement"));
};

/** What a loop contains does not change, and a long body asks about it for each of its calls. */
const onceIn = <T>(compute: (loop: AstNode) => T): ((loop: AstNode) => T) => {
  const known = new WeakMap<AstNode, { value: T }>();
  return (loop) => {
    let found = known.get(loop);
    if (!found) known.set(loop, (found = { value: compute(loop) }));
    return found.value;
  };
};

type LoopContext = Pick<DiagnosticContext, "scope" | "program">;

const fixedLoops = new WeakMap<AstNode, boolean>();

/** Shape 6: does this loop walk a list whose length the code fixes? */
const iteratesFixedList = (loop: AstNode, ctx: LoopContext): boolean => {
  let fixed = fixedLoops.get(loop);
  if (fixed === undefined) fixedLoops.set(loop, (fixed = walksFixedList(loop, ctx)));
  return fixed;
};

/** The number written here, held by a constant, or by a `static readonly` member of a class in this file. */
const writtenNumber = (raw: AstNode | null | undefined, ctx: LoopContext): number | null => {
  const n = unwrapChain(raw);
  if (n?.type !== "MemberExpression" || n.computed || n.object?.type !== "Identifier") return fixedNumber(n, ctx.scope);
  const owner = ctx.scope.resolveIdentifier(n.object as AstNode)?.declNode;
  const classNode = owner?.type === "Identifier" ? owner.parent : owner;
  const member = (classNode?.body?.body as AstNode[] | undefined)?.find((m) => m.type === "PropertyDefinition" && m.static && m.readonly && !m.computed && m.key?.name === n.property.name);
  return member ? fixedNumber(member.value as AstNode, ctx.scope) : null;
};

/** `const due = await Lead.find(q).limit(20).lean()`, `findMany({ take: 10 })`: rows, but never more than a few. */
const readsAFew = (raw: AstNode | null | undefined, ctx: LoopContext): boolean => {
  const named = raw?.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(raw)) : raw;
  let call = named?.type === "AwaitExpression" ? unwrapChain(named.argument as AstNode) : null;
  const isFew = (size: AstNode | null | undefined): boolean => {
    const count = writtenNumber(size, ctx);
    return count !== null && count > 0 && count <= FIXED_COUNT_LIMIT;
  };
  for (; call?.type === "CallExpression"; call = unwrapChain(unwrapChain(call.callee as AstNode)?.object as AstNode | undefined)) {
    const given = (call.arguments as AstNode[])[0];
    if (/^(?:limit|take)$/.test(getMethodName(call) ?? "")) return isFew(given);
    const options = given?.type === "ObjectExpression" ? (getObjectProperty(given, "take") ?? getObjectProperty(given, "limit")) : null;
    if (options && /^find(?:Many|All)?$/.test(getMethodName(call) ?? "")) return isFew(options.value as AstNode);
  }
  return false;
};

const walksFixedList = (loop: AstNode, ctx: LoopContext): boolean => {
  if (loop.type === "ForOfStatement" || loop.type === "ForInStatement") {
    const right = unwrapType(loop.right as AstNode);
    if (loop.type === "ForInStatement") return isFixedLiteral(right, ctx, true);
    if (isFixedLiteral(right, ctx, false) || readsAFew(right, ctx)) return true;
    // `for (const [i, field] of FIELDS.entries())`
    if (right?.type === "CallExpression" && getMethodName(right) === "entries" && isFixedLiteral(right.callee?.object, ctx, false)) return true;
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

/**
 * The loop to judge a query by. In `for (const o of orders) for (const kind of ["a", "b"])`
 * the inner one only doubles each pass: it is the orders that grow.
 */
const growingLoop = (node: AstNode, ctx: LoopContext): AstNode | null => {
  let loop = enclosingLoopInSameFunction(node);
  while (loop && iteratesFixedList(loop, ctx)) loop = enclosingLoopInSameFunction(loop);
  return loop;
};

/**
 * Does the growing loop send this same query itself as well, beside the fixed loop? That one
 * is reported, and this is another try of it: `for (const m of [{ id }, { code }]) …; update({ _id })`.
 */
const isSentBeside = (node: AstNode, loop: AstNode): boolean => {
  const inner = enclosingLoopInSameFunction(node);
  const name = getCalleeName(node);
  return inner !== loop && name !== null && collectDescendants(loop.body as AstNode, (n) => n.type === "CallExpression" && getCalleeName(n) === name && enclosingLoopInSameFunction(n) === loop).length > 0;
};

const SLEEPS = /(?:^|[a-z])(?:sleep|delay|pause)$/i;
/** In milliseconds: about what a batched query would save in one pass. */
const SHORT_PAUSE = 50;

/** `await sleep(200)`, `await new Promise((done) => setTimeout(done, 200))`. */
const isPause = (n: AstNode): boolean => {
  const waited = n.type === "AwaitExpression" ? unwrapChain(n.argument as AstNode) : null;
  const timer =
    waited?.type === "NewExpression" && getCalleeName(waited) === "Promise"
      ? findDescendant(waited, (c) => c.type === "CallExpression" && getCalleeName(c) === "setTimeout")
      : waited?.type === "CallExpression" && SLEEPS.test((getCalleeName(waited) ?? "").split(".").pop()!)
        ? waited
        : null;
  const time = timer && (timer.arguments as AstNode[])[timer === waited ? 0 : 1];
  return !!time && !(time.type === "Literal" && Number(time.value) < SHORT_PAUSE);
};

/** Shape 16: does every pass that goes through wait on purpose? A pause in a branch or after a failure is not that. */
const isPaced = onceIn((loop) =>
  collectDescendants(loop.body as AstNode, isPause, (n) => isFunctionLike(n) || LOOP_TYPES.has(n.type)).some((pause) => {
    for (let n = pause.parent as AstNode; n !== loop; n = n.parent as AstNode) {
      if (!/^(?:Expression|Block|Try)Statement$/.test(n.type)) return false;
    }
    return true;
  }),
);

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
  if (runsListedStatement(node, loop, ctx) || isPaced(loop)) return false;
  if (queriesWholeElement(node, loop, ctx) || followsChain(node, loop, ctx) || loadsOnce(node, loop, ctx)) return false;
  if (recordsClaim(node, loop, ctx) || picksDatabase(node, loop, ctx)) return false;
  if (loop.type === "ForOfStatement" || loop.type === "ForInStatement") return true;
  if (isStrideLoop(loop)) return false;
  if (isPaginatedQuery(node, ctx)) return false;
  if (loop.type === "ForStatement") {
    const counters = counterNames(loop);
    // Include the receiver chain: `db.users.where({ id: ids[i] }).first()`.
    const reads = queryInputs(node).some((a) => a && readsCounter(a, counters, loop, ctx, 3));
    if (!reads) return false;
  }
  return true;
};

/** `rows` in `for (const r of rows)` and in `for (let i = 0; i < rows.length; i++)`; null when the loop does not walk a list. */
const walkedList = (loop: AstNode): AstNode | null => {
  if (loop.type === "ForOfStatement" || loop.type === "ForInStatement") return loop.right as AstNode;
  const limit = loop.type === "ForStatement" && loop.test?.type === "BinaryExpression" ? unwrapChain(loop.test.right as AstNode) : null;
  return limit?.type === "MemberExpression" && !limit.computed && limit.property.name === "length" ? (limit.object as AstNode) : null;
};

const CALLS_PER_ELEMENT = /^(?:map|forEach|flatMap|reduce)$/;

/** Does any loop around the query, `rows.map(async (r) => { … })` among them, have a list that this file shows to be long? */
const isLongLoop = (node: AstNode, ctx: DiagnosticContext, isLongList: (list: AstNode) => boolean): boolean => {
  for (let n = node.parent as AstNode | null | undefined; n; n = n.parent as AstNode | null | undefined) {
    if (isFunctionLike(n)) {
      const call = n.parent as AstNode | null | undefined;
      if (call?.type !== "CallExpression" || !(call.arguments as AstNode[]).includes(n)) return false;
      const list = CALLS_PER_ELEMENT.test(getMethodName(call) ?? "") ? receiverOf(call) : null;
      if (list && isLongList(list)) return true;
    } else if (LOOP_TYPES.has(n.type) && !iteratesFixedList(n, ctx)) {
      const list = walkedList(n);
      if (!list || isLongList(list)) return true;
    }
  }
  return false;
};

/** The outermost loop around the query in its own function. */
const outermostLoop = (loop: AstNode): AstNode => {
  let outer = loop;
  for (let n = loop.parent as AstNode | null | undefined; n && !isFunctionLike(n); n = n.parent as AstNode | null | undefined) {
    if (LOOP_TYPES.has(n.type)) outer = n;
  }
  return outer;
};

const isWrite = (n: AstNode): boolean => n.type === "AssignmentExpression" || n.type === "UpdateExpression";

/** The variable an assignment changes: `x = …`, `x.y = …`, `x++`. */
const writtenName = (write: AstNode): string | null => rootObjectName((write.left ?? write.argument) as AstNode);

const writesIn = onceIn((loop) => new Set(collectDescendants(loop, isWrite).map(writtenName)));
const assignmentsIn = onceIn((loop) => collectDescendants(loop, (n) => n.type === "AssignmentExpression" && n.left?.type === "Identifier", isFunctionLike));
/** Branches that leave the loop: `if (…) return x;`, `if (…) break;`. */
const exitsIn = onceIn((loop) =>
  collectDescendants(loop.body as AstNode, (n) => n.type === "IfStatement", (n) => isFunctionLike(n) || LOOP_TYPES.has(n.type)).filter((branch) => {
    const taken = branch.consequent as AstNode;
    const last = taken.type === "BlockStatement" ? (taken.body as AstNode[]).at(-1) : taken;
    return last?.type === "ReturnStatement" || last?.type === "BreakStatement";
  }),
);

const referencesIn = (expr: AstNode): AstNode[] =>
  collectDescendants(expr, (n) => n.type === "Identifier", undefined, true).filter(isReferenceIdentifier);

/** Every part of the query that decides what it asks for: its arguments, and those of the chain before it. */
const queryInputs = (node: AstNode): AstNode[] => [...argumentsOf(node), calleeOf(node)];

/**
 * Can this expression differ between two passes of the loop? A call may return
 * anything (`ids.shift()`), so only the clock is trusted to be the same question.
 */
const variesInLoop = (expr: AstNode, loop: AstNode, ctx: DiagnosticContext, depth: number): boolean => {
  if (depth <= 0) return true;
  const calls = collectDescendants(expr, (n) => n.type === "CallExpression" || n.type === "AwaitExpression", undefined, true);
  if (calls.some((c) => getCalleeName(c) !== "Date.now")) return true;
  const writes = writesIn(loop);
  if (writes.has(null)) return true;
  if (writes.has("this") && findDescendant(expr, (n) => n.type === "ThisExpression")) return true;
  return referencesIn(expr).some((id) => {
    if (writes.has(id.name)) return true;
    const binding = ctx.scope.resolveIdentifier(id);
    if (!binding || !within(binding.declNode, loop)) return false;
    return binding.kind !== "const" || !binding.initNode || variesInLoop(binding.initNode, loop, ctx, depth - 1);
  });
};

/** Does this value come from the query's result, directly or through a variable that holds it? */
const comesFromQuery = (expr: AstNode, node: AstNode, loop: AstNode, ctx: DiagnosticContext, depth: number): boolean => {
  if (within(node, expr)) return true;
  if (depth <= 0) return false;
  return referencesIn(expr).some((id) => {
    const binding = ctx.scope.resolveIdentifier(id);
    const init = binding?.initNode;
    return !!init && !isFunctionLike(init) && within(binding.declNode, loop) && comesFromQuery(init, node, loop, ctx, depth - 1);
  });
};

/** Variables from outside the loop that a pass sets from this query's answer. */
const carriedFromQuery = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): { name: string; write: AstNode }[] =>
  assignmentsIn(loop)
    .filter((write) => {
      const binding = ctx.scope.resolveIdentifier(write.left);
      return !!binding && !within(binding.declNode, loop) && comesFromQuery(write.right, node, loop, ctx, 3);
    })
    .map((write) => ({ name: String(write.left.name), write }));

/** Shape 10: is the query keyed by what the previous pass's query returned? `queue.shift()` is not that. */
const followsChain = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  const carried = new Set(carriedFromQuery(node, loop, ctx).map((c) => c.name));
  if (carried.size === 0) return false;
  const readsCarried = (expr: AstNode, depth: number): boolean =>
    !collectDescendants(expr, (n) => n.type === "CallExpression", undefined, true).length &&
    referencesIn(expr).some((id) => {
      if (carried.has(id.name)) return true;
      const binding = depth > 0 ? ctx.scope.resolveIdentifier(id) : null;
      return binding?.kind === "const" && !!binding.initNode && within(binding.declNode, loop) && readsCarried(binding.initNode, depth - 1);
    });
  return argumentsOf(node).some((arg) => readsCarried(arg, 2));
};

/** Is this test true only while `name` is still empty: `!x`, `x == null`, `x === 0`? */
const testsUnset = (test: AstNode, name: string): boolean => {
  if (test.type === "UnaryExpression") return test.operator === "!" && test.argument?.type === "Identifier" && test.argument.name === name;
  if (test.type !== "BinaryExpression" || !/^={2,3}$/.test(test.operator)) return false;
  const empty = test.right as AstNode;
  return (
    test.left?.type === "Identifier" &&
    test.left.name === name &&
    ((empty.type === "Literal" && !empty.value) || (empty.type === "Identifier" && empty.name === "undefined"))
  );
};

/** Shape 11: is the answer kept in a variable that outlives the loop, and asked for only while that is empty? */
const loadsOnce = (node: AstNode, innermost: AstNode, ctx: DiagnosticContext): boolean => {
  const loop = outermostLoop(innermost);
  const carried = carriedFromQuery(node, loop, ctx);
  if (carried.length === 0) return false;
  const varies = queryInputs(node).some((e) => variesInLoop(e, loop, ctx, 3));
  return carried.some(({ name, write }) => {
    // A different question each time may still find nothing and be asked again. Something
    // that is never empty ends it: `if (!byId) byId = new Map(await find(…))`.
    if (varies && !(write.operator === "=" && /^(?:New|Array|Object)Expression$/.test(unwrapType(write.right)?.type ?? ""))) return false;
    if (write.operator === "??=" || write.operator === "||=") return within(node, write);
    for (let n = node.parent as AstNode | null | undefined; n && n !== loop; n = n.parent as AstNode | null | undefined) {
      if (n.type !== "IfStatement" || !within(node, n.consequent) || !testsUnset(n.test, name)) continue;
      const branch = n.consequent as AstNode;
      // Emptied again somewhere in the loop, it would be loaded again.
      return collectDescendants(loop, (w) => isWrite(w) && writtenName(w) === name).every((w) => within(w, branch));
    }
    return false;
  });
};

/** MongoDB calls that change a row and say whether they did; `findOneAnd…` hands the row back. */
const CLAIMS = /^(?:findOneAnd(?:Update|Replace)|findByIdAndUpdate)$/;
const COUNTED_WRITES = /^(?:updateOne|updateMany|deleteOne|deleteMany|replaceOne)$/;
const CHANGED_COUNT = /^(?:modifiedCount|matchedCount|deletedCount|upsertedCount)$/;

/** Is this a `const` of the current pass holding what one of these methods answered? */
const holdsAnswerOf = (id: AstNode, methods: RegExp, loop: AstNode, ctx: DiagnosticContext): boolean => {
  if (id.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(id);
  const init = constInitializer(binding);
  if (!init || init.type !== "AwaitExpression" || !within(binding!.declNode, loop)) return false;
  // Through the chain after it: `findOneAndUpdate(…).lean().exec()`.
  for (let n = unwrapChain(init.argument as AstNode); n?.type === "CallExpression"; ) {
    if (methods.test(getMethodName(n) ?? "")) return true;
    n = unwrapChain(unwrapChain(n.callee as AstNode)?.object as AstNode | undefined);
  }
  return false;
};

const alwaysLeaves = (branch: AstNode): boolean =>
  /^(?:Return|Throw|Continue|Break)Statement$/.test((branch.type === "BlockStatement" ? (branch.body as AstNode[]).at(-1) : branch)?.type ?? "");

/** Shape 12: does this write finish a row this pass claimed, or follow from what its own write changed? */
const recordsClaim = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  const method = getMethodName(node) ?? "";
  if (!SINGLE_WRITES.has(method) || method === "insertOne") return false;
  const filter = ((node.arguments as AstNode[]) ?? [])[0];
  if (filter?.type === "ObjectExpression") {
    const key = (getObjectProperty(filter, "_id") ?? getObjectProperty(filter, "id"))?.value as AstNode | undefined;
    if (key?.type === "MemberExpression" && holdsAnswerOf(key.object as AstNode, CLAIMS, loop, ctx)) return true;
  }
  const readsCount = (test: AstNode): boolean =>
    collectDescendants(
      test,
      (m) =>
        m.type === "MemberExpression" &&
        CHANGED_COUNT.test(String(m.property?.name)) &&
        holdsAnswerOf(m.object as AstNode, COUNTED_WRITES, loop, ctx),
      undefined,
      true,
    ).length > 0;
  for (let n = node; n !== loop && n.parent; n = n.parent as AstNode) {
    const at = n.parent as AstNode;
    if (at.type === "IfStatement" && at.test !== n && readsCount(at.test as AstNode)) return true;
    // `if (claimed.modifiedCount === 0) continue;` and then the write.
    if (at.type !== "BlockStatement") continue;
    for (const earlier of at.body as AstNode[]) {
      if (earlier === n) break;
      if (earlier.type === "IfStatement" && !earlier.alternate && alwaysLeaves(earlier.consequent as AstNode) && readsCount(earlier.test as AstNode)) return true;
    }
  }
  return false;
};

/** `chunk(ids, 500)`, `_.chunk(…)`, `chunks(ids)`: a list of lists. */
const CHUNKERS = /^chunk(?:s|ed|Array|List|Items)?$/i;

const LIST_OPERATORS = new Set(["in", "notIn", "$in", "$nin", "OR", "$or"]);
const LIST_WRITES = new Set(["createMany", "createManyAndReturn", "insertMany"]);

/** Shape 9: does each pass hand the query a whole list: the element itself, or a slice of what a `while` works through? */
const queriesWholeElement = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  const isWhile = loop.type === "WhileStatement" || loop.type === "DoWhileStatement";
  if (loop.type !== "ForOfStatement" && !isWhile) return false;
  const declared = loop.left?.type === "VariableDeclaration" ? (loop.left.declarations as AstNode[])[0]?.id : null;
  const isElement = (raw: AstNode | null | undefined, hops = 3): boolean => {
    const n = unwrapType(raw);
    if (!n || hops <= 0) return false;
    if (n.type === "CallExpression") {
      const method = getMethodName(n) ?? "";
      if (method === "map" || method === "filter") return isElement(n.callee?.object, hops);
      return isWhile && (method === "splice" || method === "slice");
    }
    if (n.type === "NewExpression") return getCalleeName(n) === "Set" && isElement((n.arguments as AstNode[])[0], hops);
    if (n.type === "ArrayExpression") {
      const elements = n.elements as (AstNode | null)[];
      if (elements.length === 0) return isWhile; // filled during the pass
      return elements.length === 1 && elements[0]?.type === "SpreadElement" && isElement(elements[0].argument, hops);
    }
    if (n.type !== "Identifier") return false;
    const binding = ctx.scope.resolveIdentifier(n);
    if (!binding) return false;
    if (!isWhile) return binding.declNode === declared;
    if (within(binding.declNode, loop)) return isElement(constInitializer(binding), hops - 1);
    // `{ status: { in: ACTIVE } }` is the same list every pass; a level or a worklist moves on.
    return collectDescendants(loop, (w) => w.type === "AssignmentExpression" && writtenName(w) === n.name).length > 0;
  };
  const own = argumentsOf(node);
  const args = [...own, ...chainedArguments(node)];
  const source = unwrapType(loop.right as AstNode | undefined);
  if (declared?.type === "Identifier" && source?.type === "CallExpression" && CHUNKERS.test((getCalleeName(source) ?? "").split(".").pop()!)) {
    // `batch[0].id` or `batch.length` is not the batch.
    const whole = args.flatMap(referencesIn).filter((id) => id.parent?.type !== "MemberExpression" || id.parent.object !== id);
    if (whole.some((id) => ctx.scope.resolveIdentifier(id)?.declNode === declared)) return true;
  }
  if (LIST_WRITES.has(getMethodName(node) ?? "") && own[0]) {
    return isElement(own[0]) || isElement(getObjectProperty(own[0], "data")?.value);
  }
  return args.some(
    (arg) =>
      findDescendant(arg, (n) => n.type === "Property" && !n.computed && LIST_OPERATORS.has(String(n.key?.name ?? n.key?.value)) && isElement(n.value)) !== null,
  );
};

/** Shape 14: is what the query runs on opened in this pass, from a value of this pass? */
const picksDatabase = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  const root = rootOf(calleeOf(node));
  const binding = root?.type === "Identifier" ? ctx.scope.resolveIdentifier(root) : null;
  if (!binding || !within(binding.declNode, loop)) return false;
  const init = unwrapType(constInitializer(binding));
  const opened = init?.type === "AwaitExpression" ? unwrapChain(init.argument as AstNode) : init;
  if (opened?.type !== "CallExpression" && opened?.type !== "NewExpression") return false;
  return (opened.arguments as AstNode[]).flatMap(referencesIn).some((id) => within(ctx.scope.resolveIdentifier(id)?.declNode ?? ctx.program, loop));
};

const PERSISTING_METHODS = new Set(["save", "persist", "persistAndFlush", "insert", "upsert"]);

/** Shape 8: `const row = repo.create(data); await repo.save(row);`. A promise could not be saved. */
const buildsEntity = (node: AstNode, ctx: DiagnosticContext): boolean => {
  if (getMethodName(node) !== "create") return false;
  const isSaved = (value: AstNode): boolean => {
    const call = value.parent as AstNode | null | undefined;
    return call?.type === "CallExpression" && (call.arguments as AstNode[]).includes(value) && PERSISTING_METHODS.has(getMethodName(call) ?? "");
  };
  if (isSaved(node)) return true;
  // `Object.assign(repo.create(row), { role })`: fields are added to an entity, never to a promise.
  const user = node.parent as AstNode | null | undefined;
  if (user?.type === "CallExpression" && getCalleeName(user) === "Object.assign" && (user.arguments as AstNode[])[0] === node) return true;
  const declarator = node.parent as AstNode | null | undefined;
  if (declarator?.type !== "VariableDeclarator" || declarator.init !== node || declarator.id?.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(declarator.id);
  const block = declarator.parent?.parent as AstNode | undefined;
  return (
    !!binding &&
    !!block &&
    collectDescendants(block, (n) => n.type === "Identifier" && n.name === binding.name && isSaved(n)).some((n) => ctx.scope.resolveIdentifier(n) === binding)
  );
};

/** `await User.updateOne(…).exec();` as a statement of its own: nobody reads how it went. */
const dropsResult = (node: AstNode): boolean => {
  let n = node.parent as AstNode | null | undefined;
  while (n?.type === "MemberExpression" || n?.type === "CallExpression" || n?.type === "AwaitExpression" || n?.type === "ChainExpression") {
    if (n.type === "CallExpression" && getMethodName(n) === "then") return false;
    n = n.parent as AstNode | null | undefined;
  }
  return n?.type === "ExpressionStatement";
};

/** Nobody waits on a backfill, and one row at a time lets it resume after a failure. */
const ONE_OFF_PATH = /(?:^|\/)(?:scripts?|commands)\//i;

type LoopFile = Pick<ModuleFacts, "scope" | "normalizedFilePath">;

/** Is this call a query, by its method and by what it is called on? */
const isQuery = (node: AstNode, file: LoopFile): boolean => {
  const method = getMethodName(node);
  if (!method) return false;
  const receiver = getReceiverName(node);
  const onDatabase = receiver !== null && isDbReceiver(receiver);
  if (onDatabase && QUERY_METHODS.has(method)) return true;
  const specific =
    SINGLE_READS.has(method) ||
    (SINGLE_WRITES.has(method) && dropsResult(node)) ||
    (FILTER_METHODS.has(method) && (node.arguments as AstNode[])[0]?.type === "ObjectExpression");
  if (!specific || ONE_OFF_PATH.test(file.normalizedFilePath)) return false;
  if (onDatabase) return true;
  const object = receiverOf(node);
  // `db.collection("users").updateOne(…)`, the MongoDB driver's own form.
  if (object?.type === "CallExpression") return getMethodName(object) === "collection";
  return isModelClass(object, file);
};

/** Is this call, or the chain it starts, waited for? */
const isAwaited = (node: AstNode): boolean => {
  let n = node;
  for (let p = n.parent as AstNode | null | undefined; p; p = p.parent as AstNode | null | undefined) {
    if (p.type === "AwaitExpression") return true;
    const chained = (p.type === "MemberExpression" && p.object === n) || (p.type === "CallExpression" && p.callee === n) || p.type === "ChainExpression";
    if (!chained) return false;
    n = p;
  }
  return false;
};

/** `tx.user.update(…)` in `db.$transaction(async (tx) => …)`. */
const isTransactionQuery = (node: AstNode, file: LoopFile): boolean =>
  // `delete` is also what a `Map` has, but never a transaction that is waited for.
  (QUERY_METHODS.has(getMethodName(node) ?? "") || getMethodName(node) === "delete") && isAwaited(node) && isTransactionHandle(rootOf(node.callee as AstNode), file.scope);

/** `Contact.create({ name })`, `new Contact({ name }).save()`: one row, saved the way that runs the model's hooks. */
const isModelInsert = (node: AstNode, file: LoopFile): boolean => {
  const method = getMethodName(node);
  if ((method !== "create" && method !== "save") || !isAwaited(node) || ONE_OFF_PATH.test(file.normalizedFilePath)) return false;
  const object = receiverOf(node);
  if (method === "save") return object?.type === "NewExpression" && isModelClass(object.callee as AstNode, file);
  if (!isModelClass(object, file)) return false;
  const row = unwrapType((node.arguments as AstNode[])[0]);
  return (row?.type === "Identifier" ? unwrapType(constInitializer(file.scope.resolveIdentifier(row))) : row)?.type === "ObjectExpression";
};

const DUPLICATE_KEY = /^(?:11000|23505|1062|P2002|ER_DUP_ENTRY|.*(?:duplicate|unique).*)$/i;

const INSERTS_ROW = /^(?:create|insert|insertOne)$/;
const ADDS_ROW = /^(?:create|insert|insertOne|save|upsert|add)$/;

/**
 * Is a duplicate row expected and caught here? The insert is then a claim, and one bulk
 * insert would not say who won. What runs in that `catch` answers for the one row that lost.
 */
const expectsDuplicate = (node: AstNode, loop: AstNode): boolean => {
  const adds = ADDS_ROW.test(getMethodName(node) ?? "");
  for (let n = node; n !== loop && n.parent; n = n.parent as AstNode) {
    const p = n.parent as AstNode;
    if (p.type !== "TryStatement" || !p.handler) continue;
    const answers = p.handler === n && findDescendant(p.block as AstNode, (c) => c.type === "CallExpression" && ADDS_ROW.test(getMethodName(c) ?? "")) !== null;
    if (!answers && !(adds && p.block === n)) continue;
    if (findDescendant(p.handler, (c) => DUPLICATE_KEY.test(String(c.type === "Identifier" ? c.name : c.type === "Literal" ? c.value : "")))) return true;
  }
  return false;
};

/** Shape 15: does this repeat what its `try` sent, or take back what earlier passes wrote before giving up? */
const answersFailure = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  const textOf = (n: AstNode): string => ctx.sourceText.slice(n.start, n.end).replace(/\s+/g, " ");
  for (let n = node.parent as AstNode; n !== loop; n = n.parent as AstNode) {
    if (n.type !== "CatchClause") continue;
    if (findDescendant(n.parent!.block as AstNode, (c) => c.type === node.type && textOf(c) === textOf(node))) return true;
  }
  const done = loop.type === "ForOfStatement" ? unwrapType(loop.right as AstNode) : null;
  const block = loop.parent as AstNode;
  if (done?.type !== "Identifier" || block.type !== "BlockStatement") return false;
  if (!/^(?:Return|Throw)Statement$/.test((block.body as AstNode[]).at(-1)?.type ?? "")) return false;
  const passes = enclosingLoopInSameFunction(loop);
  const list = ctx.scope.resolveIdentifier(done);
  if (!passes || !list || within(list.declNode, passes)) return false;
  const calls = collectDescendants(passes, (c) => c.type === "CallExpression", isFunctionLike);
  const isListed = (c: AstNode): boolean => getMethodName(c) === "push" && receiverOf(c)?.type === "Identifier" && ctx.scope.resolveIdentifier(receiverOf(c)!) === list;
  // Without a write before it, this loop saves what the passes read: an N+1 as any other.
  return calls.some(isListed) && calls.some((c) => c.end <= loop.start && (QUERY_METHODS.has(getMethodName(c) ?? "") || SINGLE_WRITES.has(getMethodName(c) ?? "")) && isWriteQuery(c, ctx));
};

/**
 * Is this an awaited method of something this code constructed, imported or holds in a field?
 * Whether that is a wrapper around the database only its class can tell.
 */
const mayBeWrapper = (node: AstNode, file: LoopFile): boolean => {
  if (unwrapChain(node.callee as AstNode)?.type !== "MemberExpression" || !isAwaited(node) || ONE_OFF_PATH.test(file.normalizedFilePath)) return false;
  const object = receiverOf(node);
  if (object?.type === "NewExpression") return true;
  if (object?.type === "MemberExpression") return unwrapChain(object.object as AstNode)?.type === "ThisExpression";
  if (object?.type !== "Identifier") return false;
  const binding = file.scope.resolveIdentifier(object);
  return binding?.kind === "import" || binding?.kind === "class" || unwrapChain(binding?.initNode)?.type === "NewExpression";
};

const KEYS_OF_ONE_OBJECT = new Set(["Object.keys", "Object.values", "Object.entries"]);

/** `const open = await carts.findOpen(id); if (open) return open;`: a search that ends at the first hit. */
const stopsAtAnswer = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean => {
  const carried = new Set(carriedFromQuery(node, loop, ctx).map((c) => c.name));
  return exitsIn(loop).some((branch) => comesFromQuery(branch.test, node, loop, ctx, 2) || referencesIn(branch.test).some((id) => carried.has(id.name)));
};

/** Is there a list worth batching here, or the few keys of one settings object? */
const walksKeys = (loop: AstNode, file: LoopFile): boolean => {
  const walked = unwrapType(loop.right as AstNode | undefined);
  const list = walked?.type === "Identifier" ? unwrapType(constInitializer(file.scope.resolveIdentifier(walked))) : walked;
  return loop.type === "ForInStatement" || (list?.type === "CallExpression" && KEYS_OF_ONE_OBJECT.has(getCalleeName(list) ?? ""));
};

const LIST_METHODS = new Set(["map", "join", "flatMap", "reduce", "filter", "forEach"]);

/** Does the loop walk lists: `batch.map(…)`, `...batch`, `for (const [key, rows] of byKey)`? One query per list is a batch. */
const walksBatches = (loop: AstNode, ctx: DiagnosticContext): boolean => {
  const element = loop.left?.type === "VariableDeclaration" ? ((loop.left.declarations as AstNode[])[0]?.id as AstNode | undefined) : null;
  const names = (element?.type === "ArrayPattern" ? (element.elements as (AstNode | null)[]) : [element]).filter((n) => n?.type === "Identifier");
  if (names.some((n) => /batch|chunk|slice|page/i.test(n!.name))) return true;
  return referencesIn(loop.body as AstNode).some((id) => {
    if (!names.some((n) => n!.name === id.name) || !names.includes(ctx.scope.resolveIdentifier(id)?.declNode)) return false;
    const user = id.parent as AstNode;
    if (user.type === "SpreadElement") return user.parent?.type === "ArrayExpression" || user.parent?.type === "CallExpression";
    return user.type === "MemberExpression" && user.object === id && LIST_METHODS.has(getMethodName(user) ?? "");
  });
};

const TAKES_FILTER = /^(?:find|findOne|findAll|findMany|count|update(?:One|Many)|delete(?:One|Many))$/;

/** `for (const match of [{ id }, { code: id }]) await users.findOne(match)`: each pass asks something else. */
const bringsOwnFilter = (node: AstNode, loop: AstNode, ctx: DiagnosticContext): boolean =>
  TAKES_FILTER.test(getMethodName(node) ?? "") && comesFromLoopElement(argumentsOf(node)[0], loop, ctx, 1);

type Range = { start: number; end: number };

const LEAVES_PASS = /^(?:Continue|Break|Return|Throw)Statement$/;

/** The parts of the loop that do not run in a pass that runs `node`: other branches, and what a `continue` after it skips. */
const notRunWith = (node: AstNode, loop: AstNode): Range[] => {
  const parts: Range[] = [];
  let skipsRest = false;
  for (let n = node; n !== loop && n.parent; n = n.parent as AstNode) {
    const p = n.parent as AstNode;
    if (p.type === "IfStatement" && p.test !== n) parts.push((p.consequent === n ? p.alternate : p.consequent) ?? { start: 0, end: 0 });
    if (p.type === "BlockStatement") skipsRest ||= (p.body as AstNode[]).slice((p.body as AstNode[]).indexOf(n) + 1).some((later) => LEAVES_PASS.test(later.type));
  }
  if (skipsRest) parts.push({ start: node.end, end: loop.end });
  return parts;
};

/**
 * Shape 13: does the same pass call an outside service, whose outcome this write would record?
 * `careful` is for writes only the project gives away: there an outside call in another
 * branch, or a single call nobody can explain, is reason enough to say nothing.
 */
const recordsOutsideWork = (node: AstNode, loop: AstNode, module: ModuleFacts, proof: QueryProof, careful: boolean): boolean => {
  const elsewhere = careful ? [] : notRunWith(node, loop);
  const calls = collectDescendants(loop.body as AstNode, (n) => n.type === "CallExpression" && n !== node && isWaitedFor(n), (n) => n.type === "CatchClause");
  return calls.some(
    (call) =>
      !elsewhere.some((part) => call.start >= part.start && call.end <= part.end) &&
      (proof.changesOutside(call, module) || (careful && call.parent?.type === "AwaitExpression" && !proof.staysInside(call, module))),
  );
};

const BATCH_IT = "Batch it into a single query.";
const ONE_ROW_AT_A_TIME =
  "This loop inserts one row per pass and waits for each — N round trips one after another. Collect the rows and insert them together (`insertMany`, `createMany`, `bulkCreate`). A bulk insert can skip the model's save hooks, so first set what a hook would fill in, such as an id from a counter.";

export const noQueryInLoop = defineDiagnostic({
  id: "no-query-in-loop",
  title: "Database query inside a loop (N+1)",
  severity: "error",
  category: "Performance",
  tags: ["db", "n+1", "performance"],
  recommendation:
    "Fetch the set in one round trip: a JOIN, a `WHERE id IN (...)`, or the ORM's eager-load (`include` / `with` / `populate`). For writes: `createMany` / `insertMany`, `bulkWrite`, or one `UPDATE … WHERE id IN (...)`. A query per iteration is N round trips, one after another.",
  create: (ctx) => {
    const isOverBatches = onceIn((loop) => walksBatches(loop, ctx));
    /** The queries only this code's own shape gives away: held to what a name-matched one is not. */
    const isListQuery = (node: AstNode, loop: AstNode): boolean =>
      loop.type.startsWith("For") &&
      !walksKeys(loop, ctx) && !isOverBatches(loop) && !bringsOwnFilter(node, loop, ctx) && !stopsAtAnswer(node, loop, ctx) && isPerElementQuery(node, loop, ctx);
    const isLongList = onceIn((list) => isLongByThisFile(list, ctx));
    const report = (node: AstNode, message: string): void => ctx.report(node, message, isLongLoop(node, ctx, isLongList) ? undefined : { severity: "warn" });
    const perQuery = `A database query runs once per loop iteration — N round trips instead of one. ${BATCH_IT}`;
    return {
      CallExpression: (node) => {
        const kind = isQuery(node, ctx) ? "query" : isTransactionQuery(node, ctx) ? "transaction" : isModelInsert(node, ctx) ? "insert" : mayBeWrapper(node, ctx) ? "wrapper" : null;
        const loop = kind && growingLoop(node, ctx);
        if (!loop || isSentBeside(node, loop) || expectsDuplicate(node, loop) || answersFailure(node, loop, ctx)) return;
        if (kind === "query") {
          if (isPerElementQuery(node, loop, ctx) && !buildsEntity(node, ctx)) report(node, perQuery);
        } else if (kind === "transaction") {
          if (isListQuery(node, loop)) report(node, perQuery);
        } else if (kind === "insert") {
          if (isListQuery(node, loop)) report(node, ONE_ROW_AT_A_TIME);
        } else if (isListQuery(node, loop)) {
          report(node, `\`${getMethodName(node)}()\` runs a database query, and this loop waits for it once per item — N round trips one after another. ${BATCH_IT}`);
        }
      },
      TaggedTemplateExpression: (node) => {
        if (!isAwaitedSqlTag(node)) return;
        const loop = growingLoop(node, ctx);
        if (loop && isListQuery(node, loop)) report(node, perQuery);
      },
    };
  },
  // Drops a wrapper call whose class was not found or does not query, and shape 13.
  refute: (node, { module, graph, settles }) => {
    const loop = growingLoop(node, module);
    if (!loop) return false;
    if (walksShortAnswer(loop, module, graph)) return true;
    const proof = queryProofOf(graph, settles);
    const named = node.type === "TaggedTemplateExpression" || isQuery(node, module) || isTransactionQuery(node, module);
    const inserts = !named && isModelInsert(node, module);
    const wrapper = named || inserts ? null : proof.wrapperOf(node, module);
    if (!named && !inserts && !wrapper) return true;
    if (!inserts && !INSERTS_ROW.test(getMethodName(node) ?? "") && loop.type === "ForOfStatement" && isComposedByHand(loop.right as AstNode, module, graph)) return true;
    const writes = inserts || (wrapper ? wrapper.writes : isWriteQuery(node, module));
    return writes && recordsOutsideWork(node, loop, module, proof, !named);
  },
});
