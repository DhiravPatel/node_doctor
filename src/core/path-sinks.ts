/**
 * Request text that chooses which file a filesystem call touches.
 *
 * Measured on Node 22: `join`, `resolve` and `normalize` all let `../` out of the
 * folder they are given. Text glued to a file name (`` `/data/bak-${x}` ``) stays
 * harmless in a plain `fs` call, because the kernel looks for a folder `bak-` that
 * does not exist, but escapes once `join` has tidied the path up.
 */

import type { AstNode } from "./types.ts";
import type { RequestDataContext } from "./request-data.ts";
import { getMethodName, getObjectProperty, rootObjectName, unwrapChain } from "./ast.ts";
import { calleeSource } from "./import-source.ts";
import { isRawRequestData } from "./request-data.ts";
import { objectArgument, textPieces, writesTo } from "./sql-text.ts";

/** Calls that open, write or remove the path in their first argument. */
const FS_SINKS = /^(?:readFile|writeFile|appendFile|unlink|rm|rmdir|readdir|truncate|copyFile|rename)(?:Sync)?$|^create(?:Read|Write)Stream$/;
const FS_RECEIVERS = /^(?:fs|fsp|fsPromises|fsExtra|fse)$/;
const FS_MODULE_RE = /^(?:node:)?fs(?:\/promises)?$|^fs-extra$|^graceful-fs$/;
const RESPONSE_RECEIVERS = new Set(["res", "response", "reply"]);
const PATH_BUILDERS = new Set(["join", "resolve", "normalize"]);

/** The path argument of a filesystem call or of `res.sendFile`, or null. */
export const pathArgument = (call: AstNode, ctx: Pick<RequestDataContext, "program" | "scope">): AstNode | null => {
  const method = getMethodName(call);
  const args = (call.arguments as AstNode[]) ?? [];
  if (!method) return null;
  if (FS_SINKS.test(method)) {
    const source = calleeSource(call, ctx);
    // `import { readFile } from "node:fs/promises"`, or a receiver that can only be `fs`.
    const isFs = source !== null ? FS_MODULE_RE.test(source) : call.callee?.type !== "Identifier" && FS_RECEIVERS.test(rootObjectName(call.callee) ?? "");
    return isFs ? (args[0] ?? null) : null;
  }
  // `{ root }` makes Express resolve the name under it and refuse `..`.
  if ((method !== "sendFile" && method !== "download") || !RESPONSE_RECEIVERS.has(rootObjectName(call.callee) ?? "")) return null;
  const options = objectArgument(args[1], ctx);
  return options && getObjectProperty(options, "root") !== null ? null : (args[0] ?? null);
};

/** `path.join(…)`, or `join(…)` imported from `path`. */
export const isPathBuilder = (n: AstNode, ctx: Pick<RequestDataContext, "scope">): boolean => {
  if (n.type !== "CallExpression" || !PATH_BUILDERS.has(getMethodName(n) ?? "")) return false;
  const source = calleeSource(n, ctx);
  return source !== null ? /^(?:node:)?path(?:\/posix|\/win32)?$/.test(source) : /path/i.test(rootObjectName(n.callee) ?? "");
};

const MAX_HOPS = 6;
const ASSEMBLED_RE = /^(?:TemplateLiteral|BinaryExpression|ConditionalExpression|LogicalExpression)$/;

/** The last character written before a piece, or null when it is not known. */
type Before = string | null;

/**
 * The last character once `n` is written. A value at the very start of a path is the
 * folder (`dir + name`), so what follows it begins a name; elsewhere it is unknown.
 */
const endOf = (n: AstNode, before: Before): Before => {
  if (n.type === "Literal") return String(n.value).at(-1) ?? before;
  if (n.type === "BinaryExpression" && n.operator === "+") return endOf(n.right, endOf(n.left, before));
  if (n.type !== "TemplateLiteral") return before === "" ? "/" : null;
  let last = before;
  for (const [i, q] of (n.quasis as AstNode[]).entries()) {
    last = String(q.value?.cooked ?? "").at(-1) ?? last;
    const value = (n.expressions as AstNode[])[i];
    if (value) last = endOf(value, last);
  }
  return last;
};

/** The raw request text in a path. `tidied`: a path builder will normalise the result. */
const rawPiece = (raw: AstNode | null | undefined, use: AstNode, before: Before, tidied: boolean, ctx: RequestDataContext, hops: number, throughBuilders: boolean): AstNode | null => {
  const n = unwrapChain(raw);
  if (!n || hops === 0) return null;
  const next = (x: AstNode | null | undefined, b: Before = before, t = tidied): AstNode | null => rawPiece(x, use, b, t, ctx, hops - 1, throughBuilders);
  switch (n.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return next(n.expression);
    case "TemplateLiteral": {
      let last = before;
      for (const [i, q] of (n.quasis as AstNode[]).entries()) {
        last = String(q.value?.cooked ?? "").at(-1) ?? last;
        const value = (n.expressions as AstNode[])[i];
        if (!value) continue;
        const found = next(value, last);
        if (found) return found;
        last = endOf(value, last);
      }
      return null;
    }
    case "BinaryExpression": {
      if (n.operator !== "+") return null;
      return next(n.left) ?? next(n.right, endOf(n.left, before));
    }
    case "ConditionalExpression":
      return next(n.consequent) ?? next(n.alternate);
    case "LogicalExpression":
      return next(n.left) ?? next(n.right);
    case "CallExpression":
      if (!isPathBuilder(n, ctx)) break;
      if (!throughBuilders) return null;
      for (const arg of n.arguments as AstNode[]) {
        const found = arg.type === "SpreadElement" ? null : next(arg, "/", true);
        if (found) return found;
      }
      return null;
    case "Identifier": {
      // The value itself first, so a message names what the reader sees.
      const held = textPieces(n, use, ctx);
      if (!held.some((p) => ASSEMBLED_RE.test(p.type) || isPathBuilder(p, ctx))) break;
      for (const piece of held) {
        const found = next(piece);
        if (found) return found;
      }
      return null;
    }
  }
  if (!isRawRequestData(n, ctx, writesTo)) return null;
  return tidied || before === "" || before === "/" || before === "\\" ? n : null;
};

/**
 * The caller's own text, choosing the file this call touches. Without
 * `throughBuilders`, a path made by `path.join` is left to the rule that reports the join.
 */
export const pathPart = (call: AstNode, ctx: RequestDataContext, throughBuilders = true): AstNode | null => {
  const path = call.type === "CallExpression" ? pathArgument(call, ctx) : null;
  return path && rawPiece(path, call, "", false, ctx, MAX_HOPS, throughBuilders);
};

/** A call whose presence in a function shows that it confines the path. */
export const PATH_GUARDS = new Set(["startsWith", "relative", "realpath", "realpathSync", "basename", "isAbsolute"]);
