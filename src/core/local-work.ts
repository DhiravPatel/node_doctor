/**
 * Does calling this function start anything outside the process?
 *
 * `async` says nothing about it. `getImageUrl(key)` is often `async` and only joins
 * two strings, so awaiting it for a thousand rows opens no connection. Rules about
 * fan-out need to tell that helper from one that sends a request, and the helper is
 * usually in another file or a parent class.
 *
 * The answer is yes-only-when-proven. Every call in the body has to be a known
 * in-process built-in or a function whose own body passes the same test. One call
 * that cannot be followed, a `new Promise`, or an `await` on a plain value, and the
 * function counts as possibly doing outside work.
 */

import type { AstNode } from "./types.ts";
import type { ModuleFacts, ProjectGraph } from "./graph.ts";
import { findAncestor, getCalleeName, getMethodName, getReceiverName, isFunctionLike, unwrapChain } from "./ast.ts";
import { findDescendant } from "./walk.ts";

/**
 * `decryptToken(id)`, `auth.encrypt_refresh_token(x)`: cipher work in this
 * process, usually behind an `async` that never awaits. Measured: 29 sites, and
 * each helper was a plain `createCipheriv`. A KMS or vault client is a request.
 */
const LOCAL_CIPHER_RE = /^(?:en|de)crypt(?=[A-Z_]|$)/;
const REMOTE_CIPHER_RE = /kms|vault|client/i;

const isLocalCipherCall = (call: AstNode): boolean => {
  const name = getMethodName(call) ?? getCalleeName(call) ?? "";
  return LOCAL_CIPHER_RE.test(name) && !REMOTE_CIPHER_RE.test(`${getReceiverName(call) ?? ""} ${name}`);
};

/**
 * `getSignedUrl(client, command)`, `s3.generatePresignedGetUrl(key)`: the AWS SDK
 * signs a URL with HMAC in this process; the request happens when somebody opens
 * it. Only the bare SDK function and "presigned" names: `createSignedUrl` is an
 * HTTP call in Supabase, and `file.getSignedUrl()` can be one in Google Cloud.
 */
const PRESIGN_RE = /^(?:get|generate|create|build|make)[A-Za-z]*Presigned[A-Za-z]*Url$/;

const isLocalPresign = (call: AstNode): boolean =>
  (call.callee?.type === "Identifier" && call.callee.name === "getSignedUrl") || PRESIGN_RE.test(getMethodName(call) ?? getCalleeName(call) ?? "");

/**
 * `getTranslation(user.locale, "common")`: a lookup in a catalogue the program ships,
 * loaded once per language. `translateText(text)` asks a service and does not count.
 */
const isCatalogueCall = (call: AstNode): boolean => call.callee?.type === "Identifier" && /^get(?:Translations?|FixedT)$/.test(call.callee.name);

const GLOBAL_FUNCTIONS = new Set([
  "String", "Number", "Boolean", "BigInt", "Symbol", "parseInt", "parseFloat", "isNaN", "isFinite", "structuredClone",
  "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI",
]);
const GLOBAL_NAMESPACES = new Set(["Math", "JSON", "Object", "Array", "Number", "String", "Date", "Buffer", "console"]);
/** Methods of strings, dates, numbers and regular expressions that no client library also uses for I/O. */
const VALUE_METHODS = new Set([
  "trim", "trimStart", "trimEnd", "replace", "replaceAll", "startsWith", "endsWith", "includes", "indexOf", "lastIndexOf",
  "split", "join", "slice", "substring", "substr", "padStart", "padEnd", "charAt", "charCodeAt", "toString", "toLowerCase",
  "toUpperCase", "localeCompare", "match", "test", "concat", "repeat", "toFixed", "toISOString", "toLocaleString", "getTime",
]);
/** `Model.find(q)` is a query; `rows.find((r) => …)` is not. The callback tells them apart. */
const CALLBACK_METHODS = new Set(["map", "filter", "find", "findIndex", "some", "every", "reduce", "forEach", "flatMap", "sort"]);
const CONFIG_RECEIVER_RE = /^(?:env|Env|config|process\.env)$/;
const LOCAL_CLASSES = /^(?:Date|Map|Set|URL|URLSearchParams|RegExp|Array|Object|TextEncoder|TextDecoder|\w*Error)$/;

const isBuiltinCall = (call: AstNode): boolean => {
  const callee = unwrapChain(call.callee as AstNode);
  if (callee?.type === "Identifier") return GLOBAL_FUNCTIONS.has(callee.name);
  if (callee?.type !== "MemberExpression") return false;
  const object = unwrapChain(callee.object as AstNode);
  if (object?.type === "Identifier" && GLOBAL_NAMESPACES.has(object.name)) return true;
  const method = getMethodName(call) ?? "";
  if (VALUE_METHODS.has(method)) return true;
  if (CALLBACK_METHODS.has(method)) return isFunctionLike((call.arguments as AstNode[])[0]);
  return method === "get" && CONFIG_RECEIVER_RE.test(getReceiverName(call) ?? "");
};

/** A call that is in-process by its own text, with no need to see the function's body. */
export const isLocalCall = (raw: AstNode | null | undefined): boolean => {
  const call = unwrapChain(raw);
  return call?.type === "CallExpression" && (isLocalCipherCall(call) || isLocalPresign(call) || isCatalogueCall(call) || isBuiltinCall(call));
};

const MAX_DEPTH = 6;

/** `catch (e) { await logServiceError(e) }`: runs for what failed, and only notes it down. */
export const isNoteOfFailure = (n: AstNode): boolean =>
  n.type === "CallExpression" && /^(?:log|report|capture|track)(?![a-z])|(?:log|logger|error|warn)$/i.test(getMethodName(n) ?? getCalleeName(n) ?? "") && findAncestor(n, (at) => at.type === "CatchClause") !== null;

/** `settles(call, module)`: true when the call provably finishes inside this process. */
export type SettlesInProcess = (call: AstNode, module: ModuleFacts) => boolean;

export const createSettlesInProcess = (graph: Pick<ProjectGraph, "resolveCall">): SettlesInProcess => {
  const known = new Map<AstNode, boolean>();

  const functionSettles = (fn: AstNode, module: ModuleFacts, depth: number): boolean => {
    const cached = known.get(fn);
    if (cached !== undefined) return cached;
    if (depth === 0 || fn.generator || !fn.body) return false;
    known.set(fn, false); // a function that reaches itself proves nothing
    const leaves = (n: AstNode): boolean => {
      switch (n.type) {
        case "CallExpression":
          return !isNoteOfFailure(n) && !callSettles(n, module, depth - 1);
        case "NewExpression":
          return n.callee?.type !== "Identifier" || !LOCAL_CLASSES.test(n.callee.name);
        case "AwaitExpression":
          return unwrapChain(n.argument as AstNode)?.type !== "CallExpression";
        case "ForOfStatement":
          return n.await === true;
        case "TaggedTemplateExpression":
        case "ImportExpression":
        case "YieldExpression":
          return true;
        default:
          return false;
      }
    };
    const answer = !leaves(fn.body) && findDescendant(fn.body, leaves) === null;
    // An answer cut short by the depth limit is not a fact about the function.
    if (answer || depth === MAX_DEPTH) known.set(fn, answer);
    else known.delete(fn);
    return answer;
  };

  const callSettles = (raw: AstNode, module: ModuleFacts, depth: number): boolean => {
    const call = unwrapChain(raw);
    if (call?.type !== "CallExpression") return false;
    if (isLocalCall(call)) return true;
    const found = graph.resolveCall(call, module.filePath);
    return found !== null && functionSettles(found.fn, found.module, depth);
  };

  return (call, module) => callSettles(call, module, MAX_DEPTH);
};
