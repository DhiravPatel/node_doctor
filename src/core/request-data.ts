/**
 * Is this expression, provably and without a gap, text the caller sent?
 *
 * The taint pass answers "does this mention something derived from a request",
 * which is right for wording a message and too wide for making a claim: a row
 * fetched BY a request id is "derived" too. This follows only steps that hand the
 * caller's text on unchanged — a property, `JSON.parse`, `trim`, a variable, a
 * `for…of` element, a place inside a longer string — and stops at anything else. An unknown function may escape
 * its argument, `Number()` does, and a value tested anywhere in the function may
 * have been validated. All of those count as "not proven".
 */

import type { AstNode, DiagnosticContext } from "./types.ts";
import { getCalleeName, getMethodName, isFunctionLike, REQUEST_ROOTS, unwrapChain } from "./ast.ts";
import type { Binding } from "./scope.ts";
import { findDescendant, walk } from "./walk.ts";

/** What the question needs to know about a file. A rule's context already has it. */
export interface RequestDataContext extends Pick<DiagnosticContext, "program" | "scope" | "sourceText" | "taintedBindings"> {
  /** Parameters known to be given raw request data by a caller in another function. */
  rawParams?: ReadonlySet<Binding>;
  /** What a parameter was given at the call being followed, and where to read that. */
  args?: ReadonlyMap<Binding, readonly PassedValue[]>;
  /** The function behind a call, in any file. Present once the project graph is built. */
  resolveCall?: (call: AstNode, ctx: RequestDataContext) => { fn: AstNode; ctx: RequestDataContext } | null;
}

export interface PassedValue {
  node: AstNode;
  ctx: RequestDataContext;
}

/** Every value a binding is given, as recorded by the caller's own index. */
export type WritesTo = (binding: Binding, ctx: RequestDataContext) => AstNode[];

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
const isRequestObject = (raw: AstNode | null | undefined, ctx: RequestDataContext): boolean => {
  const n = unwrapChain(raw);
  if (n?.type === "MemberExpression") return ["req", "request"].includes(propertyName(n) ?? "") && isRequestObject(n.object, ctx);
  return n?.type === "Identifier" && REQUEST_ROOTS.has(n.name) && ctx.taintedBindings.hasRef(n);
};

const enclosingFunction = (n: AstNode): AstNode | null => {
  let at = n.parent as AstNode | null | undefined;
  while (at && !isFunctionLike(at)) at = at.parent as AstNode | null | undefined;
  return at ?? null;
};

/** NestJS, routing-controllers and look-alikes: `@Param("id") id: string`. */
const REQUEST_DECORATORS = new Set(["Body", "Query", "Param", "Headers", "QueryParam", "BodyParam", "HeaderParam"]);
/** Types that no validation pipe can check: there is no class to read rules from. */
const UNCHECKED_TYPES = new Set(["TSAnyKeyword", "TSUnknownKeyword", "TSObjectKeyword", "TSTypeLiteral"]);

/**
 * Is this parameter filled from the request with nothing between? A second argument
 * is a pipe (`ParseUUIDPipe`), and a class type may be a validated DTO.
 */
const isRequestParameter = (param: AstNode): boolean => {
  const holder = param.parent?.type === "AssignmentPattern" ? (param.parent as AstNode) : param;
  const decorators = [...((param.decorators as AstNode[]) ?? []), ...(holder === param ? [] : ((holder.decorators as AstNode[]) ?? []))];
  const from = decorators.map((d) => d.expression as AstNode);
  if (from.length !== 1 || from[0]!.type !== "CallExpression" || !REQUEST_DECORATORS.has(getCalleeName(from[0]!) ?? "")) return false;
  const args = from[0]!.arguments as AstNode[];
  const type = param.typeAnnotation?.typeAnnotation as AstNode | undefined;
  if (args.length === 1 && typeof args[0]!.value === "string") return !type || type.type === "TSStringKeyword" || UNCHECKED_TYPES.has(type.type);
  return args.length === 0 && (!type || UNCHECKED_TYPES.has(type.type) || (type.type === "TSTypeReference" && type.typeName?.name === "Record"));
};

/** Every expression a function tests, as text. One walk per function, however many values are asked about. */
const checkedTexts = new WeakMap<AstNode, Set<string>>();

const collectCheckedTexts = (fn: AstNode, textOf: (n: AstNode) => string): Set<string> => {
  const checked = new Set<string>();
  const add = (n: AstNode | null | undefined): void => void (n && checked.add(textOf(n)));
  const visit = (n: AstNode): void => {
    if (n.type === "UnaryExpression" && n.operator === "typeof") {
      // `typeof x === "string"` proves nothing here: a string is what injects.
      const other = n.parent?.type === "BinaryExpression" ? (n.parent.left === n ? n.parent.right : n.parent.left) : null;
      if (["number", "bigint", "boolean"].includes(String(other?.value))) add(n.argument);
    } else if (n.type === "SwitchStatement") {
      add(n.discriminant);
    } else if (n.type === "CallExpression" && CHECKS.has(getMethodName(n) ?? getCalleeName(n) ?? "")) {
      if (getMethodName(n) === "match") add(unwrapChain(n.callee)?.object as AstNode);
      for (const arg of n.arguments as AstNode[]) {
        add(arg);
        // `String(x)`, `Number(x)`: the check is about `x` all the same.
        if (arg.type === "CallExpression") for (const inner of arg.arguments as AstNode[]) add(inner);
      }
    }
  };
  walk(fn, { enter: visit });
  return checked;
};

/** `if (isNaN(x)) …`, `ALLOWED.includes(x)`, `/^\d+$/.test(x)`, `typeof x === "number"` in the same function. */
const isCheckedNearby = (value: AstNode, ctx: RequestDataContext): boolean => {
  const fn = enclosingFunction(value);
  if (!fn) return false;
  const textOf = (n: AstNode): string => ctx.sourceText.slice(n.start, n.end).replace(/\s|\?|!/g, "");
  let checked = checkedTexts.get(fn);
  if (!checked) checkedTexts.set(fn, (checked = collectCheckedTexts(fn, textOf)));
  return checked.has(textOf(value));
};

const RELATIONAL = new Set([">", ">=", "<", "<="]);

const conjuncts = (test: AstNode): AstNode[] =>
  test.type === "LogicalExpression" && test.operator === "&&" ? [...conjuncts(test.left), ...conjuncts(test.right)] : [test];

/**
 * Inside `if (x > 0) { … }`, `x` is a number or text that spells one: a comparison
 * with a number is false for anything else, so `1 OR 1=1` never gets in.
 */
export const isNumberHere = (value: AstNode, ctx: RequestDataContext): boolean => {
  const textOf = (n: AstNode): string => ctx.sourceText.slice(n.start, n.end).replace(/\s|\?|!/g, "");
  const text = textOf(value);
  const isNumber = (n: AstNode): boolean => n.type === "Literal" && typeof n.value === "number";
  const proves = (test: AstNode): boolean =>
    conjuncts(test).some((c) => c.type === "BinaryExpression" && RELATIONAL.has(c.operator) && ((isNumber(c.right) && textOf(c.left) === text) || (isNumber(c.left) && textOf(c.right) === text)));
  let from = value;
  for (let at = value.parent as AstNode | null | undefined; at && !isFunctionLike(at); from = at, at = at.parent as AstNode | null | undefined) {
    const test = (at.type === "IfStatement" || at.type === "ConditionalExpression") && at.consequent === from ? at.test : at.type === "LogicalExpression" && at.operator === "&&" && at.right === from ? at.left : null;
    if (!test || !proves(test)) continue;
    // Written again inside the branch: the test spoke of the old value.
    const root = text.split(/[.[]/)[0]!;
    if (findDescendant(from, (n) => n.type === "AssignmentExpression" && textOf(n.left).split(/[.[]/)[0] === root && (textOf(n.left) === root || text.startsWith(textOf(n.left)))) === null) return true;
  }
  return false;
};

/** Text with only literals and proven numbers in it: a default, not the sanitised form of another write. */
const isPlain = (n: AstNode, ctx: RequestDataContext): boolean =>
  n.type === "Literal" ||
  (n.type === "TemplateLiteral" && (n.expressions as AstNode[]).every((e) => isPlain(e, ctx))) ||
  (n.type === "BinaryExpression" && n.operator === "+" && isPlain(n.left, ctx) && isPlain(n.right, ctx)) ||
  ((n.type === "Identifier" || n.type === "MemberExpression") && isNumberHere(n, ctx));

export const isRawRequestData = (raw: AstNode | null | undefined, ctx: RequestDataContext, writesTo: WritesTo, hops = MAX_HOPS): boolean => {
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
    case "TemplateLiteral":
      return (n.expressions as AstNode[]).some(next);
    case "BinaryExpression":
      return n.operator === "+" && (next(n.left) || next(n.right));
    case "MemberExpression": {
      const name = propertyName(n);
      if (name === "length") return false;
      const isPart = name !== null && CALLER_PARTS.has(name) && isRequestObject(n.object, ctx);
      return (isPart || next(n.object)) && !isCheckedNearby(n, ctx) && !isNumberHere(n, ctx);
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
      if (!binding) return false;
      const writes = writesTo(binding, ctx);
      if (binding.kind === "param") return (!!ctx.rawParams?.has(binding) || isRequestParameter(binding.declNode)) && writes.every((w) => w.type === "Literal" || next(w)) && !isCheckedNearby(n, ctx) && !isNumberHere(n, ctx);
      if (!["const", "let", "var"].includes(binding.kind)) return false;
      // Another write may be the sanitised value, so every one has to be raw or a plain default.
      return writes.some(next) && writes.every((w) => isPlain(w, ctx) || next(w)) && !isCheckedNearby(n, ctx) && !isNumberHere(n, ctx);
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
