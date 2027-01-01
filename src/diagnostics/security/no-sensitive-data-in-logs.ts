import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import type { ModuleFacts } from "../../core/graph.ts";
import type { Binding, ScopeResolver } from "../../core/scope.ts";
import { constInitializer } from "../../core/scope.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";
import { calleeSource } from "../../core/import-source.ts";
import { isAxios } from "../../core/axios-calls.ts";
import { findAncestor, getCalleeName, getMethodName, getReceiverName, isFunctionLike, staticMemberPath, unwrapChain, isSensitiveName, isShortLivedAceCommand } from "../../core/ast.ts";

/**
 * A credential written to a log sink by value. Logs leave the process: they are
 * shipped to a third-party aggregator, read by on-call engineers and
 * contractors, and retained for years. A password on a log line is a credential
 * leak with a very long tail, and it is invisible in code review because the
 * call looks like every other log line.
 *
 * Only VALUE references are flagged — never string content. A message that
 * *mentions* a secret ("password reset requested") is not a leak, and matching
 * on literal text is the single biggest false-positive source in this rule.
 * Booleans, presence checks, lengths, and redacting calls are all silent.
 *
 * ❌ console.log("user login", password);
 * ❌ logger.info({ userId, token }, "issued");
 * ❌ console.error(`auth=${req.headers.authorization}`);
 * ❌ console.log(adminId, otp);                          // before the code is checked
 * ❌ const token = await getToken(id); console.log("token", token);
 * ❌ logger.error("failed", JSON.stringify({ password }));
 * ❌ const payload = { shopId, access_token: env.get("POS_TOKEN") }; console.log(payload);
 * ❌ LogService.outbound({ url, requestBody: payload });  // which stores what it is given
 * ❌ const res = await axios.get(url, { headers: { Authorization: key } }); console.log(res);  // with its config
 * ✅ console.log("password reset requested", userId);   // literal text, not a value
 * ✅ console.log("has token:", !!token);                 // presence, not the secret
 * ✅ logger.info({ password: redact(password) });        // redacted
 * ✅ console.log(token.length, typeof token);            // shape, not the secret
 *
 * An object is read through its name, and a secret is recognised by the key it is kept
 * under as well as by the name of the value. A key written again later wins
 * (`{ ...payload, apiKey: undefined }`), and an object that is changed afterwards is not
 * judged. A project's own log function (`logJson`, `LogService.outbound`) counts once its
 * body shows that it hands its parameter to the console, a logger or a log model (`refute`).
 */

/** Receivers whose log methods are log sinks. `this.logger` matches on `logger`. */
const LOG_RECEIVERS = new Set(["console", "logger", "log", "winston", "pino", "bunyan"]);

const LOG_METHODS = new Set(["log", "info", "warn", "error", "debug", "trace", "fatal"]);

/**
 * Sensitive names, matched EXACTLY after normalization (lowercase, `_`/`-`
 * stripped) — never as a substring. Substring matching would flag `tokenizer`,
 * `tokenCount`, `nextPageToken`, and `passwordless`, and one such false
 * positive costs more than every true positive this rule finds.
 */
/**
 * Only names that are unambiguously credential material.
 *
 * Deliberately EXCLUDED, each because it produced a verified false positive on
 * real code: bare `token` (a CSS/JS lexer token — `for (const token of
 * tokenize(css)) logger.debug({ token })`; it counts only when it was awaited from a
 * call such as `getToken()`), `sessionId` (used as a map key and
 * logged for request correlation, which is its intended use), and
 * `credential`/`credentials` (WebAuthn `PublicKeyCredential`, a fetch
 * `credentials` mode, an OAuth provider descriptor). The qualified forms below
 * carry the auth signal that those bare words do not.
 */
/** Fold `_`/`-` and case, so `LOG_RECEIVERS` matches `Console`/`my_logger` alike. */
const normalize = (name: string): string => name.toLowerCase().replace(/[_-]/g, "");

/** Strip TS-only wrappers and optional chaining so `token as string` still resolves. */
const unwrap = (node: AstNode | null | undefined): AstNode | null => {
  let cur = unwrapChain(node);
  while (
    cur &&
    (cur.type === "TSAsExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSTypeAssertion")
  ) {
    cur = unwrapChain(cur.expression as AstNode);
  }
  return cur;
};

/** The property name of a member access, when it is statically known. */
const propertyName = (node: AstNode): string | null => {
  const key = node.property as AstNode | undefined;
  if (!key) return null;
  if (!node.computed && key.type === "Identifier") return key.name;
  if (node.computed && key.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
};

/**
 * One-time codes, for this rule only. The code is a password that works for a few
 * minutes, and a log line is written before it is checked. The shared list is also
 * read by the JWT rule, where the word does not come up.
 */
const isLoggedSecretName = (name: string | null, withCodes: boolean): boolean => isSensitiveName(name) || (withCodes && name !== null && normalize(name) === "otp");

/** Secrets by the name of their key or variable, on top of the shared list. */
const EXTRA_SECRET_KEYS = new Set(["appsecret", "clientsecret", "temppassword", "newpassword"]);

const STRINGIFIERS = new Set(["JSON.stringify", "safeStringify"]);

/** `JSON.stringify(x)` writes `x` out in full. With a second argument something may be left out. */
const stringified = (call: AstNode): AstNode | null => {
  const args = call.arguments as AstNode[];
  const plain = args.length === 1 || (args[1]?.type === "Literal" && args[1].value === null);
  return plain && STRINGIFIERS.has(staticMemberPath(call.callee) ?? "") ? args[0]! : null;
};

/**
 * The name of the secret VALUE this expression writes out, or null.
 *
 * Deliberately narrow: only bare identifiers, static member accesses, `+`
 * concatenation, template interpolation, object-literal property values, and the
 * same inside `JSON.stringify`, are inspected. Anything else — another call
 * (redact, mask, hash, Boolean), `!!token`, a comparison, a ternary, an index by a
 * variable — is treated as unknown and stays silent.
 */
/** `access_token: env.get("POS_TOKEN")`, `password: generated`: kept under a secret's name, and not masked. */
const isSecretUnderKey = (key: string | null, raw: AstNode, withCodes: boolean): boolean => {
  const value = unwrap(raw);
  if (!value || (!isLoggedSecretName(key, withCodes) && !EXTRA_SECRET_KEYS.has(normalize(key ?? "")))) return false;
  if (value.type === "CallExpression") return /^(?:\w+\.)*env(?:\.get)?$/i.test(staticMemberPath(value.callee) ?? "");
  const name = value.type === "Identifier" ? String(value.name) : value.type === "MemberExpression" ? propertyName(value) : null;
  return name !== null && name !== "undefined" && !/mask|redact|hidden|hash|encrypt|^(?:has|is|needs|show)[A-Z_]/i.test(name);
};

/** The fields of an object literal as they end up: spreads opened, and the last one of a name wins. */
const fieldsOf = (object: AstNode, scope: ScopeResolver, hops: number): Map<string, AstNode> => {
  const fields = new Map<string, AstNode>();
  for (const p of object.properties as AstNode[]) {
    if (p.type === "SpreadElement") {
      const from = literalHeld(p.argument as AstNode, scope, hops);
      if (from) for (const [name, value] of fieldsOf(from, scope, hops - 1)) fields.set(name, value);
    } else if (!p.computed) {
      const name = String(p.key?.name ?? p.key?.value);
      fields.delete(name);
      fields.set(name, p.value as AstNode);
    }
  }
  return fields;
};

/** The object literal this is, or the one a `const` holds as long as nothing in the file changes it. */
const literalHeld = (raw: AstNode | null | undefined, scope: ScopeResolver, hops: number): AstNode | null => {
  const n = unwrap(raw);
  if (n?.type === "ObjectExpression") return n;
  if (n?.type !== "Identifier" || hops <= 0) return null;
  const binding = scope.resolveIdentifier(n);
  const held = unwrap(constInitializer(binding));
  if (held?.type !== "ObjectExpression") return null;
  const block = findAncestor(binding!.declNode, (a) => a.type === "BlockStatement" || a.type === "Program");
  const isChange = (x: AstNode): boolean => {
    const target = x.type === "AssignmentExpression" ? x.left : x.type === "UnaryExpression" && x.operator === "delete" ? x.argument : null;
    return target?.type === "MemberExpression" && target.object?.type === "Identifier" && target.object.name === n.name && scope.resolveIdentifier(target.object) === binding;
  };
  return block && findDescendant(block, isChange) ? null : held;
};

const loggedSecret = (node: AstNode | null | undefined, withCodes: boolean, scope: ScopeResolver, depth = 0): string | null => {
  const n = unwrap(node);
  if (!n || depth > 6) return null;
  const first = (nodes: AstNode[]): string | null => {
    for (const each of nodes) {
      const found = loggedSecret(each, withCodes, scope, depth + 1);
      if (found) return found;
    }
    return null;
  };

  switch (n.type) {
    case "Identifier": {
      if (isLoggedSecretName(n.name, withCodes) || EXTRA_SECRET_KEYS.has(normalize(n.name))) return n.name;
      const held = literalHeld(n, scope, 2);
      return held && loggedSecret(held, withCodes, scope, depth + 1);
    }
    // Only the LAST segment counts: `user.password` leaks, `token.length` does not.
    case "MemberExpression": {
      const name = propertyName(n);
      return isLoggedSecretName(name, withCodes) ? name : null;
    }
    // `console.log("token=" + token)` — a concatenation dumps the value.
    case "BinaryExpression":
      return n.operator === "+" ? first([n.left, n.right]) : null;
    // Quasis are text, never evidence — only the interpolated values are.
    case "TemplateLiteral":
      return first(n.expressions as AstNode[]);
    // The pino/winston shape: `logger.info({ userId, token }, "issued")`.
    case "ObjectExpression":
      for (const [key, value] of fieldsOf(n, scope, 3)) {
        const found = isSecretUnderKey(key, value, withCodes) ? key : loggedSecret(value, withCodes, scope, depth + 1);
        if (found) return found;
      }
      return null;
    case "CallExpression": {
      const whole = stringified(n);
      return whole && loggedSecret(whole, withCodes, scope, depth + 1);
    }
    default:
      return null;
  }
};

/** `getToken()`, `this.ensureToken()`, `fetchAccessToken()`. Not `verifyToken()`, which gives back the claims. */
const FETCHES_TOKEN_RE = /^(?:get|ensure|fetch|load|refresh|renew|obtain|acquire|generate|create|issue|request)\w*Token$/i;
/** Tokens that open nothing by themselves. */
const HARMLESS_TOKEN_RE = /(?:csrf|xsrf|page|cancel|push|device|fcm|sync)Token$/i;
/** next-auth's `getToken` returns the decoded session, not the token. */
const DECODES_TOKEN_RE = /^(?:next-auth|@auth\/)/;

/**
 * `const token = await getToken(…); console.log("token", token)`. The bare word also
 * names a piece of a parsed file, so the call it came from has to say it is a credential.
 */
const isFetchedToken = (node: AstNode, ctx: DiagnosticContext): boolean => {
  const n = unwrap(node);
  if (n?.type !== "Identifier" || normalize(n.name) !== "token") return false;
  const binding = ctx.scope.resolveIdentifier(n);
  const decl = binding?.declNode.parent;
  if (decl?.type !== "VariableDeclarator" || decl.id !== binding!.declNode) return false;
  const init = unwrap(decl.init as AstNode | null);
  const call = init?.type === "AwaitExpression" ? unwrap(init.argument as AstNode) : null;
  if (call?.type !== "CallExpression") return false;
  const name = getMethodName(call) ?? "";
  return FETCHES_TOKEN_RE.test(name) && !HARMLESS_TOKEN_RE.test(name) && !DECODES_TOKEN_RE.test(calleeSource(call, ctx) ?? "");
};

/** The words a check for a developer's own machine is written with. */
const DEV_MODE_RE = /NODE_ENV|\b(?:is_?)?(?:dev|local|debug|test|sandbox)(?:_?(?:mode|env|elopment))?\b/i;

/** Is this line reached only in development: `if (isDevMode()) { … }`, or after `if (!isDev) return;`? */
const isDevelopmentOnly = (node: AstNode, sourceText: string): boolean => {
  const speaksOfDev = (test: AstNode): boolean => DEV_MODE_RE.test(sourceText.slice(test.start, test.end));
  for (let from = node, at = node.parent; at && !isFunctionLike(at); from = at, at = at.parent) {
    if ((at.type === "IfStatement" || at.type === "ConditionalExpression") && at.test !== from && speaksOfDev(at.test)) return true;
    if (at.type === "LogicalExpression" && at.right === from && speaksOfDev(at.left)) return true;
    if (at.type !== "BlockStatement") continue;
    for (const earlier of at.body as AstNode[]) {
      if (earlier === from) break;
      const leaves = earlier.type === "IfStatement" && (earlier.consequent.type === "BlockStatement" ? earlier.consequent.body.at(-1) : earlier.consequent);
      if (leaves && /^(?:Return|Throw)Statement$/.test(leaves.type) && speaksOfDev(earlier.test)) return true;
    }
  }
  return false;
};

/** `logJson(…)`, `LogService.outbound(…)`, `this.writeLog(…)`: named like a log of the project's own. */
const OWN_LOG_RE = /^log(?=[A-Z_]|$)|(?:^|[a-z_])log(?:ger|s)?(?:Service|Helper|Util)?$/;

const isOwnLog = (call: AstNode): boolean => {
  const receiver = getReceiverName(call)?.split(".").at(-1) ?? "";
  const name = getCalleeName(call)?.split(".").at(-1) ?? "";
  // `Math.log`, `login()`, `blog.create()`.
  return receiver !== "Math" && (OWN_LOG_RE.test(name) || /Log$/.test(name) || /^(?:app|audit|api)?Log(?:ger|ging|s)?(?:Service|Helper|Util)?$/i.test(receiver));
};

/** Is this `console.info(…)`, `this.logger.warn(…)`? */
const isLogCall = (call: AstNode): boolean => {
  const own = getReceiverName(call)?.split(".").at(-1);
  return LOG_METHODS.has(getMethodName(call) ?? "") && !!own && LOG_RECEIVERS.has(normalize(own));
};

/** Words of a function that takes secrets out before it writes. */
const LEAVES_OUT_RE = /redact|mask|sanitiz|sanitis|scrub|omit|strip|password|secret|token/i;

/** Does this function write out what its parameter holds: to a logger, or into `RequestLog.create(…)`? */
const writesItsParameter = (fn: AstNode, module: ModuleFacts): boolean => {
  const params = new Set((fn.params as AstNode[]).map((p) => module.scope.resolveIdentifier(p.type === "AssignmentPattern" ? p.left : p)).filter((b) => b !== null));
  // `line = JSON.stringify(data, replacer); console.log(line);`
  const text = (n: AstNode): string => module.sourceText.slice(n.start, n.end);
  if (LEAVES_OUT_RE.test(text(fn))) return false;
  const isParam = (n: AstNode | null | undefined): boolean => n?.type === "Identifier" && params.has(module.scope.resolveIdentifier(n)!);
  for (const n of collectDescendants(fn.body, (x) => x.type === "AssignmentExpression" || x.type === "VariableDeclarator", isFunctionLike)) {
    const made = unwrap((n.type === "AssignmentExpression" ? n.right : n.init) as AstNode | null);
    const [given, replacer] = made?.type === "CallExpression" && getCalleeName(made) === "JSON.stringify" ? (made.arguments as AstNode[]) : [];
    const replaces = replacer?.type === "Identifier" ? module.scope.resolveIdentifier(replacer)?.initNode : replacer;
    const target = module.scope.resolveIdentifier((n.type === "AssignmentExpression" ? n.left : n.id) as AstNode);
    if (isParam(given) && target && !(replaces && LEAVES_OUT_RE.test(text(replaces)))) params.add(target);
  }
  const handsOn = (raw: AstNode | null | undefined): boolean => {
    const n = unwrap(raw);
    if (!n) return false;
    if (n.type === "ObjectExpression") return (n.properties as AstNode[]).some((p) => (p.type === "SpreadElement" ? isParam(p.argument) : false));
    if (n.type === "TemplateLiteral") return (n.expressions as AstNode[]).some(handsOn);
    return isParam(n) || (n.type === "CallExpression" && handsOn(stringified(n)));
  };
  const isSink = (call: AstNode): boolean => isLogCall(call) || (/^(?:create|insert|insertOne|insertMany|save|add)$/.test(getMethodName(call) ?? "") && /logs?$/i.test(getReceiverName(call) ?? ""));
  return findDescendant(fn.body, (n) => n.type === "CallExpression" && isSink(n) && (n.arguments as AstNode[]).some(handsOn), isFunctionLike) !== null;
};

// ---------------------------------------------------------------------------
// What axios gives back carries the request
// ---------------------------------------------------------------------------

/** Headers that hold a key. `auth` is the option for a user name and password. */
const KEY_HEADER_RE = /^(?:(?:proxy-)?authorization|(?:x-)?(?:goog-)?api-?key|x-(?:auth|access)-token|access-?token|auth-?token)$/i;

const AXIOS_METHODS = new Set(["request", "get", "delete", "head", "options", "post", "put", "patch", "postForm", "putForm", "patchForm"]);

/** The credential written into this request config, by the name of its header. Null when none is in sight. */
const credentialIn = (raw: AstNode | null | undefined, scope: ScopeResolver): string | null => {
  const config = literalHeld(raw, scope, 2);
  if (!config) return null;
  const fields = fieldsOf(config, scope, 2);
  if (fields.has("redact")) return null; // axios takes out what is listed there
  const headers = literalHeld(fields.get("headers"), scope, 2);
  for (const [name, value] of headers ? fieldsOf(headers, scope, 2) : []) if (KEY_HEADER_RE.test(name) && unwrap(value)?.type !== "Literal") return name;
  const auth = fields.get("auth");
  return auth && unwrap(auth)?.type !== "Literal" ? "auth" : null;
};

/** The credential that this call sends through axios, or through a client this file made with `axios.create`. */
const sentCredential = (call: AstNode, scope: ScopeResolver): string | null => {
  if (call.type !== "CallExpression") return null;
  const callee = unwrap(call.callee as AstNode);
  const client = callee?.type === "MemberExpression" && AXIOS_METHODS.has(getMethodName(call) ?? "") ? unwrap(callee.object as AstNode) : callee;
  const made = client?.type === "Identifier" ? unwrap(constInitializer(scope.resolveIdentifier(client))) : null;
  const isOwnClient = made?.type === "CallExpression" && getMethodName(made) === "create" && isAxios(unwrapChain(made.callee as AstNode)?.object as AstNode, scope);
  if (!isOwnClient && !isAxios(client, scope)) return null;
  for (const arg of [...(call.arguments as AstNode[]), ...(isOwnClient ? (made!.arguments as AstNode[]) : [])]) {
    const found = credentialIn(arg, scope);
    if (found) return found;
  }
  return null;
};

/** `axios.post(…)` at the start of `axios.post(…).then(…).catch(…)`. */
const startOfChain = (raw: AstNode | null | undefined): AstNode | null => {
  let n = unwrap(raw);
  while (n?.type === "CallExpression" && /^(?:then|catch|finally)$/.test(getMethodName(n) ?? "")) n = unwrap(unwrapChain(n.callee as AstNode)?.object as AstNode);
  return n;
};

/** Does what this call rejects with end up in the `catch` of `statement`? */
const failsInto = (call: AstNode, statement: AstNode): boolean => {
  let isAwaited = false;
  for (let n = call, at = call.parent; at; n = at, at = at.parent) {
    if (at === statement) return isAwaited && n === statement.block;
    if (isFunctionLike(at)) return false;
    if (at.type === "AwaitExpression") isAwaited = true;
    // Something else deals with it first.
    if (at.type === "TryStatement" && at.handler && n === at.block) return false;
    if (at.type === "CallExpression" && at.callee === n && getMethodName(at) === "catch") return false;
  }
  return false;
};

/** The credential in the request that `binding` is the answer to, or the failure of. */
const requestBehind = (binding: Binding, scope: ScopeResolver): { header: string; isError: boolean } | null => {
  const decl = binding.declNode;
  const holder = decl.parent as AstNode | undefined;
  const sent = (raw: AstNode | null | undefined, isError: boolean): { header: string; isError: boolean } | null => {
    const call = startOfChain(raw);
    const header = call && sentCredential(call, scope);
    return header ? { header, isError } : null;
  };
  if (holder?.type === "VariableDeclarator") {
    const init = unwrap(constInitializer(binding));
    const call = init?.type === "AwaitExpression" ? unwrap(init.argument as AstNode) : null;
    // `await axios.get(url).then((r) => r.data)` is something else.
    return call && startOfChain(call) === call ? sent(call, false) : null;
  }
  if (holder?.type === "CatchClause") {
    const statement = holder.parent as AstNode;
    const call = findDescendant(statement.block as AstNode, (n) => n.type === "CallExpression" && sentCredential(n, scope) !== null && failsInto(n, statement), isFunctionLike);
    return call && sent(call, true);
  }
  const given = isFunctionLike(holder) && holder!.params[0] === decl ? (holder!.parent as AstNode | undefined) : undefined;
  if (given?.type !== "CallExpression") return null;
  const method = getMethodName(given);
  const before = unwrap(unwrapChain(given.callee as AstNode)?.object as AstNode);
  if (method === "catch" && given.arguments[0] === holder) return sent(before, true);
  // A second `.then` gets what the first one returned.
  return method === "then" && given.arguments[0] === holder && startOfChain(before) === before ? sent(before, false) : null;
};

/** `if (axios.isAxiosError(err)) { … } else console.error(err)`: here the error is another one. */
const isOtherKindOfError = (log: AstNode, name: string, sourceText: string): boolean => {
  const asks = (test: AstNode): boolean => /isAxiosError|\binstanceof\b/.test(sourceText.slice(test.start, test.end));
  for (let n = log, at = log.parent; at && at.type !== "CatchClause" && !isFunctionLike(at); n = at, at = at.parent) {
    if (at.type === "IfStatement" && n !== at.test && asks(at.test)) return n !== at.consequent || !/isAxiosError|instanceof\s+(?:Axios)?Error\b/.test(sourceText.slice(at.test.start, at.test.end));
    if (at.type === "BlockStatement" && (at.body as AstNode[]).some((s) => s.start < n.start && s.type === "IfStatement" && asks(s.test))) return true;
    // `delete err.config`, `err.config = undefined`
    if (at.type === "BlockStatement" && new RegExp(`\\b${name}\\.(?:config|request|response)(?:\\.\\w+)*\\s*=[^=]|delete\\s+${name}\\.`).test(sourceText.slice(at.start, n.start))) return true;
  }
  return false;
};

/** Code for a browser: what its console shows is the visitor's own token, on the visitor's own screen. */
const BROWSER_RE = /\b(?:localStorage|sessionStorage|import\.meta\.env)\b|\b(?:window|document)\.|from\s+["'](?:react(?:-dom)?|vue|js-cookie|next\/(?:router|navigation))["']/;

/**
 * `const res = await axios.post(url, body, { headers: { Authorization: token } });
 * console.log(res)`. The answer, and the error of a failed call, carry `config.headers`, and
 * the console opens an object two levels deep: exactly that far. One level more
 * (`console.log({ err })`, `err.response` inside another object) prints `[AxiosHeaders]`.
 */
const loggedRequest = (log: AstNode, raw: AstNode, ctx: DiagnosticContext): { what: string; header: string; isError: boolean } | null => {
  if (getReceiverName(log) !== "console") return null;
  const arg = unwrap(raw);
  const written = arg?.type === "CallExpression" ? unwrap(stringified(arg)) : null;
  const whole = written ?? arg;
  // `err.response` is the answer, with the same `config` in it.
  const isPart = whole?.type === "MemberExpression" && /^(?:response|config)$/.test(propertyName(whole) ?? "");
  const id = isPart ? unwrap(whole!.object as AstNode) : whole;
  const binding = id?.type === "Identifier" ? ctx.scope.resolveIdentifier(id) : null;
  if (!binding || binding.rewritten) return null;
  const found = requestBehind(binding, ctx.scope);
  if (!found || BROWSER_RE.test(ctx.sourceText) || (found.isError && isOtherKindOfError(log, String(id!.name), ctx.sourceText))) return null;
  // An answer refers to itself, so `JSON.stringify(res)` throws. An error knows how to be written.
  if (written && (isPart ? propertyName(whole!) !== "config" : !found.isError)) return null;
  if (isPart && !found.isError && propertyName(whole!) === "response") return null;
  return { what: ctx.sourceText.slice(whole!.start, whole!.end), ...found };
};

export const noSensitiveDataInLogs = defineDiagnostic({
  id: "no-sensitive-data-in-logs",
  title: "Secret or credential written to a log",
  severity: "warn",
  category: "Security",
  tags: ["secrets", "logging", "info-leak"],
  confidence: "high",
  recommendation:
    "Never log the credential itself. Log a presence check or a fingerprint instead (`{ hasToken: Boolean(token) }`, `token.slice(-4)`), or run the payload through a redaction step — pino's `redact` option, or an explicit `redact()`/`mask()` helper.",
  refute: (arg, { module, graph }) => {
    const call = arg.parent as AstNode;
    if (isLogCall(call)) return false;
    const called = graph.resolveCall(call, module.filePath);
    return !called || !writesItsParameter(called.fn, called.module);
  },
  create: (ctx) => ({
    CallExpression: (node) => {
      // `console.error`, `logger.warn`, `this.logger.info` — the last receiver
      // segment is what identifies the sink.
      if (!isLogCall(node) && !isOwnLog(node)) return;
      const receiver = getReceiverName(node);
      // In an Ace command `this.logger` is the terminal: "save this key now".
      if (receiver === "this.logger" && isShortLivedAceCommand(ctx.program, ctx.sourceText)) return;

      // A developer reading a one-time code off the terminal is what a dev-only line is for.
      const withCodes = !isDevelopmentOnly(node, ctx.sourceText);
      for (const arg of (node.arguments as AstNode[] | undefined) ?? []) {
        const name = loggedSecret(arg, withCodes, ctx.scope) ?? (isFetchedToken(arg, ctx) ? "token" : null);
        if (name === null) continue;
        ctx.report(
          arg,
          `\`${name}\` is written to a log by value — logs are shipped to aggregators and retained for years, so this is a long-lived credential leak.`,
        );
        return; // one finding per log call
      }
      for (const arg of (node.arguments as AstNode[] | undefined) ?? []) {
        const found = loggedRequest(node, arg, ctx);
        if (!found) continue;
        const key = found.header === "auth" ? "the password in its `auth` option" : `the \`${found.header}\` header`;
        ctx.report(
          arg,
          `\`${found.what}\` is ${found.isError ? "what a failed axios call throws" : "the whole axios response"}, and it carries the request it belongs to: this log line prints ${key} with its value.`,
          { recommendation: `Log what you need from it: ${found.isError ? "`err.message`, `err.response?.status` and `err.response?.data`" : "`res.status` and `res.data`"}. If the line has been running, treat the credential as leaked and replace it.` },
        );
        return;
      }
    },
  }),
});
