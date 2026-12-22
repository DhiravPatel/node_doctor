/**
 * Shared AST helpers. These are the primitives diagnostics reach for constantly:
 * callee resolution, enclosing-function lookup, discard detection, template and
 * concatenation checks, and the caller-controlled predicate.
 *
 * Everything here is pure and tolerant of partial/odd input (a parse gap must
 * never make a helper throw).
 */

import type { AstNode, TaintLookup } from "./types.ts";
import { findDescendant } from "./walk.ts";

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/** Roots whose descendants are treated as caller-controlled. */
export const REQUEST_ROOTS = new Set(["req", "request", "ctx", "context", "event"]);

/** Is this node any kind of function? (A MethodDefinition wraps one in `.value`.) */
export const isFunctionLike = (node: AstNode | null | undefined): boolean =>
  !!node && FUNCTION_TYPES.has(node.type);

/** Unwrap an optional-chaining `ChainExpression` to its inner expression. */
export const unwrapChain = (node: AstNode | null | undefined): AstNode | null => {
  if (!node) return null;
  return node.type === "ChainExpression" ? node.expression : node;
};

/**
 * The dotted static path of a member/identifier expression rooted at an
 * Identifier or `this` (e.g. `res.json` → "res.json", `this.db.query` →
 * "this.db.query"). Returns null if any link is dynamic/computed-non-literal or
 * the root is not a plain identifier/this.
 */
export const staticMemberPath = (node: AstNode | null | undefined): string | null => {
  const n = unwrapChain(node);
  if (!n) return null;
  if (n.type === "Identifier") return n.name;
  if (n.type === "ThisExpression") return "this";
  if (n.type === "MemberExpression") {
    const base = staticMemberPath(n.object);
    if (base === null) return null;
    if (n.computed) {
      const key = n.property;
      if (key && key.type === "Literal" && typeof key.value === "string") {
        return `${base}.${key.value}`;
      }
      return null;
    }
    if (n.property && n.property.type === "Identifier") {
      return `${base}.${n.property.name}`;
    }
    return null;
  }
  return null;
};

/**
 * The fully-dotted callee of a call/new expression (e.g. `db.$queryRawUnsafe`),
 * or null if not fully static. Accepts a Call/New node or a bare callee node.
 */
export const getCalleeName = (node: AstNode | null | undefined): string | null => {
  if (!node) return null;
  const callee =
    node.type === "CallExpression" || node.type === "NewExpression" ? node.callee : node;
  return staticMemberPath(callee);
};

/**
 * The last segment of a call's callee — the "method name". Accepts a Call/New
 * node, a MemberExpression, or an Identifier. Resolves through optional chaining
 * and string-literal computed access.
 */
export const getMethodName = (node: AstNode | null | undefined): string | null => {
  if (!node) return null;
  let target = node;
  if (target.type === "CallExpression" || target.type === "NewExpression") {
    target = target.callee;
  }
  target = unwrapChain(target)!;
  if (!target) return null;
  if (target.type === "MemberExpression") {
    if (!target.computed && target.property?.type === "Identifier") return target.property.name;
    if (target.computed && target.property?.type === "Literal" && typeof target.property.value === "string") {
      return target.property.value;
    }
    return null;
  }
  if (target.type === "Identifier") return target.name;
  return null;
};

/** The immediate receiver object of a member call, as a dotted path (or null). */
export const getReceiverName = (node: AstNode | null | undefined): string | null => {
  if (!node) return null;
  let target = node;
  if (target.type === "CallExpression" || target.type === "NewExpression") {
    target = target.callee;
  }
  target = unwrapChain(target)!;
  if (target?.type === "MemberExpression") return staticMemberPath(target.object);
  return null;
};

/** Walk up parent links to the nearest ancestor matching `predicate`. */
export const findAncestor = (
  node: AstNode | null | undefined,
  predicate: (n: AstNode) => boolean,
): AstNode | null => {
  let cur = node?.parent ?? null;
  while (cur) {
    if (predicate(cur)) return cur;
    cur = cur.parent ?? null;
  }
  return null;
};

/** The nearest enclosing function (of any kind), or null at module scope. */
export const findEnclosingFunction = (node: AstNode | null | undefined): AstNode | null =>
  findAncestor(node, isFunctionLike);

/** Is a call/expression's result thrown away (an expression statement)? */
export const isResultDiscarded = (node: AstNode): boolean => {
  let cur: AstNode | null = node;
  let parent: AstNode | null | undefined = node.parent;
  while (parent) {
    switch (parent.type) {
      case "ExpressionStatement":
        return true;
      case "AwaitExpression":
      case "ChainExpression":
        cur = parent;
        parent = parent.parent;
        continue;
      case "SequenceExpression": {
        // Only the final expression's value is used; earlier ones are discarded.
        const exprs = parent.expressions as AstNode[];
        if (exprs[exprs.length - 1] === cur) {
          cur = parent;
          parent = parent.parent;
          continue;
        }
        return true;
      }
      default:
        return false;
    }
  }
  return false;
};

/** Does `fn`'s own body contain an `await` (not counting nested functions)? */
export const containsOwnAwait = (fn: AstNode): boolean => {
  const body = fn.body ?? fn;
  const isAwait = (n: AstNode): boolean =>
    n.type === "AwaitExpression" || (n.type === "ForOfStatement" && !!n.await);
  // Test the body node itself too — an arrow's expression body may *be* the await.
  return isAwait(body) || findDescendant(body, isAwait, isFunctionLike) !== null;
};

/** Does `fn`'s own body contain a `try` (not counting nested functions)? */
export const containsTryStatement = (fn: AstNode): boolean => {
  const body = fn.body ?? fn;
  return body.type === "TryStatement" || findDescendant(body, (n) => n.type === "TryStatement", isFunctionLike) !== null;
};

/** Does a TemplateLiteral interpolate any expressions? */
export const hasInterpolation = (node: AstNode | null | undefined): boolean =>
  !!node && node.type === "TemplateLiteral" && Array.isArray(node.expressions) && node.expressions.length > 0;

/** A `+` binary/concatenation where at least one operand is not a literal. */
export const isStringConcatWithVariable = (node: AstNode | null | undefined): boolean => {
  if (!node || node.type !== "BinaryExpression" || node.operator !== "+") return false;
  const nonLiteral = (side: AstNode): boolean => {
    if (side.type === "BinaryExpression" && side.operator === "+") {
      return isStringConcatWithVariable(side) || nonLiteral(side.left) || nonLiteral(side.right);
    }
    return side.type !== "Literal";
  };
  return nonLiteral(node.left) || nonLiteral(node.right);
};

/** The static string value of a node, or null if not statically a string. */
export const getStaticStringValue = (node: AstNode | null | undefined): string | null => {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw ?? null;
  }
  return null;
};

/** Is `node` a boolean/`true` literal? */
export const isLiteralTrue = (node: AstNode | null | undefined): boolean =>
  !!node && node.type === "Literal" && node.value === true;

/** Find a property in an ObjectExpression by key name (Identifier or string). */
export const getObjectProperty = (
  obj: AstNode | null | undefined,
  name: string,
): AstNode | null => {
  if (!obj || obj.type !== "ObjectExpression") return null;
  for (const prop of obj.properties as AstNode[]) {
    if (prop.type !== "Property") continue;
    const key = prop.key;
    if (!prop.computed && key?.type === "Identifier" && key.name === name) return prop;
    if (key?.type === "Literal" && key.value === name) return prop;
  }
  return null;
};

/** The value node of an ObjectExpression property, or null. */
export const getPropertyValue = (
  obj: AstNode | null | undefined,
  name: string,
): AstNode | null => {
  const prop = getObjectProperty(obj, name);
  return prop ? (prop.value as AstNode) : null;
};

/**
 * Does the subtree at `node` reference caller-controlled data — a tainted
 * binding or a request root (`req`, `ctx`, …)? Used to *sharpen* messages; it
 * must never gate an injection finding.
 */
export const looksCallerControlled = (
  node: AstNode | null | undefined,
  tainted: TaintLookup,
): boolean => {
  if (!node) return false;
  // `tainted.hasRef` resolves each identifier to the BINDING it names at that
  // use site, so it answers three questions this function used to get wrong:
  //
  //   • is it a variable read at all?  `row.user_id` and `{ token: … }` are a
  //     property name and a key, not references — reading them as references is
  //     how one tainted binding contaminated a whole file (a minified bundle
  //     produced 167 findings from a single rule this way);
  //   • is it a request root?  a `const context = lines.join("\n")` in a diff
  //     utility is not, and `computeTaint` applies that exclusion per binding;
  //   • is it THIS binding?  a `state` local in one handler no longer inherits
  //     taint from a `state` destructured from `request.query` in another.
  const isTaintedIdent = (n: AstNode): boolean => tainted.hasRef(n);
  if (isTaintedIdent(node)) return true;
  return findDescendant(node, isTaintedIdent, isFunctionLike) !== null;
};

/**
 * Does anything inside `root` DECLARE `name`, shadowing an outer binding of it?
 *
 * This was written when `ScopeResolver` did not model nested BLOCKS. It does now,
 * so `resolveIdentifier` tells a shadow from the parameter; the callers keep this
 * check as a cheap way to bail on code that reuses the name. Before that, a `{ const c = …; }` inside a function — the only legal
 * way to shadow that function's parameter, since a top-level `const c` beside a
 * parameter `c` is a SyntaxError — is hoisted to the function scope, so the inner
 * reference resolves to the PARAMETER's binding. Any rule that concludes "this
 * identifier is the parameter" from binding identity alone will therefore be
 * wrong there, in the false-positive direction.
 *
 * Deliberately over-broad — it looks through nested functions too — because its
 * only job is to make a caller bail when the name might not mean what it thinks.
 */
export const declaresName = (root: AstNode, name: string): boolean =>
  findDescendant(root, (n) => {
    if (n.type === "VariableDeclarator") {
      const id = n.id as AstNode | undefined;
      return id?.type === "Identifier" && String(id.name) === name;
    }
    if (n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") {
      const id = n.id as AstNode | undefined;
      return id?.type === "Identifier" && String(id.name) === name;
    }
    return false;
  }) !== null;

/** The name of a binding target (Identifier) if simple, else null. */
export const bindingName = (node: AstNode | null | undefined): string | null =>
  node && node.type === "Identifier" ? node.name : null;

/**
 * The base identifier/`this` name at the root of a member/call chain
 * (`res.status(400).json` → "res", `this.db.q()` → "this"), or null.
 */
export const rootObjectName = (node: AstNode | null | undefined): string | null => {
  let cur: AstNode | null | undefined = node;
  while (cur) {
    switch (cur.type) {
      case "Identifier":
        return cur.name;
      case "ThisExpression":
        return "this";
      case "MemberExpression":
        cur = cur.object;
        break;
      case "CallExpression":
      case "NewExpression":
        cur = cur.callee;
        break;
      case "ChainExpression":
        cur = cur.expression;
        break;
      default:
        return null;
    }
  }
  return null;
};

/** Nearest enclosing statement that owns `node` (for "is there code after" checks). */
export const enclosingStatement = (node: AstNode): AstNode | null =>
  findAncestor(node, (n) => typeof n.type === "string" && n.type.endsWith("Statement"));

/**
 * Does `node` sit in a part of `loop` that RE-RUNS each iteration?
 *
 * A loop's head is not the loop. `for await (const chunk of await llm.create(…))`
 * evaluates that call exactly ONCE to obtain the iterable, and
 * `for (let rows = await find(…); …)` evaluates its `init` exactly once. Both
 * read, to a climb that only asks "is there a loop above me?", as though they
 * ran per iteration — which is how two default-on rules came to report an
 * `error` on the canonical streaming and cursor idioms.
 *
 * `test` and `update` on a `for` statement DO re-run, and stay in scope.
 */
export const runsPerIteration = (node: AstNode, loop: AstNode): boolean => {
  // Find which direct child of the loop this node descends from.
  let current: AstNode | null | undefined = node;
  let child: AstNode | null = null;
  for (let depth = 0; current && depth < 256; depth++) {
    if (current.parent === loop) {
      child = current;
      break;
    }
    current = current.parent;
  }
  if (child === null) return true; // not actually inside it; leave the caller's logic alone

  if (loop.type === "ForOfStatement" || loop.type === "ForInStatement") {
    // `right` is the iterable expression, evaluated once. `left` is the binding.
    return child !== (loop.right as AstNode) && child !== (loop.left as AstNode);
  }
  if (loop.type === "ForStatement") {
    // `init` runs once; `test` and `update` re-run and remain in scope.
    return child !== (loop.init as AstNode | null);
  }
  // `while` / `do…while`: the test re-runs, so everything inside does.
  return true;
};

/**
 * Names that mean "this value is security material", segment-aware so `tokenize`
 * and `saltedButter` do not match while `reset_token` and `apiKey` do. `pin` counts
 * only as the last word: `pin_code` is a postal code in much of the world.
 *
 * Shared by every rule that has to decide whether a predictable value is being
 * used as a secret — `Math.random()`, a time-based or name-based UUID, a clock
 * read. They all ask the same question, and asking it the same way keeps a value
 * that one rule considers a token from being invisible to the next.
 */
const SECURITY_NAME_RE =
  /(^|[._-])(token|secret|otp|nonce|salt|session|csrf|api[_-]?key|password|passwd|pwd|passcode)([._-]|$)|(^|[._-])pin$|(^|[._-])(verification|verify|reset|auth|login|recovery)[_-]?code$|(session|auth|user|account)[_-]?id$/i;

/** Is this identifier name security-shaped? camelCase is split so segments are visible. */
export const isSecurityShaped = (name: string | null | undefined): boolean =>
  !!name && SECURITY_NAME_RE.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));

/** A readable name for a function node — declaration, or assigned arrow/expression. */
export const enclosingFunctionName = (fn: AstNode | null | undefined): string | null => {
  if (!fn) return null;
  const id = fn.id as AstNode | undefined;
  if (id?.type === "Identifier") return String(id.name);
  const parent = fn.parent as AstNode | undefined;
  if (!parent) return null;
  if (parent.type === "VariableDeclarator") {
    const target = parent.id as AstNode | undefined;
    return target?.type === "Identifier" ? String(target.name) : null;
  }
  if (parent.type === "AssignmentExpression") {
    const path = staticMemberPath(parent.left as AstNode);
    return path ? (path.split(".").pop() ?? null) : null;
  }
  if ((parent.type === "Property" || parent.type === "MethodDefinition") && !parent.computed) {
    const key = parent.key as AstNode | undefined;
    if (key?.type === "Identifier") return String(key.name);
    if (key?.type === "Literal" && typeof key.value === "string") return String(key.value);
  }
  return null;
};

const COMPARISONS = new Set(["<", ">", "<=", ">=", "==", "===", "!=", "!==", "in", "instanceof"]);

/**
 * The binding name an expression is assigned or returned into, walking up through
 * the wrappers a value picks up on the way — `.toString(36)`, `.slice(2)`, a
 * template literal, arithmetic. Null when it is not assigned to a readable name.
 * With `valueOnly`, a comparison ends the walk: the name then holds a yes or no,
 * not the value. A rule about how something is checked wants the default.
 */
export const assignedName = (node: AstNode, valueOnly = false): string | null => {
  let current: AstNode = node;
  let parent = node.parent as AstNode | undefined;
  while (parent) {
    switch (parent.type) {
      case "VariableDeclarator": {
        const id = parent.id as AstNode | undefined;
        return parent.init === current && id?.type === "Identifier" ? String(id.name) : null;
      }
      case "AssignmentExpression": {
        if (parent.right !== current) return null;
        const path = staticMemberPath(parent.left as AstNode);
        return path ? (path.split(".").pop() ?? null) : null;
      }
      case "Property": {
        if (parent.value === current && !parent.computed) {
          const key = parent.key as AstNode | undefined;
          if (key?.type === "Identifier") return String(key.name);
          if (key?.type === "Literal" && typeof key.value === "string") return String(key.value);
        }
        return null;
      }
      case "BinaryExpression":
        // `const isTokenValid = Date.now() < expiry`: a yes or no, not the value.
        if (valueOnly && COMPARISONS.has(String(parent.operator))) return null;
        current = parent;
        parent = parent.parent as AstNode | undefined;
        continue;
      case "CallExpression":
      case "MemberExpression":
      case "TemplateLiteral":
      case "ChainExpression":
      case "LogicalExpression":
        current = parent;
        parent = parent.parent as AstNode | undefined;
        continue;
      case "ConditionalExpression":
        // `Math.random() < 0.5 ? a : b` chooses the value; it is not the value.
        if (parent.test === current) return null;
        current = parent;
        parent = parent.parent as AstNode | undefined;
        continue;
      default:
        return null;
    }
  }
  return null;
};

/**
 * The security-shaped name this expression feeds, or null. Prefers the assignment
 * target, then falls back to the enclosing function's name — `generateToken()`
 * returning the value directly is the same claim as `const token = …`.
 */
export const securityValueName = (node: AstNode): { name: string; via: "binding" | "function" } | null => {
  const target = assignedName(node, true);
  if (isSecurityShaped(target)) return { name: target!, via: "binding" };
  const fnName = enclosingFunctionName(findEnclosingFunction(node));
  if (isSecurityShaped(fnName)) return { name: fnName!, via: "function" };
  return null;
};

/**
 * Substrings that mark a value as a URL or a host — the thing an allowlist
 * guards. Deliberately narrow (no `path`/`role`/`route`, which pervade
 * non-security detection) so every rule built on it stays `error`-worthy.
 *
 * Shared by `no-unanchored-security-regex` and `no-substring-host-check`: the
 * two rules catch different spellings of the same bypass, and a value one of them
 * considers a URL must not be invisible to the other.
 */
export const URL_OPERAND_HINTS = [
  "url", "uri", "redirect", "origin", "host", "referer", "referrer", "href",
  "location", "domain", "endpoint", "callback", "returnto", "returnurl", "destination",
];

/** A TLD a real host allowlist would name. Tolerates a regex-escaped dot. */
const HOST_TLD_RE =
  /[a-z0-9_-]\\?\.(com|net|org|io|dev|app|gov|edu|co|us|uk|de|fr|jp|cn|ru|info|biz|me|tv|cc|ly|ai|xyz|internal|local|intranet|corp|example|test|invalid)\b/i;

/** A dotted IPv4, escaped or not — any literal IP in a URL gate is an allowlist entry. */
const IPV4_RE = /\d{1,3}\\?\.\d{1,3}\\?\.\d{1,3}\\?\.\d{1,3}/;

/**
 * Does this text name a CONCRETE host — the thing an allowlist enumerates? A real
 * TLD, a dotted IPv4, or `localhost`. A bare `://` scheme is deliberately NOT
 * enough: `https?://` is an "is this absolute?" detector with no trusted host to
 * smuggle past.
 */
export const namesConcreteHost = (text: string): boolean =>
  HOST_TLD_RE.test(text) || IPV4_RE.test(text) || /localhost/i.test(text);

/** The lower-cased name of an operand — an identifier, or a member's property. */
export const operandName = (node: AstNode | null | undefined): string => {
  const n = unwrapChain(node);
  if (!n) return "";
  if (n.type === "Identifier") return String(n.name).toLowerCase();
  if (n.type === "MemberExpression" && !n.computed) {
    const property = n.property as AstNode | undefined;
    if (property?.type === "Identifier") return String(property.name).toLowerCase();
  }
  return "";
};

/** Is this operand named like a URL or a host? */
export const isUrlOperand = (name: string): boolean =>
  name.length > 0 && URL_OPERAND_HINTS.some((hint) => name.includes(hint));

/**
 * Property names that carry a live credential. Shared by
 * `no-sensitive-data-in-logs` and `no-sensitive-data-in-jwt-payload`.
 *
 * Deliberately the CREDENTIAL ITSELF and nothing adjacent to it. `passwordHash`
 * is not here, and its absence is a pinned decision rather than an oversight: a
 * bcrypt hash in a log line is a near-miss, sitting with `tokenCount` and
 * `passwordless` in the same test. A rule that needs a stricter list — the JWT
 * one does, because a hash in a client-readable token is offline-crackable —
 * layers its own names on top rather than widening this set and changing what
 * the log rule reports.
 */
const SENSITIVE_PROPERTY_NAMES = new Set([
  "password", "passwd", "secret", "apikey", "apitoken", "accesstoken",
  "refreshtoken", "authtoken", "idtoken", "bearertoken", "sessiontoken",
  "sessionsecret", "privatekey", "authorization", "creditcard", "ssn", "cvv",
]);

/** Normalise a property name for comparison: fold case, `_` and `-`. */
export const normalizePropertyName = (name: string): string => name.toLowerCase().replace(/[_-]/g, "");

/** Is this property name a live credential? */
export const isSensitiveName = (name: string | null | undefined): boolean =>
  !!name && SENSITIVE_PROPERTY_NAMES.has(normalizePropertyName(name));

/**
 * Names that mean "this value is a password". Distinct from `isSecurityShaped`,
 * which asks whether a value is security MATERIAL: a session id is security
 * material and is not a password, and the difference decides whether a slow KDF
 * and a per-user salt are required.
 */
const PASSWORD_NAME_RE = /(password|passwd|passphrase|pwd|credential)/i;

/**
 * Is a password-shaped name in scope at this node — the enclosing function's own
 * name, or any identifier inside it?
 *
 * The password-hashing rules all need this and each had its own copy. It is a
 * CONTEXT test rather than a claim about one value, because `pbkdf2` and `scrypt`
 * are also ordinary key-derivation primitives: deriving a subkey from a 256-bit
 * master key needs neither a high work factor nor a per-user salt, and reporting
 * it would be reporting correct code.
 */
export const inPasswordContext = (node: AstNode, fallbackScope: AstNode): boolean => {
  const scope = findEnclosingFunction(node) ?? fallbackScope;
  const id = scope.id as AstNode | undefined;
  if (id?.type === "Identifier" && PASSWORD_NAME_RE.test(String(id.name))) return true;
  const name = enclosingFunctionName(scope);
  if (name !== null && PASSWORD_NAME_RE.test(name)) return true;
  return findDescendant(scope, (n) => n.type === "Identifier" && PASSWORD_NAME_RE.test(String(n.name))) !== null;
};

/**
 * Is this file an AdonisJS Ace command that runs once and exits? Its `this.logger`
 * prints to the terminal, and its memory goes back when it ends. A command with
 * `staysAlive: true` is a worker, so it does not count.
 */
export const isShortLivedAceCommand = (program: AstNode, sourceText: string): boolean =>
  ((program.body as AstNode[]) ?? []).some(
    (stmt) => stmt.type === "ImportDeclaration" && stmt.source?.value === "@adonisjs/core/ace",
  ) && !/\bstaysAlive\s*[:=]\s*true\b/.test(sourceText);
