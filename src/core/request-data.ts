/**
 * Is this expression, provably and without a gap, text the caller sent?
 *
 * The taint pass answers "does this mention something derived from a request",
 * which is right for wording a message and too wide for making a claim: a row
 * fetched BY a request id is "derived" too. This follows only steps that hand the
 * caller's text on unchanged — a property, `JSON.parse`, `trim`, a variable, an element
 * of a list, a place inside a longer string — and stops at anything else. An unknown
 * function may escape its argument, `Number()` does, and a value tested anywhere in the
 * function may have been validated. All of those count as "not proven". A short function
 * whose body can be read is not unknown: what it returns is judged like any other value,
 * and so is a field that a zod schema takes as any text at all.
 *
 * ## Fields
 *
 * A write to `data.now` says nothing about `data.id`, so only writes that reach the
 * field being read are judged. Reading the whole object (`save(data)`) reads every
 * field, and one that the server filled in disproves it.
 *
 * ## Checks
 *
 * Two kinds. A test by name (`isNaN(x)`, `ALLOWED.includes(x)`) counts anywhere in the
 * function, because its result may travel in ways this does not follow. A comparison
 * (`x === "a"`, `COLUMNS[x]`, `ids.every(…)`) counts only where it holds: inside its
 * branch, or after an early exit.
 *
 * ## Writes
 *
 * Every write to a variable has to be the caller's text or a default, because another one
 * may be its cleaned form. Left out are the writes that cannot be what is read: those that
 * only run later, and those that one which always runs has written over (`reachingWrites`).
 */

import type { AstNode, DiagnosticContext } from "./types.ts";
import { getCalleeName, getMethodName, getPropertyValue, isFunctionLike, looksCallerControlled, REQUEST_ROOTS, unwrapChain } from "./ast.ts";
import type { Binding } from "./scope.ts";
import { importedName } from "./import-source.ts";
import { constInitializer } from "./scope.ts";
import { collectDescendants, findDescendant, walk } from "./walk.ts";

/** What the question needs to know about a file. A rule's context already has it. */
export interface RequestDataContext extends Pick<DiagnosticContext, "program" | "scope" | "sourceText" | "taintedBindings"> {
  /** Parameters known to be given raw request data by a caller in another function. */
  rawParams?: ReadonlySet<Binding>;
  /** What a parameter was given at the call being followed, and where to read that. */
  args?: ReadonlyMap<Binding, readonly PassedValue[]>;
  /** The function behind a call, in any file. Present once the project graph is built. */
  resolveCall?: (call: AstNode, ctx: RequestDataContext) => { fn: AstNode; ctx: RequestDataContext } | null;
  /** The value an imported name stands for, in the file that exports it. Present with `resolveCall`. */
  resolveImport?: (id: AstNode) => PassedValue | null;
  /** The text goes to a database that reads `\\'` as a quote inside a string, as ClickHouse does. */
  backslashEscapes?: boolean;
  /** The text is no SQL: doubling the quotes in it settles nothing. */
  isNotSql?: boolean;
}

/**
 * Where doubling the quotes is no escape: in a string that ClickHouse reads, where `\\'` is a
 * quote too, and outside of a string, where there is no quote to get past.
 */
export type WeakEscape = "backslash" | "unquoted";

/**
 * How to read a value: with doubled quotes counting for nothing, or only as far as it is
 * written `here`, without looking into the functions that made it.
 */
type Reading = WeakEscape | "here";

export interface PassedValue {
  node: AstNode;
  ctx: RequestDataContext;
}

/** The parameters of `fn`, matched with what this call passes for them. */
export const passedValues = (fn: AstNode, own: RequestDataContext, call: AstNode, from: RequestDataContext): Map<Binding, PassedValue[]> => {
  const passed = new Map<Binding, PassedValue[]>();
  const args = call.arguments as AstNode[];
  if (args.some((a) => a.type === "SpreadElement")) return passed;
  for (const [i, param] of (fn.params as AstNode[]).entries()) {
    const id = param.type === "AssignmentPattern" ? param.left : param;
    const binding = id?.type === "Identifier" ? own.scope.resolveIdentifier(id) : null;
    if (!binding) continue;
    const values: PassedValue[] = [];
    if (args[i]) values.push({ node: args[i]!, ctx: from });
    if (param.type === "AssignmentPattern") values.push({ node: param.right, ctx: own });
    passed.set(binding, values); // none at all is `undefined`
  }
  return passed;
};

/** Every value a binding is given, as recorded by the caller's own index. */
export type WritesTo = (binding: Binding, ctx: RequestDataContext) => AstNode[];

const CALLER_PARTS = new Set(["body", "query", "params", "headers", "cookies"]);
/** AdonisJS and Hono read the request through methods. */
const CALLER_METHODS = new Set(["input", "all", "qs", "only", "param", "body", "query"]);
const SAME_TEXT_METHODS = new Set([
  "trim", "trimStart", "trimEnd", "toString", "toLowerCase", "toUpperCase", "split", "join", "slice", "substring", "substr", "concat",
]);
/** Give the same text back in another spelling: whatever was injected is still in it. */
const DECODERS = new Set(["String", "JSON.parse", "decodeURIComponent", "decodeURI", "unescape", "atob", "Buffer.from"]);
/** List methods that hand each element to a callback as its first argument. */
const ELEMENT_CALLBACKS = new Set(["forEach", "map", "flatMap", "filter", "some", "every", "find", "findIndex"]);
const CHECKS = new Set(["isNaN", "isInteger", "isSafeInteger", "isFinite", "test", "match", "includes", "has", "indexOf", "isUUID", "isUuid", "isInt", "isNumeric", "isIP", "isIPv4", "isIPv6"]);

/** Variables followed one into the next. Walking down one expression costs nothing: it ends by itself. */
const MAX_HOPS = 12;
/** Steps before giving up on one question, whatever the shape of the code. */
const MAX_STEPS = 4000;

/** The object a method is called on. */
const calledOn = (call: AstNode): AstNode | null => {
  const callee = unwrapChain(call.callee);
  return callee?.type === "MemberExpression" ? (callee.object as AstNode) : null;
};

const isReplace = (n: AstNode): boolean => n.type === "CallExpression" && /^replace(?:All)?$/.test(getMethodName(n) ?? "");
/** What a `replace` looks for, when it is written there. */
const replacedText = (n: AstNode): string | null => {
  const pattern = (n.arguments as AstNode[])[0];
  return pattern?.regex ? String(pattern.regex.pattern) : typeof pattern?.value === "string" ? pattern.value : null;
};

/** `name.replace(/"/g, '""')` — doubling the quote character is identifier/literal escaping. */
export const doublesQuotes = (n: AstNode): boolean => {
  const replacement = isReplace(n) ? (n.arguments as AstNode[])[1] : null;
  return /^(?:"|'|`|\\"|\\')$/.test((replacement && replacedText(n)) ?? "") && typeof replacement?.value === "string" && replacement.value.length === 2;
};

/** `.replace(/\\/g, …)` earlier in the same chain. */
export const escapesBackslashes = (n: AstNode): boolean => {
  for (let at = calledOn(n); at?.type === "CallExpression"; at = calledOn(at)) if (isReplace(at) && (replacedText(at) ?? "").includes("\\")) return true;
  return false;
};

/**
 * `.replace(/&#039;/g, "'")`, `.replace(/[<>]/g, "")`: looks for a few given characters, none
 * of which is needed to get out of a string or a number. `/[^0-9]/` and `/'/` do stop that.
 */
const leavesTextOpen = (n: AstNode): boolean => {
  const sought = isReplace(n) && (n.arguments as AstNode[])[1]?.type === "Literal" ? replacedText(n) : null;
  return sought !== null && !/['"`^.*=-]|\\[^sbntr/]/.test(sought);
};

const propertyName = (n: AstNode): string | null =>
  n.computed ? (typeof n.property?.value === "string" ? n.property.value : null) : (n.property?.name ?? null);

/** Names from an object down to a part of it. `null` is an index or a computed name. */
type Path = readonly (string | null)[];
/** Deeper names are dropped, which reads the part above them: never less strict. */
const MAX_PATH = 4;

const under = (name: string | null, path: Path): Path => [name, ...path].slice(0, MAX_PATH);

/** The variable at the start of `data.rows[0].id`, and the names after it. */
const memberPath = (raw: AstNode): { root: AstNode; path: Path } => {
  const path: (string | null)[] = [];
  let at = unwrapChain(raw)!;
  while (at.type === "MemberExpression") {
    path.unshift(propertyName(at));
    at = unwrapChain(at.object)!;
  }
  return { root: at, path };
};

/** Where a recorded write lands inside its variable: `[]` for the whole of it. */
const writePath = (w: AstNode): Path => {
  const by = w.parent as AstNode | undefined;
  if (by?.type === "AssignmentExpression" && by.right === w) return memberPath(by.left).path;
  return by?.type === "CallExpression" ? [null] : []; // `list.push(w)`
};

/** Can a write to `a` change what reading `b` gives? */
const touches = (a: Path, b: Path): boolean => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== null && b[i] !== null && a[i] !== b[i]) return false;
  return true;
};

/** Are these the same variable or field, with nothing written to it after `since`? */
export const isSameValue = (a: AstNode, b: AstNode, since: number, ctx: RequestDataContext, writesTo: WritesTo): boolean => {
  const [x, y] = [memberPath(a), memberPath(b)];
  const root = variableOf(x.root, ctx);
  if (!root || variableOf(y.root, ctx) !== root) return false;
  if (x.path.length !== y.path.length || x.path.some((name, i) => name === null || name !== y.path[i])) return false;
  return x.path.length === 0 || !writesTo(root, ctx).some((w) => w.start > since && touches(writePath(w), x.path));
};

/** `req`, `request`, `ctx`, or `ctx.request`. */
const isRequestObject = (raw: AstNode | null | undefined, ctx: RequestDataContext): boolean => {
  const n = unwrapChain(raw);
  if (n?.type === "MemberExpression") return ["req", "request"].includes(propertyName(n) ?? "") && isRequestObject(n.object, ctx);
  return n?.type === "Identifier" && REQUEST_ROOTS.has(n.name) && ctx.taintedBindings.hasRef(n);
};

export const enclosingFunction = (n: AstNode): AstNode | null => {
  let at = n.parent as AstNode | null | undefined;
  while (at && !isFunctionLike(at)) at = at.parent as AstNode | null | undefined;
  return at ?? null;
};

/** Names that are assigned in a file without being declared there, by the outermost function around it. */
const undeclared = new WeakMap<AstNode, Map<AstNode, Map<string, Binding>>>();

const outermostFunction = (n: AstNode): AstNode | null => {
  let found: AstNode | null = null;
  for (let fn = enclosingFunction(n); fn; fn = enclosingFunction(fn)) found = fn;
  return found;
};

/**
 * The variable behind a name. `id = req.body.id` without a declaration makes a global, and
 * the function that fills it reads it back like a variable of its own. What another function
 * finds in it depends on which ran last, so there it stays unknown.
 */
export const variableOf = (id: AstNode, ctx: Pick<RequestDataContext, "program" | "scope">): Binding | null => {
  const binding = ctx.scope.resolveIdentifier(id);
  if (binding || id.type !== "Identifier") return binding;
  let index = undeclared.get(ctx.program);
  if (!index) {
    undeclared.set(ctx.program, (index = new Map()));
    for (const { left } of collectDescendants(ctx.program, (n) => n.type === "AssignmentExpression" && n.left?.type === "Identifier")) {
      const fn = ctx.scope.resolveIdentifier(left) ? null : outermostFunction(left);
      if (!fn) continue;
      let names = index.get(fn);
      if (!names) index.set(fn, (names = new Map()));
      if (!names.has(left.name)) names.set(left.name, { name: left.name, kind: "let", declNode: left, initNode: null, scopeKind: "function", rewritten: true });
    }
  }
  const fn = index.size > 0 ? outermostFunction(id) : null;
  return (fn && index.get(fn)?.get(id.name)) ?? null;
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

const texts = new WeakMap<AstNode, string>();

/** Source text without spacing and without the two spellings of one member: `data["id"]` is `data.id`. */
const textOf = (n: AstNode, ctx: RequestDataContext): string => {
  let text = texts.get(n);
  if (text === undefined) {
    text = ctx.sourceText.slice(n.start, n.end).replace(/\s|\?|!/g, "").replace(/\[(["'`])([A-Za-z_$][\w$]*)\1\]/g, ".$2");
    texts.set(n, text);
  }
  return text;
};

// ---------------------------------------------------------------------------
// Checks that count anywhere in the function
// ---------------------------------------------------------------------------

/** What a function tests, as text, each with the places it is tested. One walk per function. */
const checkedTexts = new WeakMap<AstNode, Map<string, AstNode[]>>();

const SEARCHES = new Set(["includes", "has", "indexOf"]);
const LIST_FILLERS = new Set(["push", "unshift", "add", "set"]);

const checkedIn = (fn: AstNode, ctx: RequestDataContext): Map<string, AstNode[]> => {
  let checked = checkedTexts.get(fn);
  if (checked) return checked;
  checkedTexts.set(fn, (checked = new Map()));
  const add = (n: AstNode | null | undefined): void => {
    if (!n) return;
    const text = textOf(n, ctx);
    checked!.set(text, [...(checked!.get(text) ?? []), n]);
  };
  /** `list` + value put into it, and names of indexes that only take an element out. */
  const filled = new Set<string>();
  const removedAt = new Set<string>();
  const calls: AstNode[] = [];
  const visit = (n: AstNode): void => {
    if (n.type === "UnaryExpression" && n.operator === "typeof") {
      // `typeof x === "string"` proves nothing here: a string is what injects.
      const other = n.parent?.type === "BinaryExpression" ? (n.parent.left === n ? n.parent.right : n.parent.left) : null;
      if (["number", "bigint", "boolean"].includes(String(other?.value))) add(n.argument);
    } else if (n.type === "SwitchStatement") {
      add(n.discriminant);
    } else if (n.type === "CallExpression") {
      const method = getMethodName(n) ?? getCalleeName(n) ?? "";
      const on = unwrapChain(n.callee)?.object as AstNode | undefined;
      if (CHECKS.has(method)) calls.push(n);
      else if (getCalleeName(n) === "Array.isArray" && n.arguments[0]) checked!.set(`Array.isArray:${textOf(n.arguments[0], ctx)}`, [n]);
      else if (on && LIST_FILLERS.has(method)) for (const arg of n.arguments as AstNode[]) filled.add(`${textOf(on, ctx)}<${textOf(arg, ctx)}`);
      else if (on && method === "splice" && n.arguments[0]) removedAt.add(`${textOf(on, ctx)}<${textOf(n.arguments[0], ctx)}`);
    }
  };
  walk(fn, { enter: visit });

  /**
   * `if (seen.indexOf(id) === -1) seen.push(id)` keeps a list free of repeats, and
   * `list.splice(list.indexOf(id), 1)` takes one out. Neither turns a value away.
   */
  const isBookkeeping = (call: AstNode, method: string): boolean => {
    const on = unwrapChain(call.callee)?.object as AstNode | undefined;
    const value = (call.arguments as AstNode[])[0];
    if (!on || !value || !SEARCHES.has(method)) return false;
    const list = textOf(on, ctx);
    if (filled.has(`${list}<${textOf(value, ctx)}`)) return true;
    const holder = call.parent?.type === "VariableDeclarator" && call.parent.id?.type === "Identifier" ? (call.parent.id as AstNode) : call;
    return method === "indexOf" && removedAt.has(`${list}<${textOf(holder, ctx)}`);
  };
  for (const n of calls) {
    const method = getMethodName(n) ?? getCalleeName(n) ?? "";
    if (isBookkeeping(n, method)) continue;
    if (method === "match") add(unwrapChain(n.callee)?.object as AstNode);
    for (const arg of n.arguments as AstNode[]) {
      add(arg);
      // `String(x)`, `Number(x)`: the check is about `x` all the same.
      if (arg.type === "CallExpression") for (const inner of arg.arguments as AstNode[]) add(inner);
    }
  }
  return checked;
};

/** Does `fn` declare this binding, itself or in a block of its own? */
const declares = (fn: AstNode, binding: Binding): boolean => {
  for (let at: AstNode | null | undefined = binding.declNode; at; at = at.parent as AstNode | null | undefined) if (at === fn) return true;
  return false;
};

/**
 * `const isSql = /\bselect\b/i.test(x)`, where it came out true: the text has that word
 * in it, and whatever else the caller wrote. Where it came out false it may have refused.
 */
const isWordSearch = (tested: AstNode, value: AstNode, ctx: RequestDataContext): boolean => {
  const call = tested.parent as AstNode | undefined;
  const pattern = call?.type === "CallExpression" && getMethodName(call) === "test" ? unwrapChain(call.callee)?.object?.regex?.pattern : undefined;
  if (typeof pattern !== "string" || !/^[\w\s|()?:\\]+$/.test(pattern)) return false;
  for (let g = guardsAt(value); g; g = g.next) {
    const test = unwrap(g.test)!;
    if (g.holds && !g.bare && (test === call || unwrap(constInitializer(ctx.scope.resolveIdentifier(test))) === call)) return true;
  }
  return false;
};

/** `if (isNaN(x)) …`, `ALLOWED.includes(x)`, `/^\d+$/.test(x)`, `typeof x === "number"` in the same function, or in one around it that `x` comes from. */
const isCheckedNearby = (value: AstNode, ctx: RequestDataContext): boolean => {
  let fn = enclosingFunction(value);
  if (!fn) return false;
  const text = textOf(value, ctx);
  if (checkedIn(fn, ctx).get(text)?.some((n) => !isWordSearch(n, value, ctx))) return true;
  const root = ctx.scope.resolveIdentifier(memberPath(value).root);
  if (!root) return false;
  while (!declares(fn, root) && (fn = enclosingFunction(fn))) {
    // Another callback may use the same name for something else.
    if (checkedIn(fn, ctx).get(text)?.some((n) => ctx.scope.resolveIdentifier(memberPath(n).root) === root)) return true;
  }
  return false;
};

// ---------------------------------------------------------------------------
// Comparisons that count where they hold
// ---------------------------------------------------------------------------

/** For which parts of the named value a comparison speaks. */
type Covers = (part: Path) => boolean;
/** Text of a value → what is settled about it. */
type Facts = ReadonlyMap<string, Covers>;

const NOTHING: Facts = new Map();
const ALL_OF_IT: Covers = () => true;

const either = (a: Facts, b: Facts): Facts => {
  if (a.size === 0) return b;
  if (b.size === 0) return a;
  const out = new Map(a);
  for (const [text, covers] of b) {
    const known = a.get(text);
    out.set(text, known ? (part) => known(part) || covers(part) : covers);
  }
  return out;
};

const both = (a: Facts, b: Facts): Facts => {
  const out = new Map<string, Covers>();
  for (const [text, covers] of a) {
    const other = b.get(text);
    if (other) out.set(text, (part) => covers(part) && other(part));
  }
  return out;
};

const RELATIONAL = new Set([">", ">=", "<", "<="]);
const WRAPPERS = new Set(["ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "ChainExpression", "AwaitExpression"]);

/** The expression inside parentheses, a type assertion, `?.` or `await`. */
export const unwrap = (raw: AstNode | null | undefined): AstNode | null => {
  let n = raw ?? null;
  while (n && WRAPPERS.has(n.type)) n = (n.expression ?? n.argument) as AstNode;
  return n;
};

const isNothing = (n: AstNode): boolean => (n.type === "Literal" && n.value === null) || (n.type === "Identifier" && n.name === "undefined");
const isNumberLiteral = (n: AstNode): boolean => n.type === "Literal" && typeof n.value === "number";

/** Words of a name: `validateWabaFlows` → validate, waba, flows. */
const wordsOf = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/);
const VALIDATOR_WORDS = new Set(["valid", "validate", "validated", "validator", "check", "checks", "checked", "assert", "verify", "verified"]);

/** Those of them that look at the text itself. `check` and `verify` may ask the database. */
const JUDGES_TEXT = new Set(["valid", "validate", "validated", "validator", "assert"]);

/** A function named for checking what it is given: `isValidId`, `validateFlows`, `assertId`. */
export const isValidator = (call: AstNode | null): call is AstNode =>
  call?.type === "CallExpression" && wordsOf(getMethodName(call) ?? "").some((w) => VALIDATOR_WORDS.has(w));

const serverHeld = new WeakMap<Binding, boolean>();

/**
 * Is this something the server decided: a literal, a constant, today's date, a fixed
 * list? A parameter may hold anything, so it is not.
 */
const isServerValue = (n: AstNode, ctx: RequestDataContext, writesTo: WritesTo, open: Set<Binding> = new Set()): boolean => {
  if (n.type === "Literal") return true;
  if (looksCallerControlled(n, ctx.taintedBindings)) return false;
  const reads = collectDescendants(n, (x) => x.type === "Identifier", undefined, true).filter((x) => {
    const by = x.parent as AstNode | undefined;
    return x === n || !((by?.type === "MemberExpression" && by.property === x && !by.computed) || (by?.type === "Property" && by.key === x && !by.computed && !by.shorthand));
  });
  return reads.every((id) => {
    const binding = ctx.scope.resolveIdentifier(id);
    if (!binding || ["import", "function", "class"].includes(binding.kind)) return true;
    if (binding.kind === "param") return false;
    if (open.has(binding)) return true; // `n = n + 1` adds nothing new
    let known = serverHeld.get(binding);
    if (known === undefined) {
      const isFirst = open.size === 0;
      open.add(binding);
      known = writesTo(binding, ctx).every((w) => isServerValue(sourceOf(w) ?? w, ctx, writesTo, open));
      // Judged on the way to another variable, the answer may lean on that one.
      if (isFirst) serverHeld.set(binding, known);
    }
    return known;
  });
};

/** The expression a destructured or loop variable takes its value from, given the write recorded for it. */
export const sourceOf = (w: AstNode): AstNode | null => {
  if (w.type === "ForOfStatement" || w.type === "ForInStatement") return w.right as AstNode;
  if (w.type !== "Property" && w.type !== "RestElement" && !/Pattern$/.test(w.type)) return w;
  let at: AstNode | null | undefined = w;
  while (at && at.type !== "VariableDeclarator" && at.type !== "AssignmentExpression") at = at.parent as AstNode | null | undefined;
  return ((at?.type === "VariableDeclarator" ? at.init : at?.right) as AstNode | undefined) ?? null;
};

/** `COLUMNS` in `COLUMNS[x]`: fixed when it is written, so a name found in it is one of ours. */
const isFixedMap = (n: AstNode, ctx: RequestDataContext, writesTo: WritesTo): boolean => {
  const binding = n.type === "Identifier" ? ctx.scope.resolveIdentifier(n) : null;
  return isServerValue(n, ctx, writesTo) && (!binding || writesTo(binding, ctx).every((w) => writePath(w).length === 0));
};

/** `^…$` around the whole pattern, or a pattern kept under a name. */
const matchesWhole = (pattern: AstNode | null, ctx: RequestDataContext): boolean => {
  const n = pattern?.type === "Identifier" ? (constInitializer(ctx.scope.resolveIdentifier(pattern)) ?? pattern) : pattern;
  const source = n?.regex?.pattern as string | undefined;
  return source === undefined ? n?.type !== "Literal" : /^\^[\s\S]*\$$/.test(source);
};

/** `COLS.includes(String(s).toLowerCase())` finds `s` in another spelling. */
const spelled = (raw: AstNode | null | undefined): AstNode | null => {
  const n = unwrap(raw);
  if (n?.type !== "CallExpression") return n;
  const callee = unwrapChain(n.callee);
  if (callee?.type === "Identifier" && (callee.name === "String" || callee.name === "Number")) return spelled(n.arguments[0]);
  return callee?.type === "MemberExpression" && ["trim", "toString", "toLowerCase", "toUpperCase"].includes(propertyName(callee) ?? "") ? spelled(callee.object) : n;
};

const answers = new WeakMap<AstNode, [Facts | undefined, Facts | undefined]>();

/** What is known once `raw` came out true (`holds`), or false. */
const factsOf = (raw: AstNode | null | undefined, holds: boolean, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const n = unwrap(raw);
  if (!n) return NOTHING;
  let known = answers.get(n);
  if (!known) answers.set(n, (known = [undefined, undefined]));
  const slot = holds ? 1 : 0;
  if (known[slot] === undefined) {
    known[slot] = NOTHING; // while judging it: a flag that depends on itself settles nothing
    known[slot] = readTest(n, holds, ctx, writesTo);
  }
  return known[slot]!;
};

const readTest = (n: AstNode, holds: boolean, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const next = (x: AstNode | null | undefined, h = holds): Facts => factsOf(x, h, ctx, writesTo);
  const about = (x: AstNode | null | undefined, covers = ALL_OF_IT): Facts =>
    x?.type === "Identifier" || x?.type === "MemberExpression" ? new Map([[textOf(x, ctx), covers]]) : NOTHING;
  switch (n.type) {
    case "UnaryExpression":
      return n.operator === "!" ? next(n.argument, !holds) : NOTHING;
    case "LogicalExpression":
      if (n.operator === "??") return NOTHING;
      return (n.operator === "&&") === holds ? either(next(n.left), next(n.right)) : both(next(n.left), next(n.right));
    case "BinaryExpression": {
      const [a, b] = [unwrap(n.left), unwrap(n.right)];
      if (!a || !b) return NOTHING;
      if (n.operator === "in") return holds && isFixedMap(b, ctx, writesTo) ? about(spelled(a)) : NOTHING;
      const search = [a, b].find((x) => x.type === "CallExpression" && getMethodName(x) === "indexOf");
      if (search) return readIndex(n, a, b, holds, ctx, writesTo);
      if (RELATIONAL.has(n.operator)) {
        // A comparison with a number is false for anything else, so `1 OR 1=1` never gets in.
        const compared = isNumberLiteral(b) ? a : isNumberLiteral(a) ? b : null;
        const settledIt = compared && holds ? about(spelled(compared)) : NOTHING;
        // `errors.length > 0`: what filled `errors` looked at the value.
        return either(settledIt, compared?.type === "MemberExpression" && propertyName(compared) === "length" ? readAnswer(compared, ctx, writesTo) : NOTHING);
      }
      if (!/^[!=]==?$/.test(n.operator)) return NOTHING;
      const same = n.operator.startsWith("=") === holds;
      const [value, other] = isNothing(a) || (a.type === "Literal" && b.type !== "Literal") ? [b, a] : [a, b];
      // `COLUMNS[x] !== undefined` is `COLUMNS[x]` in longer words, `ok === false` is `!ok`.
      if (isNothing(other)) return same ? next(value, false) : next(value, true);
      if (other.type === "Literal" && typeof other.value === "boolean") return either(next(value, other.value === same), readAnswer(value, ctx, writesTo));
      let facts = readAnswer(value, ctx, writesTo);
      if (value.type === "UnaryExpression" && value.operator === "typeof") {
        return same && ["number", "bigint", "boolean"].includes(String(other.value)) ? about(unwrap(value.argument)) : facts;
      }
      if (!same) return facts;
      if (isServerValue(other, ctx, writesTo)) facts = either(facts, either(about(spelled(value)), flagFacts(value, other, ctx, writesTo)));
      if (isServerValue(value, ctx, writesTo)) facts = either(facts, about(spelled(other)));
      return facts;
    }
    case "MemberExpression":
      if (!holds && !n.computed) return either(readReport(n, ctx, writesTo), readAnswer(n, ctx, writesTo));
      return either(holds && n.computed && isFixedMap(unwrap(n.object)!, ctx, writesTo) ? about(spelled(n.property)) : NOTHING, readAnswer(n, ctx, writesTo));
    case "ConditionalExpression":
      // `const isOwner = project ? await owns(project) : false`
      return holds && unwrap(n.alternate)?.type === "Literal" && !unwrap(n.alternate)!.value ? next(n.test) : NOTHING;
    case "Identifier": {
      const init = constInitializer(ctx.scope.resolveIdentifier(n));
      if (init && holds && unwrapChain(init)?.type === "AwaitExpression") return either(either(next(init), foundById(init, ctx)), readAnswer(n, ctx, writesTo));
      return either(init ? next(init) : holds ? flagFacts(n, null, ctx, writesTo) : NOTHING, readAnswer(n, ctx, writesTo));
    }
    case "CallExpression":
      return readCall(n, holds, ctx, writesTo);
    default:
      return NOTHING;
  }
};

/** Is this a collection of MongoDB, by the class or the call it came from? A SQL database would also find row 1 for `"1 OR 1=1"`. */
const isMongoCollection = (raw: AstNode | null | undefined, ctx: RequestDataContext, hops = 2): boolean => {
  const n = unwrap(raw);
  if (n?.type === "NewExpression") return n.callee?.type === "Identifier" && /mongo/i.test(n.callee.name);
  if (n?.type === "CallExpression") return getMethodName(n) === "collection" && (n.arguments as AstNode[]).length > 0;
  const init = n?.type === "Identifier" && hops > 0 ? constInitializer(ctx.scope.resolveIdentifier(n)) : null;
  return !!init && isMongoCollection(init, ctx, hops - 1);
};

/**
 * `const project = await projects.findOne({ project_id })`, where a project was found:
 * the text is equal to an id the server gave out. An object in its place would be a
 * condition to MongoDB, and is `[object Object]` once it is joined into a text.
 */
const foundById = (raw: AstNode, ctx: RequestDataContext): Facts => {
  const call = unwrap(raw);
  if (call?.type !== "CallExpression" || getMethodName(call) !== "findOne") return NOTHING;
  const filter = unwrap((call.arguments as AstNode[])[0]);
  if (filter?.type !== "ObjectExpression" || !isMongoCollection(unwrapChain(call.callee)?.object, ctx)) return NOTHING;
  const facts = new Map<string, Covers>();
  for (const p of filter.properties as AstNode[]) {
    const value = p.type === "Property" && !p.computed && /(?:^|_|[a-z])id$/i.test(String(p.key?.name ?? p.key?.value)) ? unwrap(p.value as AstNode) : null;
    if (value?.type === "Identifier" || value?.type === "MemberExpression") facts.set(textOf(value, ctx), (part) => part.length === 0);
  }
  return facts;
};

/**
 * `const auth = await this.findProject(id); if (auth.error) return …;`: a method of this file
 * that reports what went wrong. Where it reports nothing, every way out of it that says so
 * has passed the tests before it, so what those settled about a parameter holds for `id`.
 */
const readReport = (n: AstNode, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const object = unwrap(n.object);
  const init = object?.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(object)) : null;
  const call = unwrapChain(init)?.type === "AwaitExpression" ? unwrap(init) : null;
  const fn = call?.type === "CallExpression" ? functionInFile(call, ctx) : null;
  if (fn?.body?.type !== "BlockStatement") return NOTHING;
  let held: Facts | null = null;
  for (const way of collectDescendants(fn.body, (x) => x.type === "ReturnStatement", isFunctionLike)) {
    const answer = unwrap(way.argument);
    if (answer?.type !== "ObjectExpression" || (answer.properties as AstNode[]).some((p) => p.type !== "Property" || p.computed)) return NOTHING;
    const reported = unwrap(getPropertyValue(answer, propertyName(n) ?? ""));
    if (reported?.type === "Literal" && reported.value) continue;
    const here = heldAt(way, ctx, writesTo);
    held = held ? both(held, here) : here;
  }
  const facts = new Map<string, Covers>();
  for (const [i, arg] of (call!.arguments as AstNode[]).entries()) {
    if (arg.type === "SpreadElement") break;
    const param = fn.params[i] as AstNode | undefined;
    const binding = param?.type === "Identifier" ? ctx.scope.resolveIdentifier(param) : null;
    const covers = binding && writesTo(binding, ctx).length === 0 ? held?.get(binding.name) : undefined;
    if (covers && (arg.type === "Identifier" || arg.type === "MemberExpression")) facts.set(textOf(arg, ctx), covers);
  }
  return facts;
};

/** `LIST.indexOf(x)` compared with -1 or 0. */
const readIndex = (test: AstNode, a: AstNode, b: AstNode, holds: boolean, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const minusOne = (x: AstNode): boolean => x.type === "UnaryExpression" && x.operator === "-" && x.argument?.value === 1;
  if (a.type !== "CallExpression") return NOTHING;
  const isFound =
    (minusOne(b) && ((/^!==?$/.test(test.operator) || test.operator === ">") ? holds : /^===?$/.test(test.operator) ? !holds : false)) ||
    (b.type === "Literal" && b.value === 0 && (test.operator === ">=" ? holds : test.operator === "<" ? !holds : false));
  return isFound && isAllowlist(a, ctx, writesTo) ? new Map(spelledText(a.arguments[0], ctx)) : NOTHING;
};

const spelledText = (raw: AstNode | null | undefined, ctx: RequestDataContext): [string, Covers][] => {
  const n = spelled(raw);
  return n?.type === "Identifier" || n?.type === "MemberExpression" ? [[textOf(n, ctx), ALL_OF_IT]] : [];
};

/** Is the list searched by this call one the caller has no hand in? */
const isAllowlist = (call: AstNode, ctx: RequestDataContext, writesTo: WritesTo): boolean => {
  const on = unwrap(unwrapChain(call.callee)?.object as AstNode | undefined);
  const value = call.arguments[0] as AstNode | undefined;
  const fn = enclosingFunction(call);
  if (!on || !value || !isServerValue(on, ctx, writesTo)) return false;
  // A list this function puts the value into is a note of what was seen.
  return !fn || isCheckedValue(fn, value, ctx);
};

const isCheckedValue = (fn: AstNode, value: AstNode, ctx: RequestDataContext): boolean => checkedIn(fn, ctx).has(textOf(value, ctx));

const readCall = (n: AstNode, holds: boolean, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const method = getMethodName(n) ?? "";
  const args = n.arguments as AstNode[];
  const callee = unwrapChain(n.callee)!;
  const on = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
  const value = (): Facts => new Map(spelledText(args[0], ctx));
  switch (method) {
    case "Boolean":
      return factsOf(args[0], holds, ctx, writesTo);
    case "isNaN":
      return holds ? NOTHING : value();
    case "isInteger":
    case "isSafeInteger":
    case "isFinite":
    case "isUUID":
    case "isUuid":
    case "isInt":
    case "isNumeric":
    case "isIP":
    case "isIPv4":
    case "isIPv6":
      return holds ? value() : NOTHING;
    case "includes":
    case "has":
      return holds && isAllowlist(n, ctx, writesTo) ? value() : NOTHING;
    case "hasOwnProperty":
      return holds && on && isFixedMap(on, ctx, writesTo) ? value() : NOTHING;
    case "hasOwn":
      return holds && args[1] && isFixedMap(unwrap(args[0])!, ctx, writesTo) ? new Map(spelledText(args[1], ctx)) : NOTHING;
    case "call": {
      // `Object.prototype.hasOwnProperty.call(COLUMNS, key)`
      const own = on?.type === "MemberExpression" && propertyName(on) === "hasOwnProperty";
      return holds && own && args[1] && isFixedMap(unwrap(args[0])!, ctx, writesTo) ? new Map(spelledText(args[1], ctx)) : NOTHING;
    }
    case "get":
      return holds && on && isFixedMap(on, ctx, writesTo) ? value() : NOTHING;
    case "isValid":
      // `moment(day, "YYYY-MM-DD", true).isValid()`: strict, so nothing may follow the date.
      if (args.length === 0) return holds && on?.type === "CallExpression" && on.arguments[2]?.value === true ? new Map(spelledText(on.arguments[0], ctx)) : NOTHING;
      break;
    case "test":
    case "exec":
      return holds && matchesWhole(on, ctx) ? value() : NOTHING;
    case "match":
      return holds && matchesWhole(unwrap(args[0]), ctx) ? new Map(spelledText(on, ctx)) : NOTHING;
    case "every":
    case "some":
      // `ids.every((id) => id > 0)` settles each element; so does a `some` that finds no bad one.
      if (method === "some" && holds) return on && isFixedMap(on, ctx, writesTo) ? equalToElement(args[0], ctx) : NOTHING;
      return on && (method === "every") === holds ? readElements(on, args[0], holds, ctx, writesTo) : NOTHING;
  }
  return isValidator(n) ? vouchedBy(n, ctx, holds) : NOTHING;
};

/** What a function returns, when that is all it does. */
const onlyResult = (fn: AstNode | null | undefined): AstNode | null => {
  if (!isFunctionLike(fn) || !fn!.body) return null;
  if (fn!.body.type !== "BlockStatement") return fn!.body as AstNode;
  const [only, ...more] = fn!.body.body as AstNode[];
  return only?.type === "ReturnStatement" && more.length === 0 ? (only.argument as AstNode | null) : null;
};

/** `COLUMNS.some((c) => c === sort)`: `sort` is one of the list. */
const equalToElement = (callback: AstNode | undefined, ctx: RequestDataContext): Facts => {
  const result = unwrap(onlyResult(callback));
  const element = callback?.params?.[0] as AstNode | undefined;
  if (result?.type !== "BinaryExpression" || !/^===?$/.test(result.operator) || element?.type !== "Identifier") return NOTHING;
  const [a, b] = [unwrap(result.left)!, unwrap(result.right)!];
  const isElement = (n: AstNode): boolean => memberPath(n).root.type === "Identifier" && memberPath(n).root.name === element.name;
  return isElement(a) !== isElement(b) ? new Map(spelledText(isElement(a) ? b : a, ctx)) : NOTHING;
};

const readElements = (list: AstNode, callback: AstNode | undefined, holds: boolean, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  // `ids.every(isUuid)`, and the same function written here.
  if (holds && (callback?.type === "Identifier" || callback?.type === "MemberExpression")) {
    const name = callback.type === "Identifier" ? callback.name : (propertyName(callback) ?? "");
    if (CHECKS.has(name) || wordsOf(name).some((w) => JUDGES_TEXT.has(w))) return new Map([[textOf(list, ctx), ALL_OF_IT]]);
    const fn = callback.type === "Identifier" ? ctx.scope.resolveIdentifier(callback)?.initNode : null;
    return isFunctionLike(fn) ? readElements(list, fn!, holds, ctx, writesTo) : NOTHING;
  }
  const element = callback?.params?.[0] as AstNode | undefined;
  const result = onlyResult(callback);
  if (!result || element?.type !== "Identifier") return NOTHING;
  let facts: Facts = NOTHING;
  for (const [text, covers] of factsOf(result, holds, ctx, writesTo)) {
    if (text !== element.name && !text.startsWith(`${element.name}.`)) continue;
    const names = text.split(".").slice(1);
    const covered: Covers = (part) => part.length > names.length && names.every((name, i) => part[i + 1] === name) && covers(part.slice(names.length + 1));
    facts = either(facts, new Map([[textOf(list, ctx), names.length === 0 ? ALL_OF_IT : covered]]));
  }
  return facts;
};

/** `let ok = false; if (COLUMNS[x]) ok = true;`: where `ok` is what the test wants, one of the writes that made it so has run. */
const flagFacts = (flag: AstNode, wanted: AstNode | null, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const binding = flag.type === "Identifier" ? ctx.scope.resolveIdentifier(flag) : null;
  if (binding?.kind !== "let" && binding?.kind !== "var") return NOTHING;
  let facts: Facts | null = null;
  for (const w of writesTo(binding, ctx)) {
    // eslint-disable-next-line eqeqeq -- the test in the code may be loose, so this must be too
    if (w.type === "Literal" && (wanted ? wanted.type === "Literal" && w.value != wanted.value : !w.value)) continue;
    const here = heldAt(w, ctx, writesTo);
    facts = facts ? both(facts, here) : here;
  }
  return facts ?? NOTHING;
};

/** The variables whose fields a test has read by the time it came out this way, or either way for null. */
const readBy = (raw: AstNode | null | undefined, holds: boolean | null): AstNode[] => {
  const n = unwrap(raw);
  if (!n) return [];
  if (n.type === "UnaryExpression" && n.operator === "!") return readBy(n.argument, holds === null ? null : !holds);
  if (n.type === "LogicalExpression") {
    // Only `a && b` that held, or `a || b` that did not, is sure to have come to `b`.
    const both = holds !== null && (n.operator === "&&" ? holds : n.operator === "||" && !holds);
    return both ? [...readBy(n.left, holds), ...readBy(n.right, holds)] : readBy(n.left, null);
  }
  if (n.type === "BinaryExpression") return [...readBy(n.left, null), ...readBy(n.right, null)];
  if (n.type !== "MemberExpression" || n.optional) return [];
  const on = unwrap(n.object);
  return on?.type === "Identifier" ? [on] : readBy(on, null);
};

/**
 * `let order; if (data.id > 0) { order = find(data.id); } … if (order.rows.length > 0)`:
 * reading `order.rows` throws unless the write ran, and with it the test around the write.
 */
const filledFacts = (id: AstNode, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const binding = ctx.scope.resolveIdentifier(id);
  if (binding?.kind !== "let" && binding?.kind !== "var") return NOTHING;
  const known = filled.get(binding);
  if (known) return known;
  filled.set(binding, NOTHING); // while judging it: `if (x.more) x = next(x);` leads back here
  let facts: Facts | null = null;
  for (const w of writesTo(binding, ctx)) {
    if (w.type === "Literal" && w.value === null) continue;
    if (writePath(w).length > 0) continue; // `order.x = 1` throws just the same
    const here = new Map([...heldAt(w, ctx, writesTo)].filter(([text]) => {
      const root = ctx.scope.getBinding(text.split(".")[0]!, w);
      return root && !writesTo(root, ctx).some((later) => later.start > w.start);
    }));
    facts = facts ? both(facts, here) : here;
  }
  filled.set(binding, facts ?? NOTHING);
  return facts ?? NOTHING;
};
const filled = new WeakMap<Binding, Facts>();

const THROWS_RE = /^(?:assert|validate|ensure)/i;

/** `a > 0 ? … : here` inside `if (a > 0 || b > 0)`: the very same test came out the other way, with nothing written since. */
const hasFailed = (side: AstNode, holds: boolean, by: Guard, path: Guard | null, ctx: RequestDataContext, writesTo: WritesTo): boolean => {
  const name = side.type === "BinaryExpression" ? unwrap(side.left)! : side;
  if ((name.type !== "Identifier" && name.type !== "MemberExpression") || (side !== name && unwrap(side.right)?.type !== "Literal")) return false;
  const root = ctx.scope.resolveIdentifier(memberPath(name).root);
  if (!root) return false;
  for (let g = path; g; g = g.next) {
    const test = unwrap(g.test)!;
    if (g === by || g.crossed || g.only || g.bare || g.holds === holds || textOf(test, ctx) !== textOf(side, ctx)) continue;
    const [from, to] = [Math.min(g.end, by.end), Math.max(g.test.start, by.test.start)];
    if (!writesTo(root, ctx).some((w) => w.start > from && w.start < to && touches(writePath(w), memberPath(name).path))) return true;
  }
  return false;
};

/**
 * `if (id > 0 || from === "3") { if (from === "3") … else here }`: of two reasons to get in,
 * one has been ruled out by another test on the way, so the other one holds.
 */
const isRuledOut = (raw: AstNode, holds: boolean, by: Guard, path: Guard | null, ctx: RequestDataContext, writesTo: WritesTo): boolean => {
  const side = unwrap(raw)!;
  if (hasFailed(side, holds, by, path, ctx, writesTo)) return true;
  if (side.type !== "BinaryExpression" || !/^[!=]==?$/.test(side.operator)) return false;
  const name = unwrap(side.left)!;
  if ((name.type !== "Identifier" && name.type !== "MemberExpression") || unwrap(side.right)?.type !== "Literal") return false;
  const isSame = side.operator.startsWith("=") === holds;
  const root = ctx.scope.resolveIdentifier(memberPath(name).root);
  const isWritten = (from: number, to: number): boolean => !root || writesTo(root, ctx).some((w) => w.start > from && w.start < to && touches(writePath(w), memberPath(name).path));
  for (let g = path; g; g = g.next) {
    const test = unwrap(g.test)!;
    if (g === by || g.crossed || g.only || g.bare || test.type !== "BinaryExpression" || !/^[!=]==?$/.test(test.operator)) continue;
    const other = unwrap(test.right)!;
    if (other.type !== "Literal" || textOf(unwrap(test.left)!, ctx) !== textOf(name, ctx)) continue;
    const found = test.operator.startsWith("=") === g.holds;
    const literal = unwrap(side.right)!.value;
    // eslint-disable-next-line eqeqeq -- `"3"` and `3` are the same to a loose test
    const agrees = other.value == literal;
    // `x === 3` that failed says nothing about `x == "3"`.
    if (agrees && (test.operator.length !== side.operator.length || typeof other.value !== typeof literal)) continue;
    const isOut = isSame ? found !== agrees : found && agrees;
    if (isOut && !isWritten(Math.min(g.end, by.end), Math.max(g.test.start, by.test.start))) return true;
  }
  return false;
};

const remaining = (g: Guard, path: Guard | null, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const test = unwrap(g.test)!;
  if (test.type !== "LogicalExpression" || g.only || g.bare || test.operator !== (g.holds ? "||" : "&&")) return NOTHING;
  if (isRuledOut(test.left, g.holds, g, path, ctx, writesTo)) return factsOf(test.right, g.holds, ctx, writesTo);
  return isRuledOut(test.right, g.holds, g, path, ctx, writesTo) ? factsOf(test.left, g.holds, ctx, writesTo) : NOTHING;
};

/** Variables whose fields were read on the way to `n`: had one of them been empty, that would have thrown. */
export const readOnTheWay = (n: AstNode): AstNode[] => {
  const found: AstNode[] = [];
  for (let g = guardsAt(n); g && !g.crossed; g = g.next) if (!g.only && !g.bare) found.push(...readBy(g.test, g.holds));
  return found;
};

/** `let order; if (id > 0) order = find(id); use(order, id)`: once `order` has something in it, is `value` settled? */
export const isSettledOnceFilled = (holder: AstNode, value: AstNode, names: readonly string[], ctx: RequestDataContext, writesTo: WritesTo): boolean =>
  filledFacts(holder, ctx, writesTo).get([textOf(value, ctx), ...names].join("."))?.([]) === true;

/** What a passed test settles. */
const factsBehind = (g: Guard, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  if (g.bare) {
    const fn = functionInFile(g.test, ctx);
    if (fn ? findDescendant(fn.body, (x) => x.type === "ThrowStatement", isFunctionLike) === null : !THROWS_RE.test(getMethodName(g.test) ?? "")) return NOTHING;
  }
  let facts = factsOf(g.test, g.holds, ctx, writesTo);
  if (!g.only && !g.bare) for (const id of readBy(g.test, g.holds)) facts = either(facts, filledFacts(id, ctx, writesTo));
  if (!g.only || facts.size === 0) return facts;
  const text = textOf(g.only, ctx);
  const covers = facts.get(text);
  return covers ? new Map([[text, covers]]) : NOTHING;
};

/** Everything settled where `n` stands. */
const heldAt = (n: AstNode, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  let facts: Facts = NOTHING;
  const path = guardsAt(n);
  for (let g = path; g && !g.crossed; g = g.next) facts = either(facts, either(factsBehind(g, ctx, writesTo), remaining(g, path, ctx, writesTo)));
  return facts;
};

/** `errors`, `errors.length`, `result.error`: the variable holds the answer of a validator. */
const readAnswer = (n: AstNode, ctx: RequestDataContext, writesTo: WritesTo): Facts => {
  const root = ctx.scope.resolveIdentifier(memberPath(n).root);
  if (!root || !["const", "let", "var"].includes(root.kind)) return NOTHING;
  const writes = writesTo(root, ctx);
  const call = writes.length === 1 ? unwrap(sourceOf(writes[0]!)) : null;
  return isValidator(call) ? vouchedBy(call, ctx, false) : NOTHING;
};

/** The function behind `check(x)` or `this.check(x)`, when it stands in this file. */
export const functionInFile = (call: AstNode, ctx: Pick<RequestDataContext, "scope">): AstNode | null => {
  const callee = unwrapChain(call.callee);
  if (callee?.type === "Identifier") {
    const binding = ctx.scope.resolveIdentifier(callee);
    const fn = binding?.kind === "function" || binding?.kind === "const" ? binding.initNode : null;
    return isFunctionLike(fn) ? fn! : null;
  }
  if (callee?.type !== "MemberExpression" || callee.object?.type !== "ThisExpression") return null;
  const name = propertyName(callee);
  for (let at = call.parent as AstNode | null | undefined; at; at = at.parent as AstNode | null | undefined) {
    if (at.type !== "ClassBody") continue;
    const member = (at.body as AstNode[]).find((m) => !m.computed && m.key?.name === name && isFunctionLike(m.value));
    return (member?.value as AstNode | undefined) ?? null;
  }
  return null;
};

/**
 * What a validator settles about its arguments. One whose body is in this file is read:
 * it has to test the value, or the field of it that is used. One out of sight is
 * believed about a value handed to it alone; about an object it says too little,
 * because which fields it looks at cannot be seen.
 */
const vouchedBy = (call: AstNode, ctx: RequestDataContext, holds: boolean): Facts => {
  const fn = functionInFile(call, ctx);
  // `if (await checkEmail(email)) return;` goes on with any text that is not taken yet.
  if (!fn && !holds && !wordsOf(getMethodName(call) ?? "").some((w) => JUDGES_TEXT.has(w))) return NOTHING;
  let facts: Facts = NOTHING;
  for (const [i, raw] of (call.arguments as AstNode[]).entries()) {
    const arg = unwrap(raw);
    if (arg?.type !== "Identifier" && arg?.type !== "MemberExpression") continue;
    const covers: Covers = (part) => {
      const field = part.filter((name) => name !== null).at(-1);
      if (!fn) return field === undefined;
      const param = fn.params[i]?.type === "AssignmentPattern" ? fn.params[i].left : fn.params[i];
      const tested = [...checkedIn(fn, ctx).keys()];
      if (field !== undefined) return tested.some((text) => text === field || text.endsWith(`.${field}`));
      return param?.type === "Identifier" && tested.some((text) => text === param.name || text.startsWith(`${param.name}.`));
    };
    facts = either(facts, new Map([[textOf(arg, ctx), covers]]));
  }
  return facts;
};

/** A test that has been passed on the way to a node, nearest first. */
interface Guard {
  test: AstNode;
  holds: boolean;
  /** Passed outside the function the node is in: a callback may run much later. */
  crossed: boolean;
  /** Where the test and what depends on it end. A write after this undoes it. */
  end: number;
  /** `if (!COLS[s]) s = "id";` settles `s` and nothing else. */
  only: AstNode | null;
  /** `assertId(id);`: nobody reads the answer, so it has to be one that throws. */
  bare: boolean;
  next: Guard | null;
}

const guards = new WeakMap<AstNode, { first: Guard | null }>();

/** Does this statement never let the one after it run? */
const leaves = (s: AstNode | null | undefined): boolean => {
  if (!s) return false;
  if (["ReturnStatement", "ThrowStatement", "ContinueStatement", "BreakStatement"].includes(s.type)) return true;
  if (s.type === "BlockStatement") return leaves((s.body as AstNode[]).at(-1));
  return s.type === "IfStatement" && leaves(s.consequent) && leaves(s.alternate);
};

/** `if (dir !== "asc" && dir !== "desc") dir = "asc";`: the variable that is put right, or null. */
const putRight = (s: AstNode): AstNode | null => {
  const only = s.consequent.type === "BlockStatement" ? (s.consequent.body.length === 1 ? s.consequent.body[0] : null) : s.consequent;
  const set = !s.alternate && only?.type === "ExpressionStatement" ? unwrapChain(only.expression) : null;
  return set?.type === "AssignmentExpression" && set.operator === "=" && set.right.type === "Literal" ? (set.left as AstNode) : null;
};

/** The validator a statement does nothing but call. */
const bareValidator = (s: AstNode): AstNode | null => {
  const call = s.type === "ExpressionStatement" ? unwrap(s.expression) : null;
  return isValidator(call) ? call : null;
};

const guardsAt = (n: AstNode): Guard | null => {
  // Climb to a node already answered, then come back down filling in the rest.
  const chain: AstNode[] = [];
  let at: AstNode | null | undefined = n;
  while (at && !guards.has(at)) {
    chain.push(at);
    at = at.parent as AstNode | null | undefined;
  }
  let first = at ? guards.get(at)!.first : null;
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i]!;
    const by = node.parent as AstNode | null | undefined;
    if (by) {
      const passed = (test: AstNode, holds: boolean): void => void (first = { test, holds, crossed: false, end: test.end, only: null, bare: false, next: first });
      if (by.type === "IfStatement" || by.type === "ConditionalExpression") {
        if (node !== by.test) passed(by.test, node === by.consequent);
      } else if (by.type === "LogicalExpression" && by.operator !== "??" && node === by.right) {
        passed(by.left, by.operator === "&&");
      } else if (isFunctionLike(by) && node === by.body) {
        for (let g = first, copy: Guard | null = null; g; g = g.next) {
          const outer: Guard = { ...g, crossed: true, next: null };
          if (copy) copy.next = outer;
          else first = outer;
          copy = outer;
        }
      } else if (by.type === "BlockStatement" || by.type === "Program" || by.type === "SwitchCase") {
        const list = (by.type === "SwitchCase" ? by.consequent : by.body) as AstNode[];
        guards.set(node, { first });
        for (const s of list) {
          guards.set(s, { first });
          if (s.type === "IfStatement" && leaves(s.consequent) !== leaves(s.alternate)) passed(s.test, !leaves(s.consequent));
          else {
            const only = s.type === "IfStatement" ? putRight(s) : null;
            const call = bareValidator(s);
            if (only) first = { test: s.test, holds: false, crossed: false, end: s.end, only, bare: false, next: first };
            else if (call) first = { test: call, holds: true, crossed: false, end: s.end, only: null, bare: true, next: first };
          }
        }
        first = guards.get(node)!.first;
        continue;
      }
    }
    guards.set(node, { first });
  }
  return first;
};

/**
 * Has a comparison settled this value where `at` stands? `x > 0` makes it a number,
 * `x === "a"` and `COLUMNS[x]` make it one of ours. A write in between undoes that.
 */
const isSettledAt = (value: AstNode, part: Path, at: AstNode, ctx: RequestDataContext, writesTo: WritesTo): boolean => {
  const way = guardsAt(at);
  let guard = way;
  if (!guard) return false;
  const text = textOf(value, ctx);
  const own = memberPath(value);
  const root = variableOf(own.root, ctx);
  if (at !== value && (own.root.type !== "Identifier" || (ctx.scope.getBinding(own.root.name, at) ?? root) !== root)) return false;
  for (; guard; guard = guard.next) {
    if (!factsBehind(guard, ctx, writesTo).get(text)?.(part) && !remaining(guard, way, ctx, writesTo).get(text)?.(part)) continue;
    if (!root) return !guard.crossed;
    const writes = writesTo(root, ctx).filter((w) => touches(writePath(w), own.path));
    const [from, to] = [guard.end, at.start];
    if (guard.crossed || at !== value ? writes.length <= 1 : !writes.some((w) => w.start >= from && w.start < to)) return true;
  }
  return false;
};

/** Is this value a number, or one of the server's own, by a test passed on the way here? */
export const isSettledHere = (value: AstNode, ctx: RequestDataContext, writesTo: WritesTo): boolean => isSettledAt(value, [], value, ctx, writesTo);

// ---------------------------------------------------------------------------
// The question itself
// ---------------------------------------------------------------------------

/**
 * What an expression can hold. Of several possible values the highest decides:
 *
 *  - PLAIN: fixed text, a proven number, nothing at all. A default says nothing about
 *    the value that replaces it.
 *  - UNKNOWN: anything else, which may be the cleaned form of another write.
 *  - SAME: what the variable being judged held before (`id = id.trim()`).
 *  - RAW: the caller's own text.
 */
type Holds = 0 | 1 | 2 | 3;
const PLAIN = 0;
const UNKNOWN = 1;
const SAME = 2;
const RAW = 3;

interface Search {
  ctx: RequestDataContext;
  writesTo: WritesTo;
  hops: number;
  /** Shared by the whole question, however many calls it passes through. */
  state: {
    steps: number;
    /** Variables being judged further up, each with the part asked about. */
    open: { binding: Binding; path: Path; key: string; frame: unknown }[];
    /** The outermost open variable an answer leaned on, and whether it ran out of hops. */
    leaned: number;
    cut: boolean;
    /** Did a parameter nobody is known to fill decide something? */
    asked: boolean;
    /** The parameter that carried the text in, when a caller in another function sent it. */
    through: Binding | null;
    /** Second pass: where the value is used, with the tests passed on the way there. */
    use: AstNode | null;
    /** Doubled quotes count as no escape, for this reason. */
    weak: WeakEscape | null;
    /** A function that makes a new text of what it is given is not looked into. */
    isHere: boolean;
    /** Answers of the second pass, which hold for this one place only. */
    known: Map<Binding, Map<string, Known>> | null;
  };
}

interface Known {
  holds: Holds;
  through: Binding | null;
  /** How many parameters were known to be raw, when one more could change the answer. */
  given: number | null;
}

type Answers = WeakMap<object, Map<Binding, Map<string, Known>>>;
const answersFor: Record<Reading | "strict", Answers> = { strict: new WeakMap(), here: new WeakMap(), backslash: new WeakMap(), unquoted: new WeakMap() };

/** Answers about variables, kept per file, or per set of parameters known to be raw. */
const knownAnswers = (ctx: RequestDataContext, { weak, isHere }: Search["state"], isSecond: boolean): Map<Binding, Map<string, Known>> | null => {
  if (ctx.args && isSecond) return null;
  const owner = ctx.args ? ctx : (ctx.rawParams ?? ctx.program);
  const answers = answersFor[weak ?? (isHere ? "here" : "strict")];
  let known = answers.get(owner);
  if (!known) answers.set(owner, (known = new Map()));
  return known;
};

const most = (values: Holds[]): Holds => values.reduce<Holds>((a, b) => (b > a ? b : a), PLAIN);

/** Is a test only about whether the value is there, not what it says? */
const asksPresence = (raw: AstNode | null | undefined): boolean => {
  const n = unwrap(raw);
  switch (n?.type) {
    case "Identifier":
    case "Literal":
    case "MemberExpression":
      return !n.computed || n.property?.type === "Literal";
    case "UnaryExpression":
      return asksPresence(n.argument);
    case "LogicalExpression":
      return asksPresence(n.left) && asksPresence(n.right);
    case "BinaryExpression":
      if (RELATIONAL.has(n.operator)) return [n.left, n.right].some((x: AstNode) => unwrap(x)?.type === "MemberExpression" && propertyName(unwrap(x)!) === "length");
      return /^[!=]==?$/.test(n.operator) && asksPresence(n.left) && asksPresence(n.right);
    case "CallExpression":
      return getCalleeName(n) === "Array.isArray";
    default:
      return false;
  }
};

const elementCallback = (binding: Binding): { list: AstNode; path: Path } | null => {
  const path: (string | null)[] = [];
  let at = binding.declNode;
  let by = at.parent as AstNode | undefined;
  for (; by && !isFunctionLike(by); at = by, by = by.parent as AstNode | undefined) {
    if (by.type === "Property") path.unshift(by.computed ? null : String(by.key?.name ?? by.key?.value));
    else if (by.type === "ArrayPattern") path.unshift(String((by.elements as (AstNode | null)[]).indexOf(at)));
    else if (by.type !== "ObjectPattern" && by.type !== "AssignmentPattern") return null;
  }
  const call = by?.parent as AstNode | undefined;
  const callee = unwrapChain(call?.callee);
  if (!by || by.params[0] !== at || call?.type !== "CallExpression" || call.arguments[0] !== by || callee?.type !== "MemberExpression") return null;
  return ELEMENT_CALLBACKS.has(propertyName(callee) ?? "") ? { list: callee.object as AstNode, path: [null, ...path] } : null;
};

/** Names from a destructured value down to one of the variables it fills. */
const patternPath = (binding: Binding, top: AstNode): Path | null => {
  const path: (string | null)[] = [];
  for (let at = binding.declNode; at !== top; at = at.parent as AstNode) {
    const by = at.parent as AstNode | undefined;
    if (!by) return null;
    if (by.type === "Property") path.unshift(by.computed ? null : String(by.key?.name ?? by.key?.value));
    else if (by.type === "ArrayPattern") path.unshift(String((by.elements as (AstNode | null)[]).indexOf(at)));
    else if (by !== top && !/^(?:ObjectPattern|AssignmentPattern|RestElement)$/.test(by.type)) return null;
  }
  return path;
};

const NAMED_BY_ROUTE = new Set(["params", "headers", "cookies"]);

/**
 * An object whose keys the caller chose: the request body or query, `JSON.parse(…)`, or
 * a field of either. Anything cut from a string or filled here may be a list, and the
 * keys of a list are numbers.
 */
const isCallersObject = (raw: AstNode | null, loop: AstNode, ctx: RequestDataContext, writesTo: WritesTo, hops = 4): boolean => {
  const n = unwrap(raw);
  const fn = enclosingFunction(loop);
  if (!n || hops === 0 || (fn && checkedIn(fn, ctx).has(`Array.isArray:${textOf(n, ctx)}`))) return false;
  // `body.obj ? JSON.parse(body.obj) : {}`: an empty one has no keys.
  const choice = n.type === "ConditionalExpression" ? [n.consequent, n.alternate] : n.type === "LogicalExpression" ? [n.left, n.right] : null;
  if (choice) return choice.every((x: AstNode) => (unwrap(x)?.type === "ObjectExpression" && unwrap(x)!.properties.length === 0) || isCallersObject(x, loop, ctx, writesTo, hops));
  if (n.type === "CallExpression") return getCalleeName(n) === "JSON.parse" || isWholeRequest(n, ctx);
  if (n.type === "MemberExpression") return !NAMED_BY_ROUTE.has(propertyName(n) ?? "") && (isWholeRequest(n, ctx) || isCallersObject(n.object, loop, ctx, writesTo, hops));
  if (n.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(n);
  if (!binding) return isRequestObject(n, ctx);
  const writes = binding.kind === "param" ? [] : writesTo(binding, ctx).filter((w) => writePath(w).length === 0);
  return writes.length > 0 ? writes.every((w) => isCallersObject(sourceOf(w), loop, ctx, writesTo, hops - 1)) : isRequestObject(n, ctx);
};

/** `items.length` or `items.map(…)` near `for (const i in items)`: a list, whose keys are its indexes. */
const isUsedAsList = (loop: AstNode, ctx: RequestDataContext): boolean => {
  const around = enclosingFunction(loop) ?? ctx.program;
  const list = textOf(unwrap(loop.right)!, ctx);
  return (
    findDescendant(around, (n) => n.type === "MemberExpression" && /^(?:length|push|map|forEach|join|slice|splice|filter|reduce)$/.test(propertyName(n) ?? "") && textOf(n.object, ctx) === list) !== null
  );
};

/** The value a recorded write puts into the part of the variable at `rest`. */
const judgeWrite = (w: AstNode, binding: Binding, rest: Path, s: Search): Holds => {
  if (w.type === "ForOfStatement") {
    const target = w.left.type === "VariableDeclaration" ? (w.left.declarations[0].id as AstNode) : null;
    const path = target && patternPath(binding, target);
    return path ? judge(w.right, [null, ...path, ...rest].slice(0, MAX_PATH), s) : UNKNOWN;
  }
  if (w.type === "ForInStatement") return !isUsedAsList(w, s.ctx) && isCallersObject(w.right, w, s.ctx, s.writesTo) ? judge(w.right, [null], s) : UNKNOWN;
  const pattern = w.type === "ArrayPattern" ? w : w.type === "Property" || w.type === "RestElement" ? (w.parent as AstNode) : null;
  if (!pattern) return judge(w, rest, s);
  const declarator = pattern.parent as AstNode | undefined;
  const path = declarator?.type === "VariableDeclarator" && declarator.id === pattern ? patternPath(binding, pattern) : null;
  return path ? judge(declarator!.init, [...path, ...rest].slice(0, MAX_PATH), s) : UNKNOWN;
};

/** The request object, or all of its body or query: `save(req.body)`, `create(request.all())`. */
export const isWholeRequest = (raw: AstNode | null | undefined, ctx: RequestDataContext, hops = 2): boolean => {
  const n = unwrap(raw);
  if (n?.type === "ObjectExpression") return (n.properties as AstNode[]).some((p) => p.type === "SpreadElement" && isWholeRequest(p.argument, ctx, hops));
  if (n?.type === "CallExpression") return n.arguments.length === 0 && CALLER_METHODS.has(getMethodName(n) ?? "") && isRequestObject(unwrapChain(n.callee)?.object, ctx);
  if (n?.type === "MemberExpression") return isRequestObject(n, ctx) || (CALLER_PARTS.has(propertyName(n) ?? "") && isRequestObject(n.object, ctx));
  if (n?.type !== "Identifier") return false;
  const init = hops > 0 ? constInitializer(ctx.scope.resolveIdentifier(n)) : null;
  return isRequestObject(n, ctx) || (!!init && isWholeRequest(init, ctx, hops - 1));
};

/** Where an upload parser saved a file: a name of its own making, not the sender's. */
const SAVED_AT = new Set(["filepath", "tempFilePath"]);
const isSavedUpload = (path: Path): boolean => SAVED_AT.has(path.at(-1) ?? "") && path.some((name) => name === "files" || name === "file");

/** The fields a request object keeps the caller's text in, from `ctx.request.body.id`. */
const isCallerPart = (n: AstNode, path: Path, ctx: RequestDataContext): boolean => {
  const part = path.find((name) => name !== "req" && name !== "request");
  return typeof part === "string" && CALLER_PARTS.has(part) && !isSavedUpload(path) && REQUEST_ROOTS.has(n.name) && ctx.taintedBindings.hasRef(n);
};

/** `x = "id"`, `x = {}`, `x = undefined`: a default for a value that was missing. */
const isBlankDefault = (raw: AstNode): boolean => {
  const n = unwrap(raw)!;
  if (n.type === "Literal" || isNothing(n)) return true;
  return (n.type === "ObjectExpression" && n.properties.length === 0) || (n.type === "ArrayExpression" && n.elements.length === 0);
};

/**
 * `dir = dir === "desc" ? "DESC" : "ASC"`: the variable is given one of our own values in
 * place of the caller's. Which of the two a later read finds is not followed, so nothing
 * is claimed about it.
 */
const replacesWithOwn = (w: AstNode): boolean =>
  w.parent?.type === "AssignmentExpression" && w.parent.operator === "=" && w.parent.right === w && !isBlankDefault(w);

/** `where += other`: whatever `other` is, what `where` held is still in it. */
const isAppended = (w: AstNode): boolean => w.parent?.type === "AssignmentExpression" && w.parent.operator === "+=" && w.parent.right === w;

/**
 * `if (hold > 0) id = hold;`: the test is about `hold`, and when it fails `id` still has
 * what it had. `if (id === "x") id = other` is different, because there `id` was looked at.
 */
const isTakenOnlySometimes = (w: AstNode, s: Search): boolean => {
  const statement = unwrap(w)!.type === "Identifier" ? w.parent!.parent : null;
  if (statement?.type !== "ExpressionStatement") return false;
  const branch = statement.parent?.type === "BlockStatement" ? statement.parent : statement;
  const choice = branch.parent;
  return choice?.type === "IfStatement" && choice.consequent === branch && !choice.alternate && !leaves(branch) && !examinesOpen(choice.test, s);
};

/** `list.push(other)`: the other elements are still in the list. */
const isPushed = (w: AstNode): boolean => w.parent?.type === "CallExpression";

/** Is `n` a part of `of`? */
const isWithin = (n: AstNode, of: AstNode): boolean => n.start >= of.start && n.end <= of.end;

/**
 * `if (config.offset) dates.today = await serverTime();`, in an arm the read is not in:
 * without the condition, what was there before is what is read. Null when the write always
 * runs, when a test on the way looks at the variable (`if (id) id = clean(id)`), or when
 * the new value is made from the old one. Otherwise the arms that run in its place.
 */
const armsInstead = (w: AstNode, read: AstNode, binding: Binding, s: Search): AstNode[] | null => {
  const set = w.parent;
  if (set?.type !== "AssignmentExpression" || set.operator !== "=" || set.right !== w || set.parent?.type !== "ExpressionStatement") return null;
  if (enclosingFunction(w) !== enclosingFunction(read)) return null;
  const isOpen = (n: AstNode): boolean => {
    if (n.type !== "Identifier") return false;
    // `data.id` is not the variable `id`.
    const by = n.parent;
    if (by && !by.computed && ((by.type === "MemberExpression" && by.property === n) || (by.type === "Property" && by.key === n && by.value !== n))) return false;
    const named = variableOf(n, s.ctx);
    return !!named && (named === binding || s.state.open.some((o) => o.binding === named));
  };
  const mentions = (n: AstNode): boolean => isOpen(n) || findDescendant(n, isOpen) !== null;
  if (mentions(w)) return null;
  const others: AstNode[] = [];
  let at: AstNode = set.parent;
  let up = at.parent as AstNode | null | undefined;
  for (; up && !isFunctionLike(up) && !isWithin(read, up); at = up, up = up.parent as AstNode | null | undefined) {
    if (up.type === "BlockStatement") continue;
    if (up.type !== "IfStatement" || up.test === at || leaves(at) || mentions(up.test)) return null;
    const other = (up.consequent === at ? up.alternate : up.consequent) as AstNode | null;
    if (leaves(other)) return null; // only this arm goes on
    others.push(...(other ? [other] : []));
  }
  // The read is in the other arm of the same `if`: this write never comes before it.
  if (up?.type === "IfStatement" && up.test !== at) return [];
  return at === set.parent ? null : others;
};

/** What reaches a list or an object by another name, from one place in the file to all that ask. */
interface Indirect {
  /** `for (const r of rows) r.id = …`: a write into each element. */
  writes: { value: AstNode; path: Path }[];
  /** `sanitize(data);` changes it in place. */
  cleaned: boolean;
  /** `Object.assign(data, more);`: what is put into it, and the call that does so. */
  merged: { by: AstNode; objects: AstNode[] }[];
}
const indirectWrites = new WeakMap<AstNode, Map<Binding, Indirect>>();
const CLEANS_RE = /^(?:sanitiz|sanitis|clean|escape|purify|scrub|xss)/i;

const indirectTo = (binding: Binding, ctx: RequestDataContext, writesTo: WritesTo): Indirect | undefined => {
  let found = indirectWrites.get(ctx.program);
  if (!found) {
    indirectWrites.set(ctx.program, (found = new Map()));
    const entry = (list: AstNode | null | undefined): Indirect | null => {
      const target = list?.type === "Identifier" ? ctx.scope.resolveIdentifier(list) : null;
      if (!target) return null;
      let known = found!.get(target);
      if (!known) found!.set(target, (known = { writes: [], cleaned: false, merged: [] }));
      return known;
    };
    const elementOf = (id: AstNode | null | undefined, list: AstNode | null | undefined): void => {
      const element = id?.type === "Identifier" ? ctx.scope.resolveIdentifier(id) : null;
      const writes = element ? writesTo(element, ctx).filter((w) => writePath(w).length > 0) : [];
      if (writes.length > 0) entry(list)?.writes.push(...writes.map((value) => ({ value, path: under(null, writePath(value)) })));
    };
    for (const n of collectDescendants(ctx.program, (x) => x.type === "ForOfStatement" || x.type === "CallExpression")) {
      if (n.type === "ForOfStatement") elementOf(n.left.type === "VariableDeclaration" ? n.left.declarations[0].id : null, unwrap(n.right));
      else if (getMethodName(n) === "forEach" && isFunctionLike(n.arguments[0])) elementOf(n.arguments[0].params[0], unwrap(unwrapChain(n.callee)?.object));
      else if (CLEANS_RE.test(getMethodName(n) ?? getCalleeName(n) ?? "") && [n.parent, n.parent?.parent].some((p, i) => p?.type === "ExpressionStatement" && (i === 0 || n.parent!.type === "AwaitExpression"))) {
        const given = entry(n.arguments[0]);
        if (given) given.cleaned = true;
      } else if (n.parent?.type === "ExpressionStatement") {
        const [target, ...objects] = mergedObjects(n, ctx) ?? [];
        if (target && objects.length > 0) entry(unwrap(target))?.merged.push({ by: n, objects });
      }
    }
  }
  return found.get(binding);
};

const LOOP_RE = /^(?:For\w*|While|DoWhile)Statement$/;

/** Can `w` run before `read` in a later turn of a loop around both, with the variable living on between the turns? */
const comesRound = (w: AstNode, read: AstNode, binding: Binding): boolean => {
  for (let at = read.parent as AstNode | null | undefined; at && !isFunctionLike(at); at = at.parent as AstNode | null | undefined) {
    if (LOOP_RE.test(at.type) && isWithin(w, at)) return binding.kind === "var" || !isWithin(binding.declNode, at.body as AstNode);
  }
  return false;
};

/** `id = …;` or `data.id = …;`, on its own in the list of statements that leads to `read`: it has run by then. */
const alwaysRanBefore = (w: AstNode, read: AstNode): boolean => {
  const set = w.parent;
  if (set?.type !== "AssignmentExpression" || set.operator !== "=" || set.right !== w) return false;
  const statement = set.parent;
  const block = statement?.type === "ExpressionStatement" ? statement.parent : null;
  return !!block && /^(?:BlockStatement|Program)$/.test(block.type) && w.end <= read.start && isWithin(read, block);
};

/**
 * The writes that can be what `read` finds. `const q = json(a); run(q); q = json(b);` runs the
 * first one. A write in another function may come at any time, so it always counts.
 */
const reachingWrites = (binding: Binding, read: AstNode, s: Search): Reaching => {
  let known = reaching.get(read);
  if (!known) reaching.set(read, (known = findReaching(binding, read, s)));
  return known;
};
interface Reaching {
  writes: AstNode[];
  /** What the variable started with has been written over. */
  isReplaced: boolean;
}
const reaching = new WeakMap<AstNode, Reaching>();

const findReaching = (binding: Binding, read: AstNode, s: Search): Reaching => {
  const all = s.writesTo(binding, s.ctx);
  const fn = enclosingFunction(read);
  if (all.length === 0 || enclosingFunction(binding.declNode) !== fn) return { writes: all, isReplaced: false };
  const isHere = (w: AstNode): boolean => enclosingFunction(w) === fn;
  const writes = all.filter((w) => w.start < read.end || !isHere(w) || comesRound(w, read, binding));
  const last = writes.reduce((end, w) => (w.start > end && writePath(w).length === 0 && isHere(w) && alwaysRanBefore(w, read) ? w.start : end), -1);
  return { writes: last === -1 ? writes : writes.filter((w) => w.start >= last || !isHere(w)), isReplaced: last !== -1 };
};

/** `data.images = names;` always runs before the read: what `data` held under that name is gone. */
const writtenOver = (found: Reaching, read: AstNode, path: Path): Reaching => {
  if (path.length === 0 || path[0] === null) return found;
  const { writes } = found;
  const fn = enclosingFunction(read);
  const isOver = (w: AstNode): boolean => {
    if (w.end > read.start || w.parent?.type !== "AssignmentExpression" || w.parent.left.type !== "MemberExpression" || !alwaysRanBefore(w, read)) return false;
    const at = writePath(w);
    return at.length <= path.length && at.every((name, i) => name !== null && name === path[i]) && enclosingFunction(w) === fn;
  };
  // The last one that counts hides all before it, and most variables have none.
  for (let i = writes.length - 1; i >= 0; i--) {
    const last = writes[i]!;
    if (isOver(last)) return { writes: writes.filter((w) => w.start >= last.start || enclosingFunction(w) !== fn), isReplaced: true };
  }
  return found;
};

/** `query = query.replace("{id}", value)`, `where += value`, `list.push(value)`: what was there before is not what decides. */
const addsText = (w: AstNode, binding: Binding, s: Search): boolean => {
  if (isAppended(w) || isPushed(w)) return true;
  const template = replacementsIn(w)?.template;
  return template?.type === "Identifier" && variableOf(template, s.ctx) === binding;
};

const isFixedText = (n: AstNode | undefined): boolean => !n || n.type === "Literal";

const judgeVariable = (n: AstNode, path: Path, s: Search): Holds => {
  const { ctx, state } = s;
  const binding = variableOf(n, ctx);
  if (!binding) return isCallerPart(n, path, ctx) ? RAW : n.name === "undefined" ? PLAIN : UNKNOWN;
  const isPart = isCallerPart(n, path, ctx);
  const isParam = binding.kind === "param";
  if (!isPart && !isParam && !["const", "let", "var"].includes(binding.kind)) return UNKNOWN;

  const { writes, isReplaced } = writtenOver(reachingWrites(binding, n, s), n, path);
  // Two places in one function may find different things in it.
  const key = `${path.join(".")}${isReplaced ? "!" : ""}@${writes.length}:${writes[0]?.start}:${writes.at(-1)?.start}`;
  const frame = ctx.args ?? null;
  const above = state.open.findIndex((o) => o.binding === binding && o.key === key && o.frame === frame);
  if (above !== -1) {
    state.leaned = Math.min(state.leaned, above);
    return SAME;
  }
  const known = ctx.args || !state.known ? knownAnswers(ctx, state, state.known !== null) : state.known;
  const given = ctx.rawParams?.size ?? 0;
  const kept = known?.get(binding)?.get(key);
  if (kept && (kept.given === null || kept.given === given)) {
    state.asked ||= kept.given !== null;
    if (kept.holds === RAW) state.through ??= kept.through;
    return kept.holds;
  }
  if (s.hops === 0) {
    state.cut = true;
    return UNKNOWN;
  }

  const here = state.open.length;
  const { leaned, cut, through, asked } = state;
  state.open.push({ binding, path, key, frame });
  state.leaned = here;
  state.cut = false;
  state.asked = false;
  state.through = null;
  const deeper: Search = { ...s, hops: s.hops - 1 };

  let holds: Holds | null = null;
  let doubt = false;
  /** Values that are not the caller's, each given in an arm that may not run. */
  const replaced: AstNode[][] = [];
  /** Where the caller's value came in, and the plain values given for good. */
  let rawFrom = (isPart || isParam) && !isReplaced ? 0 : Infinity;
  const settled: { w: AstNode; value: Holds }[] = [];
  /** `let to = today();` before `if (body.to) to = body.to;`: the server's own, so no cleaned form of what comes later. */
  const ours: AstNode[] = [];
  if (isPart) holds = RAW;
  else if (isParam && !isReplaced) holds = judgeParameter(binding, path, deeper);
  // Another write may be the sanitised value, so every one has to be raw or a plain default.
  if (holds !== UNKNOWN) {
    /** A question about where the text stands in the value is not answered by text added somewhere. */
    const lastAdded = state.isHere ? -1 : writes.reduce((last, w) => (addsText(w, binding, s) ? w.start : last), -1);
    for (const w of writes) {
      const at = writePath(w);
      // `const request = ctx.request` declares the request object; only a write into it changes its parts.
      if (!touches(at, path) || (isPart && at.length === 0)) continue;
      let value = at.length <= path.length ? judgeWrite(w, binding, path.slice(at.length), deeper) : judge(w, [], deeper);
      if (value === PLAIN && holds !== null && holds !== PLAIN && replacesWithOwn(w) && !isTakenOnlySometimes(w, deeper)) value = UNKNOWN;
      if (value === UNKNOWN && (isAppended(w) || isPushed(w) || w.start < lastAdded)) {
        doubt = true;
        continue;
      }
      if (value === UNKNOWN && w.parent?.type === "VariableDeclarator" && w.parent.init === w && isServerValue(w, ctx, s.writesTo)) {
        ours.push(w);
        continue;
      }
      const instead = value === UNKNOWN ? armsInstead(w, n, binding, deeper) : null;
      if (instead) {
        replaced.push(instead);
        continue;
      }
      settled.push({ w, value });
      if (value === RAW) rawFrom = Math.min(rawFrom, w.start);
      holds = holds === null || value === UNKNOWN || value > holds ? value : holds;
      if (value === UNKNOWN) break;
    }
    if ((doubt || ours.length > 0) && holds !== RAW) holds = UNKNOWN;
    if (replaced.length > 0 && holds !== null && holds !== UNKNOWN) {
      // The other arm replaces it as well, or `id = "0"` came between: nothing of the caller's is left.
      const isLost = settled.some(({ w, value }) => value !== RAW && w.parent?.type === "AssignmentExpression" && (replaced.flat().some((arm) => isWithin(w, arm)) || (w.start > rawFrom && armsInstead(w, n, binding, deeper) === null)));
      const bothArms = replaced.flat().some((arm) => findDescendant(arm, (x) => x.type === "AssignmentExpression" && memberPath(x.left).root.type === "Identifier" && ctx.scope.resolveIdentifier(memberPath(x.left).root) === binding && !settled.some((k) => k.w === x.right && k.value === RAW)) !== null);
      if (holds !== RAW || isLost || bothArms) holds = UNKNOWN;
    }
  }
  const indirect = holds !== null && (holds > UNKNOWN || (holds === PLAIN && path.length > 0)) ? indirectTo(binding, ctx, s.writesTo) : undefined;
  for (const { by, objects } of indirect?.merged ?? []) {
    // Put in before it is read, and not written over in between.
    if (path.length === 0 || by.end > n.start || enclosingFunction(by) !== enclosingFunction(n) || writes.some((w) => w.start > by.end && touches(writePath(w), path))) continue;
    if (judgeMerged(objects, path, deeper) === RAW) holds = RAW;
  }
  if (indirect?.cleaned || indirect?.writes.some((w) => touches(w.path, path) && judge(w.value, path.slice(w.path.length), deeper) < SAME)) holds = UNKNOWN;
  holds ??= UNKNOWN;

  state.open.pop();
  const leansOut = state.leaned < here;
  if (holds === SAME && !leansOut) holds = PLAIN; // it was only ever itself
  if (known && !leansOut && !state.cut) {
    if (!known.has(binding)) known.set(binding, new Map());
    known.get(binding)!.set(key, { holds, through: state.through, given: holds === UNKNOWN && state.asked ? given : null });
  }
  state.leaned = leansOut ? Math.min(leaned, state.leaned) : leaned;
  state.cut ||= cut;
  state.asked ||= asked;
  state.through = through ?? (holds === RAW ? state.through : null);
  return holds;
};

/** What a parameter is given: by the call being followed, by the framework, or by the list its callback walks. */
const judgeParameter = (binding: Binding, path: Path, s: Search): Holds => {
  const passed = s.ctx.args?.get(binding);
  if (passed) return most(passed.map((v) => judge(v.node, path, { ...s, ctx: v.ctx })));
  if (s.ctx.rawParams?.has(binding)) {
    s.state.through ??= binding;
    return RAW;
  }
  if (isRequestParameter(binding.declNode)) return RAW;
  const element = elementCallback(binding);
  if (!element) s.state.asked = true;
  return element ? judge(element.list, [...element.path, ...path].slice(0, MAX_PATH), s) : UNKNOWN;
};

/** Every value a callback can return, or null when it may return nothing. */
const resultsOf = (fn: AstNode): AstNode[] | null => {
  if (fn.async || fn.generator || !fn.body) return null;
  if (fn.body.type !== "BlockStatement") return [fn.body as AstNode];
  const results = collectDescendants(fn.body, (x) => x.type === "ReturnStatement", isFunctionLike).map((r) => r.argument as AstNode | null);
  return results.length > 0 && results.every(Boolean) ? (results as AstNode[]) : null;
};

/** `list.filter(Boolean)`, `list.filter((x) => x != "0")`: drops elements, turns no kind of text away. */
const letsAnyTextPass = (callback: AstNode | undefined, ctx: RequestDataContext, writesTo: WritesTo): boolean => {
  if (callback?.type === "Identifier") return callback.name === "Boolean" && !ctx.scope.resolveIdentifier(callback);
  const result = onlyResult(callback);
  return !!result && asksPresence(result) && factsOf(result, true, ctx, writesTo).size === 0;
};

/** Longer functions do more than hand a text on, and reading them costs time for nothing. */
const MAX_BODY = 1500;
const handsOn = new WeakMap<AstNode, AstNode[] | null>();

/** The values a short function returns, or null when it may refuse or check what it is given. */
const returnsOf = (fn: AstNode): AstNode[] | null => {
  let found = handsOn.get(fn);
  if (found === undefined) {
    found = null;
    if (fn.body && !fn.generator && fn.end - fn.start <= MAX_BODY) {
      const refuses = findDescendant(fn.body, (n) => n.type === "ThrowStatement" || isValidator(n)) !== null;
      const isBlock = fn.body.type === "BlockStatement";
      const values = isBlock ? collectDescendants(fn.body, (n) => n.type === "ReturnStatement", isFunctionLike).map((r) => r.argument as AstNode | null) : [fn.body as AstNode];
      if (!refuses && values.length > 0) found = values.filter((v) => v !== null);
    }
    handsOn.set(fn, found);
  }
  return found;
};

/**
 * What a function that can be read makes of its arguments: `const unhex = (h) =>
 * Buffer.from(h, "hex").toString()`. One that cleans on any of its ways out is believed.
 */
const judgeBehind = (call: AstNode, path: Path, s: Search): Holds => {
  const args = call.arguments as AstNode[];
  if (s.state.isHere || args.length === 0 || args.some((a) => a.type === "SpreadElement")) return UNKNOWN;
  const own = functionInFile(call, s.ctx);
  const found = own ? { fn: own, ctx: s.ctx } : (s.ctx.resolveCall?.(call, s.ctx) ?? null);
  const results = found && returnsOf(found.fn);
  if (!results) return UNKNOWN;
  if (s.hops === 0) {
    s.state.cut = true;
    return UNKNOWN;
  }
  const inside: Search = { ...s, hops: s.hops - 1, ctx: { ...found!.ctx, args: passedValues(found!.fn, found!.ctx, call, s.ctx) } };
  let holds: Holds = PLAIN;
  for (const result of results) {
    const value = judge(result, path, inside);
    if (value === UNKNOWN) return UNKNOWN;
    holds = value > holds ? value : holds;
  }
  return holds;
};

/**
 * `JSON.stringify({ note: body.note })`: one field of the caller's is enough, and a single
 * quote in it is still one in the result.
 */
const judgeWritten = (raw: AstNode, s: Search): Holds => {
  const n = unwrap(raw)!;
  const any = (values: Holds[]): Holds => (values.includes(RAW) ? RAW : UNKNOWN);
  if (s.hops <= 0 || s.state.steps-- <= 0) {
    s.state.cut = true;
    return UNKNOWN;
  }
  if (n.type === "ObjectExpression") return any((n.properties as AstNode[]).map((p) => judgeWritten(p.type === "Property" ? p.value : p.argument, s)));
  if (n.type === "ArrayExpression") return any((n.elements as (AstNode | null)[]).map((e) => (e ? judgeWritten(e.type === "SpreadElement" ? e.argument : e, s) : PLAIN)));
  if (n.type === "ConditionalExpression") return any([judgeWritten(n.consequent, s), judgeWritten(n.alternate, s)]);
  const whole = judge(n, [], s);
  const binding = n.type === "Identifier" && whole !== RAW ? variableOf(n, s.ctx) : null;
  if (!binding) return whole;
  const deeper: Search = { ...s, hops: s.hops - 1 };
  const passed = s.ctx.args?.get(binding);
  if (passed) return any(passed.map((v) => judgeWritten(v.node, { ...deeper, ctx: v.ctx })));
  // Field by field, so that one written again later is judged by what it holds then.
  const { writes } = reachingWrites(binding, n, s);
  return any(
    writes.flatMap((w) => {
      const [name, ...rest] = writePath(w);
      // `log[key] = order;`: nothing says that another write takes it out again.
      if (name === null) return judgeWritten(w, deeper);
      if (name !== undefined) return judge(n, [name, ...rest], s);
      if (w.type !== "ObjectExpression") return UNKNOWN;
      return (w.properties as AstNode[]).map((p) => {
        const field = p.type === "Property" && !p.computed ? String(p.key?.name ?? p.key?.value) : null;
        if (field === null) return UNKNOWN;
        const isKept = unwrap(p.value)?.type === "ObjectExpression" && !writes.some((other) => other !== w && touches(writePath(other), [field]));
        return isKept ? judgeWritten(p.value, deeper) : judge(n, [field], s);
      });
    }),
  );
};

/** `String.fromCharCode(parseInt(hex.substr(i, 2), 16))`: any character the caller wants. */
const judgeCharacter = (raw: AstNode, s: Search): Holds => {
  const n = unwrap(raw)!;
  const held = n.type === "Identifier" ? constInitializer(s.ctx.scope.resolveIdentifier(n)) : null;
  if (held) return judgeCharacter(held, s);
  return n.type === "CallExpression" && /^(?:Number|parseInt|Number\.parseInt)$/.test(getCalleeName(n) ?? "") && n.arguments[0] ? judge(n.arguments[0], [], s) : UNKNOWN;
};

/** What `template.replace("{name}", value)` puts in the place of `{name}`, or what its callback gives for it. */
const judgeFilledIn = (value: AstNode, s: Search): Holds => {
  if (!isFunctionLike(value)) return judge(value, [], s);
  return most((resultsOf(value) ?? []).map((r) => judge(r, [], s)));
};

/**
 * `template.replace("{id}", id).replace("{day}", day)`: the template and the values put into
 * it. Null where nothing but fixed text is put in, which is how a value is cleaned.
 */
export const replacementsIn = (raw: AstNode): { template: AstNode; values: AstNode[] } | null => {
  const values: AstNode[] = [];
  let at = unwrap(raw);
  for (let on = at && calledOn(at); at && on && isReplace(at); at = unwrap(on), on = at && calledOn(at)) {
    const value = at.arguments[1] as AstNode | undefined;
    if (!isFixedText(value)) values.unshift(...(isFunctionLike(value) ? (resultsOf(value!) ?? []) : [value!]));
  }
  return at && values.length > 0 ? { template: at, values } : null;
};

const MERGES_RE = /^(?:assign|assignIn|extend|extendOwn|_extend|merge|defaults|defaultsDeep|)$/;
const MERGE_MODULES_RE = /^(?:util|lodash(?:-es)?(?:[./](?:assign|assignin|extend|merge|defaults))?|underscore|extend|node\.extend|just-extend|extend-shallow|deep-extend|deepmerge|object-assign|xtend)$/i;

/**
 * The objects that `Object.assign({}, a, b)`, `_.merge(a, b)` or `extend(a, b)` put together,
 * a later one winning over the ones before it. Null for any other call.
 */
const mergedObjects = (call: AstNode, ctx: RequestDataContext): AstNode[] | null => {
  const callee = getCalleeName(call) ?? "";
  const method = callee.split(".").at(-1)!;
  if (callee !== "Object.assign") {
    if (!MERGES_RE.test(method) && callee.includes(".")) return null;
    const from = importedName(unwrapChain(call.callee), ctx.scope);
    const isGlobal = /^(?:_|\$|jQuery)\.(?:assign|extend|merge|defaults)$/.test(callee) && variableOf(unwrapChain(call.callee)!.object, ctx) === null;
    if (!isGlobal && !(from && MERGE_MODULES_RE.test(from.module) && MERGES_RE.test(from.name))) return null;
    if (from?.module === "util" && from.name !== "_extend") return null;
  }
  const args = call.arguments as AstNode[];
  if (args.length === 0 || args.some((a) => a.type === "SpreadElement")) return null;
  // `extend(true, {}, a)`: merge the objects inside as well.
  const objects = args[0]!.type === "Literal" ? args.slice(1) : args;
  return /^defaults/.test(method) ? [...objects].reverse() : objects;
};

/** Could reading `name` from this object find something? Only an object written out shows that it could not. */
const mayHold = (raw: AstNode, name: string, s: Search, hops = 4): boolean => {
  const n = unwrap(raw)!;
  if (hops === 0) return true;
  const next = (x: AstNode): boolean => mayHold(x, name, s, hops - 1);
  switch (n.type) {
    case "ObjectExpression":
      return (n.properties as AstNode[]).some((p) => (p.type === "SpreadElement" ? next(p.argument) : p.computed || String(p.key?.name ?? p.key?.value) === name));
    case "ConditionalExpression":
      return next(n.consequent) || next(n.alternate);
    case "LogicalExpression":
      return n.operator === "&&" ? next(n.right) : next(n.left) || next(n.right);
    case "Identifier": {
      const binding = variableOf(n, s.ctx);
      const { writes } = binding && binding.kind !== "param" ? reachingWrites(binding, n, s) : { writes: [] };
      // `result = extend(data, result)`: what it held before this write.
      const own = writes.filter((w) => !isWithin(n, w));
      return own.length === 0 || own.some((w) => (writePath(w).length === 0 ? next(w) : touches(writePath(w), [name])));
    }
    default:
      return n.type !== "Literal";
  }
};

/** A field of several objects put into one: the last that has it gives it. All of it is the caller's only when every part is. */
const judgeMerged = (objects: AstNode[], path: Path, s: Search): Holds => {
  const name = path[0];
  if (name === null) return most(objects.map((o) => judge(o, path, s)));
  if (name === undefined) {
    const parts = objects.filter((o) => unwrap(o)?.type !== "ObjectExpression" || unwrap(o)!.properties.length > 0).map((o) => judge(o, path, s));
    return parts.length > 0 && parts.every((h) => h >= SAME) ? most(parts) : UNKNOWN;
  }
  let holds: Holds = PLAIN;
  for (const o of [...objects].reverse()) {
    if (!mayHold(o, name, s)) continue;
    const found = judge(o, path, s);
    if (found !== SAME) return found;
    holds = SAME;
  }
  return holds;
};

const judgeCall = (n: AstNode, path: Path, s: Search): Holds => {
  const args = n.arguments as AstNode[];
  const name = getCalleeName(n) ?? "";
  if (DECODERS.has(name)) return args[0] ? judge(args[0], [], s) : UNKNOWN;
  if (name === "JSON.stringify") return args[0] ? judgeWritten(args[0], s) : UNKNOWN;
  if (name === "String.fromCharCode") return most(args.map((a) => judgeCharacter(a, s)));
  const merged = mergedObjects(n, s.ctx);
  if (merged) return judgeMerged(merged, path, s);
  const method = getMethodName(n);
  const on = calledOn(n);
  if (!method || !on) return judgeBehind(n, path, s);
  if (name === "Object.values" && args[0]) return judge(args[0], [null, ...path.slice(1)], s);
  // `for (const [key, value] of Object.entries(data))`
  if (name === "Object.entries" && args[0]) return path[1] === "1" ? judge(args[0], [null, ...path.slice(2)], s) : UNKNOWN;
  if (CALLER_METHODS.has(method) && isRequestObject(on, s.ctx)) return RAW;
  if (SAME_TEXT_METHODS.has(method)) return judge(on, [], s);
  if (method === "filter") return letsAnyTextPass(args[0], s.ctx, s.writesTo) ? judge(on, path, s) : UNKNOWN;
  if (isReplace(n) && !isFixedText(args[1]) && !s.state.isHere && judgeFilledIn(args[1]!, s) === RAW) return RAW;
  if (isReplace(n)) return leavesTextOpen(n) || (s.state.weak && doublesQuotes(n) && args[1]!.value === "''" && !escapesBackslashes(n)) ? judge(on, [], s) : UNKNOWN;
  if (PARSES.has(method) && args[0]) return judgeParsed(n, on, path, s);
  // `ids.map((id) => `'${id}'`)`: what the callback makes of an element.
  const results = method === "map" && isFunctionLike(args[0]) ? resultsOf(args[0]!) : null;
  return results ? most(results.map((r) => judge(r, path.slice(1), s))) : judgeBehind(n, path, s);
};

// ---------------------------------------------------------------------------
// What a zod schema lets through
// ---------------------------------------------------------------------------

const PARSES = new Set(["parse", "parseAsync", "safeParse", "safeParseAsync"]);
/** Say nothing about what the text may be. */
const SCHEMA_PASSES = new Set(["optional", "nullable", "nullish", "default", "trim", "toLowerCase", "toUpperCase", "min", "nonempty", "describe", "strict", "passthrough", "strip", "partial", "readonly"]);

/** `schema.parse(req.body).name`: the caller's own text, when the schema asks for no more than a string. */
const judgeParsed = (call: AstNode, schema: AstNode, path: Path, s: Search): Holds => {
  const isSafe = getMethodName(call)!.startsWith("safe");
  if (isSafe && path[0] !== "data") return UNKNOWN;
  const asked = isSafe ? path.slice(1) : path;
  return isOpenSchema({ node: schema, ctx: s.ctx }, asked, s) ? judge(call.arguments[0], asked, s) : UNKNOWN;
};

const isOpenSchema = ({ node, ctx }: PassedValue, path: Path, s: Search, hops = MAX_HOPS): boolean => {
  const n = unwrap(node);
  if (!n || hops === 0) return false;
  const next = (x: AstNode, rest = path): boolean => isOpenSchema({ node: x, ctx }, rest, s, hops - 1);
  if (n.type === "Identifier") {
    const binding = ctx.scope.resolveIdentifier(n);
    const passed = binding && ctx.args?.get(binding);
    if (passed) return passed.length === 1 && isOpenSchema(passed[0]!, path, s, hops - 1);
    const held = constInitializer(binding);
    if (held) return next(held);
    const imported = binding?.kind === "import" ? ctx.resolveImport?.(n) : null;
    return !!imported && isOpenSchema(imported, path, s, hops - 1);
  }
  const on = n.type === "CallExpression" ? calledOn(n) : null;
  if (!on) return false;
  const method = getMethodName(n) ?? "";
  const first = (n.arguments as AstNode[])[0];
  if (on.type === "Identifier" && on.name === "z") {
    if (method === "string" || method === "any" || method === "unknown") return method !== "string" || path.length === 0;
    if (method === "union") return first?.type === "ArrayExpression" && (first.elements as AstNode[]).some((e) => next(e));
    if (method === "array") return !!first && path[0] === null && next(first, path.slice(1));
    const field = method === "object" && first?.type === "ObjectExpression" && typeof path[0] === "string" ? getPropertyValue(first, path[0]) : null;
    return !!field && next(field, path.slice(1));
  }
  if (method === "transform") return path.length === 0 && next(on) && leavesOpen(first, ctx, s);
  return SCHEMA_PASSES.has(method) && next(on);
};

/** Does this callback give back the text it got? */
const leavesOpen = (fn: AstNode | undefined, ctx: RequestDataContext, s: Search): boolean => {
  const results = isFunctionLike(fn) && fn!.params.length === 1 ? returnsOf(fn!) : null;
  const given = fn?.params?.[0]?.type === "Identifier" ? ctx.scope.resolveIdentifier(fn.params[0]) : null;
  if (!results || !given) return false;
  const inside: Search = { ...s, ctx: { ...ctx, args: undefined, rawParams: new Set([given]) }, state: newState(s.state.weak ?? (s.state.isHere ? "here" : null), null) };
  const values = results.map((r) => judge(r, [], inside));
  return values.includes(RAW) && !values.includes(UNKNOWN);
};

/** A property of an object written out, or of every object spread into it. */
const judgeObject = (n: AstNode, path: Path, s: Search): Holds => {
  const properties = n.properties as AstNode[];
  if (path.length === 0) {
    if (properties.length === 0) return PLAIN;
    return properties.every((p) => p.type === "SpreadElement") ? judgeMerged(properties.map((p) => p.argument as AstNode), path, s) : UNKNOWN;
  }
  const [name, ...rest] = path;
  if (name === null) return most(properties.map((p) => (p.type === "Property" ? judge(p.value, rest, s) : judge(p.argument, path, s))));
  for (const p of [...properties].reverse()) {
    if (p.type === "SpreadElement") {
      if (mayHold(p.argument, name!, s)) return judge(p.argument, path, s);
    } else if (p.computed && typeof p.key?.value !== "string") {
      return UNKNOWN;
    } else if (String(p.key?.name ?? p.key?.value) === name) {
      return judge(p.value, rest, s);
    }
  }
  return PLAIN;
};

const judge = (raw: AstNode | null | undefined, path: Path, s: Search): Holds => {
  const n = unwrapChain(raw);
  if (!n) return UNKNOWN;
  if (s.state.steps-- <= 0) {
    s.state.cut = true;
    return UNKNOWN;
  }
  switch (n.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return judge(n.expression, path, s);
    case "AwaitExpression":
      return judge(n.argument, path, s);
    case "Literal":
      return PLAIN;
    case "LogicalExpression":
      // `a && b` gives `a` only when there is nothing in it.
      return n.operator === "&&" ? judge(n.right, path, s) : most([judge(n.left, path, s), judge(n.right, path, s)]);
    case "ConditionalExpression": {
      const holds = most([judge(n.consequent, path, s), judge(n.alternate, path, s)]);
      // `s = isKnown(s) ? s : "id"`: looked at, so no longer what it was.
      return holds === SAME && examinesOpen(n.test, s) ? UNKNOWN : holds;
    }
    case "TemplateLiteral":
      if (isQuotedHere(n, s)) return UNKNOWN;
      return most((n.expressions as AstNode[]).map((e) => judge(e, [], s)));
    case "BinaryExpression":
      return n.operator === "+" && !isQuotedHere(n, s) ? most([judge(n.left, [], s), judge(n.right, [], s)]) : UNKNOWN;
    case "AssignmentExpression":
      // `from = start = body.from`
      return n.operator === "=" ? judge(n.right, path, s) : UNKNOWN;
    case "ObjectExpression":
      return judgeObject(n, path, s);
    case "ArrayExpression":
      return most((n.elements as (AstNode | null)[]).map((e) => (e?.type === "SpreadElement" ? judge(e.argument, path, s) : e ? judge(e, path.slice(1), s) : PLAIN)));
    case "CallExpression":
      return judgeCall(n, path, s);
    case "MemberExpression": {
      const name = propertyName(n);
      return name === "length" ? UNKNOWN : checked(n, path, judge(n.object, under(name, path), s), s);
    }
    case "Identifier":
      return checked(n, path, judgeVariable(n, path, s), s);
    default:
      return UNKNOWN;
  }
};

/** `"'" + text + "'"` with the quotes in it doubled: a helper that quotes as well as it should. */
const isQuotedHere = (n: AstNode, s: Search): boolean =>
  s.state.weak === "unquoted" && (n.type === "TemplateLiteral" ? (n.quasis as AstNode[]).some((q) => String(q.value?.raw).includes("'")) : [n.left, n.right].some((x: AstNode) => String(unwrap(x)?.value ?? "").includes("'")));

/** The answer for a variable or a field, once the tests around it have had their say. */
const checked = (n: AstNode, path: Path, holds: Holds, s: Search): Holds => {
  const { ctx, writesTo, state } = s;
  // Nothing hangs on a test here: it is not raw either way, and no other write waits for it.
  if (holds === UNKNOWN && state.open.length === 0) return holds;
  if (isSettledAt(n, path, n, ctx, writesTo) || (state.use && isSettledAt(n, path, state.use, ctx, writesTo))) return holds === SAME ? UNKNOWN : PLAIN;
  return holds > UNKNOWN && isCheckedNearby(n, ctx) ? UNKNOWN : holds;
};

/** Does this test look at what a variable being judged says? */
const examinesOpen = (test: AstNode, s: Search): boolean => {
  const { ctx, state } = s;
  const isName = (n: AstNode): boolean => n.type === "Identifier" || n.type === "MemberExpression";
  const isOpen = (n: AstNode): boolean => {
    const { root, path } = isName(n) ? memberPath(n) : { root: n, path: [] };
    const binding = variableOf(root, ctx);
    return !!binding && state.open.some((o) => o.binding === binding && touches(path, o.path));
  };
  const looksAt = (n: AstNode): boolean => !asksPresence(n) && (isOpen(n) || findDescendant(n, isOpen, isName) !== null);
  // `const ok = isKnown(s)` one line up says the same.
  const init = constInitializer(ctx.scope.resolveIdentifier(unwrap(test)!));
  return looksAt(test) || (!!init && looksAt(init));
};

const newState = (reading: Reading | null, use: AstNode | null): Search["state"] => ({
  steps: MAX_STEPS, open: [], leaned: Infinity, cut: false, asked: false, through: null, use, weak: reading === "here" ? null : reading, isHere: reading === "here", known: use && new Map(),
});

/**
 * The caller's own text, with the parameter that brought it here when a function
 * further up passed it in. Null when that is not proven. `use` is the place the text
 * is put to work: a test passed on the way there counts too, so a date built from
 * `day` and run inside `if (day === today)` is the server's own.
 */
export const requestText = (raw: AstNode | null | undefined, ctx: RequestDataContext, writesTo: WritesTo, use: AstNode | null = null, reading: Reading | null = null): { through: Binding | null } | null => {
  const ask = (at: AstNode | null): Search["state"] | null => {
    const state = newState(reading, at);
    return judge(raw, [], { ctx, writesTo, hops: MAX_HOPS, state }) === RAW ? state : null;
  };
  const found = ask(null);
  const at = found && (use ?? unwrapChain(raw)!);
  // Most values have no test around them, so the second look is rarely needed.
  return at && guardsAt(at) ? ask(at) && found : found;
};

/**
 * For a URL or a path it matters where in the text the caller's part stands, and
 * `graphUrl(path)` does not show that the host is fixed inside. So functions stay closed.
 */
export const isRawRequestData = (raw: AstNode | null | undefined, ctx: RequestDataContext, writesTo: WritesTo): boolean => requestText(raw, ctx, writesTo, null, "here") !== null;
