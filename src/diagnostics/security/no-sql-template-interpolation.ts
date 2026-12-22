import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import {
  getMethodName,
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
 *  - a NUMERIC coercion — `Number(x)`, `parseInt(x)`, `Math.*(…)`, `.length`;
 *  - a `const` bound to a plain literal.
 *
 * Also silent in a MIGRATION file unless request data reaches the query: a
 * migration interpolates table prefixes and column constants into DDL, and is
 * run by the developer, not by a caller. (n8n's migrations alone were several
 * hundred findings.) Caller-controlled input is reported everywhere.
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
const ESCAPE_CALL_RE = /^(?:escape(?:Id|Identifier|Literal|String|Value)?|quote(?:Ident|Identifier|Literal|Name|Table|Column)?|quote_ident|quote_literal|sqlIdent|ident)$/i;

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

const NUMERIC_CALLS = new Set(["Number", "parseInt", "parseFloat"]);

const isNumeric = (n: AstNode): boolean => {
  if (n.type === "Literal" && typeof n.value === "number") return true;
  if (n.type === "UnaryExpression" && (n.operator === "+" || n.operator === "-")) return true;
  if (n.type === "MemberExpression" && !n.computed && n.property?.name === "length") return true;
  if (n.type === "CallExpression") {
    const c = n.callee as AstNode;
    if (c?.type === "Identifier" && NUMERIC_CALLS.has(c.name)) return true;
    if (c?.type === "MemberExpression" && c.object?.type === "Identifier" && c.object.name === "Math") return true;
  }
  return false;
};

/** Is this interpolated piece incapable of carrying caller data into the SQL grammar? */
const isInert = (n: AstNode, ctx: DiagnosticContext, hops: number): boolean => {
  if (n.type === "ParenthesizedExpression") return isInert(n.expression, ctx, hops);
  if (isPlaceholderList(n) || isEscapeCall(n) || isNumeric(n)) return true;
  if (n.type === "Literal") return true;
  if (n.type === "TemplateLiteral" && ((n.expressions as AstNode[]) ?? []).length === 0) return true;
  if (n.type === "Identifier" && hops > 0) {
    const binding = ctx.scope.getBinding(n.name, n);
    const init = binding?.initNode;
    // A plain `const x = …` only — destructuring binds a PART of its initializer.
    const decl = binding?.declNode;
    if (binding?.kind !== "const" || !init || decl?.parent?.type !== "VariableDeclarator" || decl.parent.id !== decl) {
      return false;
    }
    return isInert(init, ctx, hops - 1);
  }
  return false;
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
  create: (ctx) => ({
    CallExpression: (node) => {
      const method = getMethodName(node);
      if (!method) return;
      const isRaw = RAW_SINKS.has(method);
      const isAmbiguous = AMBIGUOUS_SINKS.has(method);
      if (!isRaw && !isAmbiguous) return;

      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0) return;
      if (!hasInterpolation(arg0) && !isStringConcatWithVariable(arg0)) return;

      // For ambiguous sinks, require the string to actually look like SQL.
      if (isAmbiguous && !SQL_KEYWORD_RE.test(staticText(arg0))) return;

      // Inert pieces cannot carry data whatever their provenance: a placeholder
      // list built from a tainted array discards every element.
      const parts = interpolatedParts(arg0);
      if (parts.length > 0 && parts.every((p) => isInert(p, ctx, 2))) return;
      const tainted = looksCallerControlled(arg0, ctx.taintedBindings);
      if (!tainted && MIGRATION_PATH_RE.test(ctx.normalizedFilePath)) return;
      ctx.report(
        arg0,
        tainted
          ? "SQL is built from caller-controlled input via interpolation — this is SQL injection."
          : "SQL built by string interpolation instead of parameter binding — the data/grammar boundary is lost before the driver sees it.",
      );
    },
  }),
});
