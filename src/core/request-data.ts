/**
 * Is this expression, provably and without a gap, text the caller sent?
 *
 * The taint pass answers "does this mention something derived from a request",
 * which is right for wording a message and too wide for making a claim: a row
 * fetched BY a request id is "derived" too. This follows only steps that hand the
 * caller's text on unchanged — a property, `JSON.parse`, `trim`, a variable, a
 * `for…of` element — and stops at anything else. An unknown function may escape
 * its argument, `Number()` does, and a value tested anywhere in the function may
 * have been validated. All of those count as "not proven".
 */

import type { AstNode, DiagnosticContext } from "./types.ts";
import { getCalleeName, getMethodName, isFunctionLike, REQUEST_ROOTS, unwrapChain } from "./ast.ts";
import type { Binding } from "./scope.ts";
import { findDescendant } from "./walk.ts";

/** Every value a binding is given, as recorded by the caller's own index. */
export type WritesTo = (binding: Binding, ctx: DiagnosticContext) => AstNode[];

const CALLER_PARTS = new Set(["body", "query", "params", "headers", "cookies"]);
/** AdonisJS and Hono read the request through methods. */
const CALLER_METHODS = new Set(["input", "all", "qs", "only", "param", "body", "query"]);
const SAME_TEXT_METHODS = new Set([
  "trim", "trimStart", "trimEnd", "toString", "toLowerCase", "toUpperCase", "split", "join", "slice", "substring", "substr", "concat",
]);
const CHECKS = new Set(["isNaN", "isInteger", "isSafeInteger", "isFinite", "test", "match", "includes", "has", "indexOf", "isUUID", "isUuid", "isInt", "isNumeric"]);

const MAX_HOPS = 8;

const propertyName = (n: AstNode): string | null =>
  n.computed ? (typeof n.property?.value === "string" ? n.property.value : null) : (n.property?.name ?? null);

/** `req`, `request`, `ctx`, or `ctx.request`. */
const isRequestObject = (raw: AstNode | null | undefined, ctx: DiagnosticContext): boolean => {
  const n = unwrapChain(raw);
  if (n?.type === "MemberExpression") return ["req", "request"].includes(propertyName(n) ?? "") && isRequestObject(n.object, ctx);
  return n?.type === "Identifier" && REQUEST_ROOTS.has(n.name) && ctx.taintedBindings.hasRef(n);
};

const enclosingFunction = (n: AstNode): AstNode | null => {
  let at = n.parent as AstNode | null | undefined;
  while (at && !isFunctionLike(at)) at = at.parent as AstNode | null | undefined;
  return at ?? null;
};

/** `if (isNaN(x)) …`, `ALLOWED.includes(x)`, `/^\d+$/.test(x)`, `typeof x === "number"` in the same function. */
const isCheckedNearby = (value: AstNode, ctx: DiagnosticContext): boolean => {
  const fn = enclosingFunction(value);
  if (!fn) return false;
  const text = (n: AstNode): string => ctx.sourceText.slice(n.start, n.end).replace(/\s|\?|!/g, "");
  const wanted = text(value);
  const isValue = (n: AstNode): boolean => text(n) === wanted;
  return (
    findDescendant(fn, (n) => {
      // `typeof x === "string"` proves nothing here: a string is what injects.
      if (n.type === "UnaryExpression" && n.operator === "typeof") {
        const other = n.parent?.type === "BinaryExpression" ? (n.parent.left === n ? n.parent.right : n.parent.left) : null;
        return isValue(n.argument) && ["number", "bigint", "boolean"].includes(String(other?.value));
      }
      if (n.type === "SwitchStatement") return isValue(n.discriminant);
      if (n.type !== "CallExpression" || !CHECKS.has(getMethodName(n) ?? getCalleeName(n) ?? "")) return false;
      if (getMethodName(n) === "match" && isValue(unwrapChain(n.callee)?.object as AstNode)) return true;
      // `String(x)`, `Number(x)`: the check is about `x` all the same.
      return (n.arguments as AstNode[]).some((a) => isValue(a) || (a.type === "CallExpression" && (a.arguments as AstNode[]).some(isValue)));
    }) !== null
  );
};

export const isRawRequestData = (raw: AstNode | null | undefined, ctx: DiagnosticContext, writesTo: WritesTo, hops = MAX_HOPS): boolean => {
  const n = unwrapChain(raw);
  if (!n || hops === 0) return false;
  const next = (x: AstNode | null | undefined): boolean => isRawRequestData(x, ctx, writesTo, hops - 1);
  switch (n.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return next(n.expression);
    case "AwaitExpression":
      return next(n.argument);
    case "LogicalExpression":
      return next(n.left) || next(n.right);
    case "ConditionalExpression":
      return next(n.consequent) || next(n.alternate);
    case "MemberExpression": {
      const name = propertyName(n);
      if (name === "length") return false;
      const isPart = name !== null && CALLER_PARTS.has(name) && isRequestObject(n.object, ctx);
      return (isPart || next(n.object)) && !isCheckedNearby(n, ctx);
    }
    case "CallExpression": {
      const args = n.arguments as AstNode[];
      const callee = getCalleeName(n);
      if (callee === "String" || callee === "JSON.parse") return next(args[0]);
      const method = getMethodName(n);
      const on = unwrapChain(n.callee)?.type === "MemberExpression" ? (unwrapChain(n.callee)!.object as AstNode) : null;
      if (!method || !on) return false;
      return (CALLER_METHODS.has(method) && isRequestObject(on, ctx)) || (SAME_TEXT_METHODS.has(method) && next(on));
    }
    case "Identifier": {
      const binding = ctx.scope.resolveIdentifier(n);
      if (!binding || !["const", "let", "var"].includes(binding.kind)) return false;
      const writes = writesTo(binding, ctx);
      // Another write may be the sanitised value, so every one has to be raw or a plain default.
      return writes.some(next) && writes.every((w) => w.type === "Literal" || next(w)) && !isCheckedNearby(n, ctx);
    }
    case "Property": {
      // `const { id } = req.body` — the pattern element stands for the value it takes.
      const declarator = n.parent?.parent as AstNode | undefined;
      return n.value?.type !== "ObjectPattern" && declarator?.type === "VariableDeclarator" && next(declarator.init);
    }
    case "ForOfStatement":
      return next(n.right);
    default:
      return false;
  }
};
