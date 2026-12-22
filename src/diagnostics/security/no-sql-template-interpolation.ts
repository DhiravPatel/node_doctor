import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import type { Binding } from "../../core/scope.ts";
import { constInitializer } from "../../core/scope.ts";
import { isRawRequestData } from "../../core/request-data.ts";
import { collectDescendants, walk } from "../../core/walk.ts";
import {
  getMethodName,
  getPropertyValue,
  isFunctionLike,
  hasInterpolation,
  isStringConcatWithVariable,
  looksCallerControlled,
} from "../../core/ast.ts";

/**
 * SQL built by string interpolation instead of parameter binding. An interpolated
 * query has already lost the data/grammar boundary before the driver sees it.
 * Prisma's *tagged* `$queryRaw` template parameterizes every `${}` and is a
 * `TaggedTemplateExpression` (not a call), so it is naturally not matched — only
 * the unsafe call forms are.
 *
 * ❌ db.query(`SELECT * FROM users WHERE email = '${req.body.email}'`);
 * ❌ db.$queryRawUnsafe(`SELECT * FROM users WHERE id = ${id}`);
 * ✅ db.query("SELECT * FROM users WHERE email = $1", [email]);
 * ✅ db.$queryRaw`SELECT * FROM users WHERE id = ${id}`;  // tagged template, safe
 *
 * ## Interpolation that cannot carry data (corpus-measured)
 *
 * Silent when EVERY interpolated piece is provably inert. Each class below was
 * a real error-severity finding that called the correct code "SQL injection":
 *
 *  - a PLACEHOLDER LIST — `IN (${ids.map(() => "?").join(",")})`, the
 *    `$${i + 1}` form, `Array(n).fill("?")` — the way to parameterize a
 *    variable-length `IN`, whose values travel in the bind array;
 *  - an ESCAPING/QUOTING call — `escape`, `escapeId`, `escapeLiteral`,
 *    `quoteIdent`, … — or a quote-doubling `.replace(/"/g, '""')`;
 *  - a NUMBER — `Number(x)`, `parseInt(x)`, `Math.*(…)`, `.length`, and arithmetic
 *    such as `(page - 1) * size`, which cannot produce anything else;
 *  - anything ASSEMBLED from literals: a `conditions` array of literal clauses
 *    and its `.join(" AND ")`, a column list, a ternary between two fragments, a
 *    module-level function of constants or returning only such text — provided every write to it is inert;
 *  - an element of a literal list (`for (const table of TABLES)`), and an imported
 *    `UPPER_CASE` constant;
 *  - the text half of a builder in ANOTHER file, when its other half is bound in the
 *    same call: `const { sql, params } = buildSearch(q); db.query(`… ${sql}`, params)`.
 *    A builder in this file is read instead of trusted.
 *
 * Also silent in a MIGRATION file unless request data reaches the query: a
 * migration interpolates table prefixes and column constants into DDL, and is
 * run by the developer, not by a caller. (n8n's migrations alone were several
 * hundred findings.) Caller-controlled input is reported everywhere.
 *
 * A query built into a `const` first (`const sql = "… " + req.body.email`) is
 * followed one step, and reported only when caller-controlled input reaches it.
 *
 * ## Query wrappers and SQL built up with `+=`
 *
 * Most codebases run SQL through a helper of their own: `common.execQuery(sql)`,
 * `runQuery(sql)`, `getClickhouseData({ rawQuery })`, `db.prepare(sql)`. A method
 * name proves little there, so three things must hold together: the text starts as
 * a SQL statement, the call is named like one that runs SQL, and a piece is the
 * caller's own text by a path with no gap in it (`isRawRequestData`). A value that
 * went through an unknown function, a number cast or a check is not reported.
 *
 * ❌ let sql = "UPDATE t SET a = 1"; sql += " WHERE id = '" + req.body.id + "'"; common.execQuery(sql);
 * ✅ common.execQuery("SELECT * FROM t WHERE id = '" + common.escape(req.body.id) + "'");
 *
 * ✅ db.query(`SELECT * FROM t WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
 * ✅ db.query(`ALTER TABLE ${quoteIdent(name)} OWNER TO app`);
 */

// Always-SQL Prisma raw sinks — no keyword heuristic needed.
const RAW_SINKS = new Set(["$queryRawUnsafe", "$executeRawUnsafe"]);
// Ambiguous method names — require a SQL keyword to avoid flagging non-SQL calls.
const AMBIGUOUS_SINKS = new Set(["query", "execute", "raw", "unsafe"]);
const SQL_KEYWORD_RE = /\b(select|insert\s+into|update|delete\s+from|from|where|join|values|drop|alter|truncate)\b/i;

/** Concatenate the static text of a template/concat so we can keyword-test it. */
const staticText = (node: AstNode): string => {
  if (node.type === "TemplateLiteral") {
    return (node.quasis as AstNode[]).map((q) => q.value?.cooked ?? q.value?.raw ?? "").join(" ");
  }
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return `${staticText(node.left)} ${staticText(node.right)}`;
  }
  return "";
};

/** The interpolated (non-literal) pieces of a template or `+` concatenation. */
const interpolatedParts = (node: AstNode): AstNode[] => {
  if (node.type === "TemplateLiteral") return (node.expressions as AstNode[]) ?? [];
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return [...interpolatedParts(node.left), ...interpolatedParts(node.right)];
  }
  if (node.type === "Literal") return [];
  return [node];
};

/** `"?"`, `"$1"`, `":name"`, `"@p"`, or `` `$${i + 1}` `` — a bind placeholder, not data. */
const isPlaceholderText = (n: AstNode | null | undefined): boolean => {
  if (!n) return false;
  if (n.type === "Literal" && typeof n.value === "string") return /^\s*(?:\?|\$\d+|:\w+|@\w+)\s*$/.test(n.value);
  if (n.type === "TemplateLiteral") {
    const text = ((n.quasis as AstNode[]) ?? []).map((q) => q.value?.cooked ?? "").join("");
    const exprs = (n.expressions as AstNode[]) ?? [];
    return exprs.length > 0 && /^\s*[$@:]?\s*$/.test(text);
  }
  return false;
};

/** A callback whose body is a placeholder: `() => "?"`, `(_, i) => \`$${i + 1}\``. */
const returnsPlaceholder = (fn: AstNode | null | undefined): boolean => {
  if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) return false;
  const body = fn.body as AstNode;
  if (body?.type !== "BlockStatement") return isPlaceholderText(body);
  const stmts = (body.body as AstNode[]) ?? [];
  return stmts.length === 1 && stmts[0]!.type === "ReturnStatement" && isPlaceholderText(stmts[0]!.argument);
};

const calleeObject = (call: AstNode): AstNode | null => {
  const c = call.callee as AstNode | undefined;
  return c?.type === "MemberExpression" ? (c.object as AstNode) : null;
};

/** `xs.map(() => "?").join(",")`, `Array(n).fill("?").join(",")`, `"?, ".repeat(n)`. */
const isPlaceholderList = (n: AstNode): boolean => {
  if (n.type !== "CallExpression") return false;
  const method = getMethodName(n);
  if (method === "repeat") return isPlaceholderText(calleeObject(n)) || /^[\s?,]+$/.test(String(calleeObject(n)?.value ?? "x"));
  if (method !== "join") return false;
  const inner = calleeObject(n);
  if (inner?.type !== "CallExpression") return false;
  const innerMethod = getMethodName(inner);
  const arg = ((inner.arguments as AstNode[]) ?? [])[0];
  if (innerMethod === "map") return returnsPlaceholder(arg);
  if (innerMethod === "fill") return isPlaceholderText(arg);
  return false;
};

/** Names of escaping/quoting functions across mysql, pg, pg-format, knex and hand-rolled helpers. */
const ESCAPE_CALL_RE = /^(?:escape(?:Id|Identifier|Literal|String|Value)?|quote(?:Ident|Identifier|Literal|Name|Table|Column)?|quote_ident|quote_literal|sqlIdent|ident|escapeSql(?:Identifier|Literal|String|Value)?)$/i;

const isEscapeCall = (n: AstNode): boolean => {
  if (n.type !== "CallExpression") return false;
  const method = getMethodName(n);
  if (method && ESCAPE_CALL_RE.test(method)) return true;
  // `name.replace(/"/g, '""')` — doubling the quote character is identifier/literal escaping.
  if (method === "replace" || method === "replaceAll") {
    const [pattern, replacement] = (n.arguments as AstNode[]) ?? [];
    const quote = pattern?.regex ? pattern.regex.pattern : typeof pattern?.value === "string" ? pattern.value : null;
    return (
      !!quote &&
      /^(?:"|'|`|\\"|\\')$/.test(quote) &&
      typeof replacement?.value === "string" &&
      replacement.value.length === 2
    );
  }
  return false;
};

/** `+` is absent: it concatenates strings. */
const ARITHMETIC = new Set(["-", "*", "/", "%", "**", "|", "&", "^", "<<", ">>", ">>>"]);
const NUMERIC_CALLS = new Set(["Number", "parseInt", "parseFloat"]);

const isNumeric = (n: AstNode): boolean => {
  if (n.type === "Literal" && typeof n.value === "number") return true;
  if (n.type === "UpdateExpression" || (n.type === "BinaryExpression" && ARITHMETIC.has(n.operator))) return true;
  if (n.type === "UnaryExpression" && (n.operator === "+" || n.operator === "-")) return true;
  if (n.type === "MemberExpression" && !n.computed && n.property?.name === "length") return true;
  if (n.type === "CallExpression") {
    const c = n.callee as AstNode;
    if (c?.type === "Identifier" && NUMERIC_CALLS.has(c.name)) return true;
    if (c?.type === "MemberExpression" && c.object?.type === "Identifier") {
      return c.object.name === "Math" || (c.object.name === "Number" && NUMERIC_CALLS.has(getMethodName(n) ?? ""));
    }
  }
  return false;
};

/** Every value a binding ever holds: its initializers, assignments, and pushed elements. */
const bindingWrites = new WeakMap<AstNode, Map<Binding, AstNode[]>>();
const ARRAY_ADDERS = new Set(["push", "unshift", "splice"]);

const writesTo = (binding: Binding, ctx: DiagnosticContext): AstNode[] => {
  let index = bindingWrites.get(ctx.program);
  if (!index) {
    index = new Map();
    const add = (id: AstNode, value: AstNode | null | undefined): void => {
      const target = ctx.scope.resolveIdentifier(id);
      if (target && value) index!.set(target, [...(index!.get(target) ?? []), value]);
    };
    walk(ctx.program, {
      enter: (n) => {
        // A destructured or loop-bound name takes a value this cannot follow. The
        // pattern (or loop) itself is recorded as the write, which is never inert.
        const opaque = (pattern: AstNode, marker: AstNode): void => {
          for (const id of collectDescendants(pattern, (x) => x.type === "Identifier", undefined, true)) add(id, marker);
        };
        if (n.type === "VariableDeclarator") {
          if (n.id?.type === "Identifier") add(n.id, n.init);
          else if (n.id?.type === "ObjectPattern") {
            // `{ where }` records the property itself, which names the part taken.
            for (const p of n.id.properties as AstNode[]) opaque((p.value ?? p.argument) as AstNode, p);
          } else opaque(n.id, n.id);
        } else if (n.type === "ForOfStatement" || n.type === "ForInStatement") {
          opaque(n.left.type === "VariableDeclaration" ? n.left.declarations[0].id : n.left, n);
        } else if (n.type === "AssignmentExpression" && /Pattern$/.test(n.left.type)) {
          opaque(n.left, n.left);
        } else if (n.type === "AssignmentExpression") {
          // `parts[i] = x` writes into `parts` just as `parts = x` replaces it.
          let target = n.left as AstNode;
          while (target?.type === "MemberExpression") target = target.object as AstNode;
          if (target?.type === "Identifier") add(target, n.right);
        } else if (n.type === "CallExpression" && ARRAY_ADDERS.has(getMethodName(n) ?? "")) {
          const target = calleeObject(n);
          if (target?.type === "Identifier") for (const arg of n.arguments as AstNode[]) add(target, arg);
        }
      },
    });
    bindingWrites.set(ctx.program, index);
  }
  return index.get(binding) ?? [];
};

/**
 * What a synchronous function in this file returns, or null when that is not
 * plain to see. With `key`, the value of that property of the returned object:
 * `const { where, params } = buildWhere(filters)` takes only `where`.
 */
const returnedValues = (call: AstNode | null | undefined, key: string | null, ctx: DiagnosticContext): AstNode[] | null => {
  if (call?.type !== "CallExpression" || call.callee?.type !== "Identifier") return null;
  const binding = ctx.scope.resolveIdentifier(call.callee);
  const fn = binding?.scopeKind === "module" && binding.kind !== "let" ? binding.initNode : null;
  if (!fn || !isFunctionLike(fn) || fn.async || fn.generator) return null;
  const returned: (AstNode | null)[] =
    fn.body.type === "BlockStatement"
      ? collectDescendants(fn.body, (n) => n.type === "ReturnStatement", isFunctionLike).map((r) => r.argument)
      : [fn.body];
  const values = returned.map((r) => {
    const value = r?.type === "ParenthesizedExpression" ? (r.expression as AstNode) : r;
    // A spread could override the property, so it hides what is returned.
    if (key === null || value?.type !== "ObjectExpression") return key === null ? value : null;
    return value.properties.some((p: AstNode) => p.type !== "Property") ? null : getPropertyValue(value, key);
  });
  return values.length > 0 && values.every((v): v is AstNode => !!v) ? values : null;
};

/** `SalesforceObject.CONTACT`: an enum member or constant, by the convention for both. */
const isConstantMember = (n: AstNode): boolean =>
  n.type === "MemberExpression" &&
  !n.computed &&
  n.object?.type === "Identifier" &&
  /^[A-Z]/.test(n.object.name) &&
  /^[A-Z][A-Z0-9_]*$/.test(String(n.property?.name ?? ""));

/**
 * Is this interpolated piece incapable of carrying data into the SQL grammar?
 *
 * Structural: a value is inert when everything it is assembled FROM is. That
 * covers the ordinary query builder — a `conditions` array of literal clauses
 * joined with `AND`, a column list, a ternary between two fragments — with every
 * write to the variable checked, so one `conditions.push(req.query.x)` disproves it.
 */
const isInert = (n: AstNode | null | undefined, ctx: DiagnosticContext, hops: number): boolean => {
  if (!n) return false;
  const all = (nodes: (AstNode | null)[]): boolean => nodes.every((x) => isInert(x, ctx, hops));
  switch (n.type) {
    case "Literal":
      return true;
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return isInert(n.expression, ctx, hops);
    case "SpreadElement":
      return isInert(n.argument, ctx, hops);
    case "TemplateLiteral":
      return all(n.expressions);
    case "ArrayExpression":
      return all(n.elements);
    case "ConditionalExpression":
      return all([n.consequent, n.alternate]);
    case "LogicalExpression":
      return all([n.left, n.right]);
    case "BinaryExpression":
      return n.operator === "+" ? all([n.left, n.right]) : isNumeric(n);
    case "MemberExpression":
      return isNumeric(n) || isConstantMember(n);
    case "Identifier": {
      const binding = hops > 0 ? ctx.scope.resolveIdentifier(n) : null;
      if (isImportedConstant(n, binding)) return true;
      if (!binding || !["const", "let", "var"].includes(binding.kind)) return false;
      const writes = writesTo(binding, ctx);
      return writes.length > 0 && writes.every((w) => isInert(w, ctx, hops - 1));
    }
    case "ForOfStatement":
      // The marker of a loop variable: it holds an element of the list.
      return n.left?.type === "VariableDeclaration" && n.left.declarations[0].id?.type === "Identifier" && isInert(n.right, ctx, hops - 1);
    case "Property": {
      // A destructured name: `const { where } = buildWhere(filters)`.
      const declarator = n.parent?.parent as AstNode | undefined;
      if (n.computed || n.value?.type !== "Identifier" || declarator?.type !== "VariableDeclarator") return false;
      const values = returnedValues(declarator.init, String(n.key.name ?? n.key.value), ctx);
      return values !== null && values.every((v) => isInert(v, ctx, hops - 1));
    }
    case "CallExpression": {
      if (isPlaceholderList(n) || isEscapeCall(n) || isNumeric(n)) return true;
      if (getMethodName(n) === "join" && calleeObject(n)) return isInert(calleeObject(n), ctx, hops) && all(n.arguments);
      // `cols.map((c) => `${quoteIdent(c.name)} ${quote(c.type)}`)`: the callback decides.
      if (getMethodName(n) === "map" && isFunctionLike(n.arguments[0]) && !n.arguments[0].async) {
        const body = n.arguments[0].body as AstNode;
        if (body.type !== "BlockStatement") return isInert(body, ctx, hops);
        const results = collectDescendants(body, (x) => x.type === "ReturnStatement", isFunctionLike).map((r) => r.argument as AstNode | null);
        return results.length > 0 && all(results);
      }
      // `dtSelect(DATE_COLUMNS)`: a module-level function of constants is a constant.
      const values = returnedValues(n, null, ctx);
      if (values === null || hops === 0) return false;
      return (n.arguments.length > 0 && all(n.arguments)) || values.every((v) => isInert(v, ctx, hops - 1));
    }
    default:
      return isNumeric(n);
  }
};

/** `const { EXCEL_COUNT } = require("./limits")`, or the `import` form: a constant by name. */
const isImportedConstant = (id: AstNode, binding: Binding | null): boolean => {
  if (binding?.scopeKind !== "module" || !/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(String(id.name))) return false;
  if (binding.kind === "import") return true;
  const init = binding.initNode;
  return binding.kind === "const" && init?.type === "CallExpression" && init.callee?.name === "require";
};

/**
 * Does this fragment arrive together with its bind values? Both names must come out
 * of one destructured call, and the other one must reach this query's arguments.
 */
const travelsWithItsParams = (part: AstNode, bound: AstNode[], ctx: DiagnosticContext): boolean => {
  if (part.type !== "Identifier") return false;
  const declarator = ctx.scope.resolveIdentifier(part)?.declNode.parent?.parent?.parent as AstNode | undefined;
  const init = declarator?.type === "VariableDeclarator" && declarator.id?.type === "ObjectPattern" ? declarator.init : null;
  const call = init?.type === "AwaitExpression" ? init.argument : init;
  if (call?.type !== "CallExpression" || !isDefinedElsewhere(call, ctx)) return false;
  const siblings = new Set(
    (declarator!.id.properties as AstNode[]).map((p) => p.value).filter((v) => v?.type === "Identifier" && v.name !== part.name).map((v) => ctx.scope.resolveIdentifier(v)),
  );
  const isSibling = (n: AstNode): boolean => n.type === "Identifier" && siblings.has(ctx.scope.resolveIdentifier(n));
  return bound.some((arg) => isSibling(arg) || collectDescendants(arg, isSibling).length > 0);
};

/** Is the called function imported, so that its body is out of sight? */
const isDefinedElsewhere = (call: AstNode, ctx: DiagnosticContext): boolean => {
  if (call.callee?.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(call.callee);
  if (binding?.kind === "import") return true;
  return binding?.initNode?.type === "CallExpression" && binding.initNode.callee?.name === "require";
};

/** Enough for clause → clauses array → spread sub-array → column constant. */
const MAX_HOPS = 5;

/** Calls that run SQL: sqlite's `all/get/run/each/prepare`, and any wrapper named for a query. */
const RUNS_SQL_RE = /^(?:all|get|run|each|prepare|exec|execute|unsafe|raw|\w*(?:query|sql)|(?:exec|execute|run|raw|query|get)\w*)$/i;
const ONLY_TEXT_RE = /^(?:log|print|debug|trace|format|build|parse|explain|highlight|escape|normali[sz]e|validate|prepareRange)/i;
const STATEMENT_RE = /^\s*(?:select\s[\s\S]*\bfrom\b|insert\s+(?:or\s+\w+\s+)?into\s|replace\s+into\s|update\s+\S+[\s\S]*\bset\b|delete\s+from\s|with\s+\w+\s+as\s*\()/i;
const SQL_OPTION_KEYS = ["query", "sql", "text", "rawQuery"];

/** The nearest list of statements around a node. */
const blockOf = (n: AstNode): AstNode | null => {
  let at = n.parent as AstNode | null | undefined;
  while (at && at.type !== "BlockStatement" && at.type !== "Program" && at.type !== "SwitchCase") at = at.parent as AstNode | null | undefined;
  return at ?? null;
};

const isInside = (n: AstNode, ancestor: AstNode | null): boolean => {
  for (let at: AstNode | null | undefined = n; at; at = at.parent as AstNode | null | undefined) if (at === ancestor) return true;
  return false;
};

/**
 * The values that make up a SQL variable when `use` runs: `let sql = "…"` plus each
 * `sql += …`. A plain `sql = …` that always runs before `use` discards what came
 * before it, so one reused variable does not blame an earlier query's input.
 */
const sqlPieces = (raw: AstNode, use: AstNode, ctx: DiagnosticContext): AstNode[] => {
  if (raw.type !== "Identifier") return [raw];
  const binding = ctx.scope.resolveIdentifier(raw);
  if (!binding || !["const", "let", "var"].includes(binding.kind)) return [];
  let pieces: AstNode[] = [];
  for (const value of writesTo(binding, ctx).filter((w) => w.start < use.start).sort((a, b) => a.start - b.start)) {
    const write = value.parent as AstNode | undefined;
    const replaces = write?.type === "VariableDeclarator" || (write?.type === "AssignmentExpression" && write.operator === "=");
    // `sql = sql + "…"` extends it.
    const extendsItself = value.type === "BinaryExpression" && interpolatedParts(value).some((p) => p.type === "Identifier" && p.name === raw.name);
    if (replaces && !extendsItself && isInside(use, blockOf(value))) pieces = [];
    pieces.push(value);
  }
  return pieces;
};

/** The SQL a wrapper is given: its first argument, or `{ rawQuery: sql }`. */
const sqlArgument = (call: AstNode): AstNode | null => {
  const first = (call.arguments as AstNode[])[0];
  if (first?.type !== "ObjectExpression") return first ?? null;
  for (const key of SQL_OPTION_KEYS) {
    const value = getPropertyValue(first, key);
    if (value) return value;
  }
  return null;
};

/** The caller's own text, joined into a statement that this call runs. */
const injectedPart = (call: AstNode, name: string, ctx: DiagnosticContext): AstNode | null => {
  if (!RUNS_SQL_RE.test(name) || ONLY_TEXT_RE.test(name)) return null;
  const sql = sqlArgument(call);
  if (!sql) return null;
  const pieces = sqlPieces(sql, call, ctx);
  if (pieces.length === 0 || !STATEMENT_RE.test(pieces.map(staticText).join(" "))) return null;
  for (const piece of pieces) {
    if (!hasInterpolation(piece) && piece.type !== "BinaryExpression") continue;
    const found = interpolatedParts(piece).find((p) => !isInert(p, ctx, MAX_HOPS) && isRawRequestData(p, ctx, writesTo));
    if (found) return found;
  }
  return null;
};

const MIGRATION_PATH_RE = /(^|\/)migrations?\//i;

export const noSqlTemplateInterpolation = defineDiagnostic({
  id: "no-sql-template-interpolation",
  title: "SQL built by string interpolation",
  severity: "error",
  category: "Security",
  tags: ["db", "injection"],
  recommendation:
    "Use parameter binding: `db.query('SELECT ... WHERE id = $1', [id])`, Prisma's tagged `$queryRaw` template, or the query builder. Interpolation loses the data/grammar boundary before the driver sees it.",
  create: (ctx) => {
    /** A driver's own method, given the interpolated string directly. True when reported. */
    const checkDriverCall = (node: AstNode, method: string): boolean => {
      const isRaw = RAW_SINKS.has(method);
      const isAmbiguous = AMBIGUOUS_SINKS.has(method);
      if (!isRaw && !isAmbiguous) return false;

      const passed = (node.arguments as AstNode[])[0];
      if (!passed) return false;
      const built = passed.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(passed)) : null;
      const arg0 = built ?? passed;
      if (!hasInterpolation(arg0) && !isStringConcatWithVariable(arg0)) return false;

      // For ambiguous sinks, require the string to actually look like SQL.
      if (isAmbiguous && !SQL_KEYWORD_RE.test(staticText(arg0))) return false;

      // Inert pieces cannot carry data whatever their provenance: a placeholder
      // list built from a tainted array discards every element.
      const parts = interpolatedParts(arg0);
      const bound = (node.arguments as AstNode[]).slice(1);
      const isSafe = (p: AstNode): boolean => isInert(p, ctx, MAX_HOPS) || travelsWithItsParams(p, bound, ctx);
      if (parts.length > 0 && parts.every(isSafe)) return false;
      const tainted = looksCallerControlled(arg0, ctx.taintedBindings);
      if (built) {
        // Judge only the pieces that can carry data: a tainted `ids` array that
        // became a placeholder list does not taint the query beside it.
        const carriers = parts.filter((p) => !isSafe(p));
        if (!carriers.some((p) => looksCallerControlled(p, ctx.taintedBindings))) return false;
      }
      if (!tainted && MIGRATION_PATH_RE.test(ctx.normalizedFilePath)) return false;
      ctx.report(
        passed,
        tainted
          ? "SQL is built from caller-controlled input via interpolation — this is SQL injection."
          : "SQL built by string interpolation instead of parameter binding — the data/grammar boundary is lost before the driver sees it.",
      );
      return true;
    };

    return {
      CallExpression: (node) => {
        const method = getMethodName(node);
        if (method && checkDriverCall(node, method)) return;
        const name = method ?? (node.callee?.type === "Identifier" ? String(node.callee.name) : null);
        const part = name ? injectedPart(node, name, ctx) : null;
        if (!part) return;
        const text = ctx.sourceText.slice(part.start, part.end).replace(/\s+/g, " ");
        ctx.report(
          (node.arguments as AstNode[])[0]!,
          `\`${text.length > 60 ? `${text.slice(0, 57)}…` : text}\` comes straight from the request and is joined into the SQL that \`${name}\` runs — this is SQL injection.`,
        );
      },
    };
  },
});
