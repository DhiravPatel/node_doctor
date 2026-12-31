import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, Visitors, DiagnosticContext } from "../../core/types.ts";
import { findEnclosingFunction, getCalleeName, staticMemberPath } from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";
import type { Binding } from "../../core/scope.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * A `BigInt` value coerced to a JS `number`, silently losing precision above
 * 2^53 (`Number.MAX_SAFE_INTEGER`).
 *
 * WHY THIS BITES IN PRODUCTION
 *   64-bit database ids (Postgres `bigint`/`bigserial`, Snowflake ids, Twitter
 *   ids) exceed 2^53, so `Number(row.id)` rounds to the nearest representable
 *   double and corrupts the id — two distinct rows collapse to the same number,
 *   a lookup returns the wrong record, and nothing throws. `+bigint` is worse:
 *   it throws `TypeError: Cannot convert a BigInt value to a number` at runtime.
 *   The lossless conversions are `String(x)` / `x.toString()`.
 *
 * WE FIRE ON three coercions of a value we can PROVE is a BigInt:
 *   - `Number(x)`            — rounds to a double,
 *   - `+x`                   — unary plus, which throws at runtime on a BigInt,
 *   - `parseInt(x)` / `parseFloat(x)` — stringify-then-reparse, still lossy.
 *
 * "PROVABLY A BIGINT" (§3.4 — sound toward silence). Only:
 *   - a BigInt literal (`123n`),
 *   - a `BigInt(...)` call result,
 *   - a `const` binding whose initializer is one of the above (a `let`/`var`
 *     could be reassigned to a plain number, so those stay silent).
 * We NEVER guess from a name (`id`, `bigId`): an unproven operand stays silent.
 *
 * A CHECKED RANGE IS EXACT. `Number(v)` cannot round once the code has shown that `v` is
 * at most 2^53: after `if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null;`, in the
 * branch where `v <= MAX`, or when `Number.isSafeInteger` judges the result. The
 * direction counts: `if (v <= MAX) return "small"; return Number(v);` converts exactly
 * the values that do not fit. `+x` throws at any size, so no check excuses it.
 *
 * ❌ const id = BigInt(row.id); res.json({ id: Number(id) }); // > 2^53 corrupts
 * ❌ const big = 90071992547409921n; doMath(+big);            // throws at runtime
 * ✅ const id = BigInt(row.id); res.json({ id: String(id) }); // lossless
 * ✅ String(big); big.toString();                             // lossless
 * ✅ v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();  // fits
 */

/** Coercion calls that turn their first argument into a JS number. */
const NUMERIC_COERCION_CALLS = new Set(["Number", "parseInt", "parseFloat"]);

/**
 * Is `node` provably a BigInt? A BigInt literal, a `BigInt(...)` result, or a
 * `const` alias chain terminating in one of those. Depth-guarded against a
 * pathological self-reference (invalid code, but never crash on it).
 */
const isKnownBigInt = (node: AstNode | null | undefined, ctx: DiagnosticContext, depth = 0): boolean => {
  if (!node || depth > 16) return false;
  // A BigInt literal surfaces as `value: <bigint>` with `bigint: "<digits>"`.
  if (node.type === "Literal" && (typeof node.value === "bigint" || typeof node.bigint === "string")) {
    return true;
  }
  // `BigInt(...)` — the constructor/converter always yields a BigInt.
  if (node.type === "CallExpression" && getCalleeName(node) === "BigInt") return true;
  // A `const` alias: resolve to its initializer and re-check.
  if (node.type === "Identifier") {
    const binding = ctx.scope.getBinding(node.name, node);
    if (!binding || binding.kind !== "const" || !binding.initNode) return false;
    return isKnownBigInt(binding.initNode, ctx, depth + 1);
  }
  return false;
};

/** 2^53: every integer up to here has a double of its own. */
const EXACT_LIMIT = 2 ** 53;

/** Is this expression a fixed number no larger than 2^53? */
const isWithinExactRange = (raw: AstNode | null | undefined, ctx: DiagnosticContext, depth = 0): boolean => {
  if (!raw || depth > 4) return false;
  if (raw.type === "Identifier") return isWithinExactRange(constInitializer(ctx.scope.resolveIdentifier(raw)), ctx, depth + 1);
  if (staticMemberPath(raw) === "Number.MAX_SAFE_INTEGER") return true;
  if (raw.type === "CallExpression" && getCalleeName(raw) === "BigInt") return isWithinExactRange((raw.arguments as AstNode[])[0], ctx, depth + 1);
  if (raw.type === "Literal") {
    const value = typeof raw.bigint === "string" ? Number(raw.bigint) : raw.value;
    return typeof value === "number" && value <= EXACT_LIMIT;
  }
  // `2n ** 53n`, and `2n ** 53n - 1n`.
  if (raw.type !== "BinaryExpression") return false;
  if (raw.operator === "-") return raw.right.type === "Literal" && isWithinExactRange(raw.left, ctx, depth + 1);
  return raw.operator === "**" && Number(raw.left.bigint ?? raw.left.value) === 2 && Number(raw.right.bigint ?? raw.right.value) <= 53;
};

/** Does `test` being `outcome` prove that `value` is at most 2^53? */
const boundsAbove = (raw: AstNode | null | undefined, outcome: boolean, value: Binding, ctx: DiagnosticContext, depth = 0): boolean => {
  if (!raw || depth > 8) return false;
  const proves = (n: AstNode, when: boolean): boolean => boundsAbove(n, when, value, ctx, depth + 1);
  switch (raw.type) {
    case "Identifier": // `const fits = v <= MAX;`
      return proves(constInitializer(ctx.scope.resolveIdentifier(raw)) as AstNode, outcome);
    case "UnaryExpression":
      return raw.operator === "!" && proves(raw.argument, !outcome);
    case "LogicalExpression":
      // `a && b` was true, so both were; it was false, so one of them was, whichever.
      if (raw.operator === "&&" ? outcome : raw.operator === "||" && !outcome) return proves(raw.left, outcome) || proves(raw.right, outcome);
      return raw.operator !== "??" && proves(raw.left, outcome) && proves(raw.right, outcome);
    case "BinaryExpression": {
      const isValue = (n: AstNode): boolean => n.type === "Identifier" && ctx.scope.resolveIdentifier(n) === value;
      const above = outcome ? "<" : ">"; // the sign that leaves `value` on the low side
      if (isValue(raw.left)) return (raw.operator === above || raw.operator === `${above}=`) && isWithinExactRange(raw.right, ctx);
      const below = outcome ? ">" : "<";
      return isValue(raw.right) && (raw.operator === below || raw.operator === `${below}=`) && isWithinExactRange(raw.left, ctx);
    }
    default:
      return false;
  }
};

const LEAVES = new Set(["ReturnStatement", "ThrowStatement", "ContinueStatement", "BreakStatement"]);

const alwaysLeaves = (branch: AstNode | null | undefined): boolean => {
  const last = branch?.type === "BlockStatement" ? (branch.body as AstNode[]).at(-1) : branch;
  return !!last && LEAVES.has(last.type);
};

/** Is `node` only reached once a check has shown that `value`, a `const`, fits in a double? */
const isRangeChecked = (node: AstNode, value: Binding, ctx: DiagnosticContext): boolean => {
  for (let at = node, parent = node.parent; parent; at = parent, parent = parent.parent) {
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      if (at !== parent.test && boundsAbove(parent.test, at === parent.consequent, value, ctx)) return true;
    } else if (parent.type === "LogicalExpression") {
      if (at === parent.right && parent.operator !== "??" && boundsAbove(parent.left, parent.operator === "&&", value, ctx)) return true;
    } else if (parent.type === "BlockStatement" || parent.type === "Program") {
      const body = parent.body as AstNode[];
      for (const earlier of body.slice(0, body.indexOf(at))) {
        if (earlier.type !== "IfStatement") continue;
        if (alwaysLeaves(earlier.consequent) && boundsAbove(earlier.test, false, value, ctx)) return true;
        if (alwaysLeaves(earlier.alternate) && boundsAbove(earlier.test, true, value, ctx)) return true;
      }
    }
  }
  return false;
};

/** `Number.isSafeInteger(Number(v))`, or `const n = Number(v); if (!Number.isSafeInteger(n)) …`. */
const isResultChecked = (call: AstNode, ctx: DiagnosticContext): boolean => {
  const checks = (n: AstNode, isResult: (arg: AstNode) => boolean): boolean =>
    n.type === "CallExpression" && getCalleeName(n) === "Number.isSafeInteger" && (n.arguments as AstNode[]).some(isResult);
  const parent = call.parent;
  if (!parent) return false;
  if (checks(parent, (arg) => arg === call)) return true;
  if (parent.type !== "VariableDeclarator" || parent.id?.type !== "Identifier" || parent.parent?.kind !== "const") return false;
  const result = ctx.scope.resolveIdentifier(parent.id);
  const around = findEnclosingFunction(call) ?? ctx.program;
  return findDescendant(around, (n) => checks(n, (arg) => arg.type === "Identifier" && ctx.scope.resolveIdentifier(arg) === result)) !== null;
};

export const noBigintPrecisionLoss = defineDiagnostic({
  id: "no-bigint-precision-loss",
  title: "BigInt coerced to a number loses precision",
  severity: "warn",
  category: "Bugs",
  scope: "file",
  tags: ["numeric"],
  defaultEnabled: true,
  confidence: "high",
  recommendation:
    "Keep 64-bit ids as BigInt or convert losslessly with `String(x)` / `x.toString()`. `Number(x)` rounds any value above 2^53 to the nearest double, and `+x` throws `TypeError` on a BigInt.",
  create: (ctx): Visitors => ({
    CallExpression: (node) => {
      const callee = getCalleeName(node);
      if (!callee || !NUMERIC_COERCION_CALLS.has(callee)) return;
      const arg = (node.arguments as AstNode[])?.[0];
      if (!arg || !isKnownBigInt(arg, ctx)) return;
      const value = arg.type === "Identifier" ? ctx.scope.resolveIdentifier(arg) : null;
      if ((value && isRangeChecked(node, value, ctx)) || isResultChecked(node, ctx)) return;
      ctx.report(node, `\`${callee}(...)\` coerces a BigInt to a number — values above 2^53 are silently rounded and corrupted. Use \`String(...)\` / \`.toString()\` for a lossless conversion.`);
    },
    UnaryExpression: (node) => {
      // Only unary `+` coerces to number (and throws on a BigInt at runtime);
      // unary `-` on a BigInt stays a BigInt, so it is not a precision loss.
      if (node.operator !== "+") return;
      if (!isKnownBigInt(node.argument, ctx)) return;
      ctx.report(node, "Unary `+` on a BigInt throws `TypeError: Cannot convert a BigInt value to a number` at runtime. Use `Number(...)` only if the value fits in 2^53, or `String(...)` to keep it lossless.");
    },
  }),
});
