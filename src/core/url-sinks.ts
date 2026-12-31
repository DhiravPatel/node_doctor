/**
 * Request text that chooses which host an outbound request goes to.
 *
 * Checked with Node's URL parser: after a complete `https://host/` nothing can move
 * the host, not even `//evil.com`. Before that slash everything can. `https://x.com`
 * + `@evil.com` goes to evil.com, and so does `https://${shop}.x.com/` with
 * `evil.com/` for the shop.
 */

import type { AstNode } from "./types.ts";
import type { RequestDataContext } from "./request-data.ts";
import { getMethodName, getPropertyValue, rootObjectName, unwrapChain } from "./ast.ts";
import { calleeSource } from "./import-source.ts";
import { isRawRequestData } from "./request-data.ts";
import { objectArgument, textPieces, writesTo } from "./sql-text.ts";

const CLIENT_MODULE_RE = /^(?:node:)?https?$|^(?:axios|got|needle|superagent|request|request-promise(?:-native)?|undici|node-fetch|cross-fetch|ky|phin)$/;
const CLIENT_NAMES = new Set(["axios", "http", "https"]);
const CLIENT_METHODS = new Set(["get", "request", "post", "put", "patch", "delete", "del", "head", "stream", "fetch"]);
const URL_KEYS = ["url", "uri", "baseURL"];

/** The destination of an outbound request, or null when this is not one. */
const destination = (call: AstNode, ctx: RequestDataContext): AstNode | null => {
  const source = calleeSource(call, ctx);
  const bare = call.callee?.type === "Identifier";
  const name = rootObjectName(call.callee);
  const isClient =
    source !== null
      ? CLIENT_MODULE_RE.test(source)
      : bare && ctx.scope.resolveIdentifier(call.callee) === null
        ? name === "fetch"
        : !bare && CLIENT_NAMES.has(name ?? "");
  if (!isClient || (!bare && !CLIENT_METHODS.has(getMethodName(call) ?? ""))) return null;
  const first = unwrapChain((call.arguments as AstNode[])[0]);
  const options = objectArgument(first, ctx);
  if (!options) return first ?? null;
  for (const key of URL_KEYS) {
    const value = getPropertyValue(options, key);
    if (value) return value;
  }
  return null;
};

const HOST_IS_FIXED_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+[/?#]|^\/(?!\/)/i;

/** The caller's text that sets the host, "fixed" when nothing can any more, or the text written so far. */
type Reading = { raw: AstNode } | "fixed" | { written: string };

/** Read a URL left to right until its host is settled, one way or the other. */
const readUrl = (raw: AstNode, written: string, use: AstNode, ctx: RequestDataContext, hops: number): Reading => {
  const n = unwrapChain(raw) ?? raw;
  if (hops === 0) return "fixed";
  const next = (x: AstNode, before = written): Reading => readUrl(x, before, use, ctx, hops - 1);
  const add = (text: string, before: string): Reading => (HOST_IS_FIXED_RE.test(before + text) ? "fixed" : { written: before + text });
  const inOrder = (parts: (string | AstNode)[]): Reading => {
    let sofar: Reading = { written };
    for (const part of parts) {
      if (sofar === "fixed" || "raw" in sofar) return sofar;
      sofar = typeof part === "string" ? add(part, sofar.written) : next(part, sofar.written);
    }
    return sofar;
  };
  /** One of several values: any that lets the caller in decides it. */
  const either = (options: AstNode[]): Reading => options.map((o) => next(o)).find((r) => r !== "fixed" && "raw" in r) ?? "fixed";

  switch (n.type) {
    case "Literal":
      return add(String(n.value), written);
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return next(n.expression);
    case "ConditionalExpression":
      return either([n.consequent, n.alternate]);
    case "LogicalExpression":
      return either([n.left, n.right]);
    case "BinaryExpression":
      return n.operator === "+" ? inOrder([n.left, n.right]) : "fixed";
    case "TemplateLiteral":
      return inOrder((n.quasis as AstNode[]).flatMap((q, i) => [String(q.value?.cooked ?? ""), ...((n.expressions as AstNode[])[i] ? [(n.expressions as AstNode[])[i]!] : [])]));
    case "Identifier": {
      const held = textPieces(n, use, ctx).filter((p) => p.type !== "Property" && p.type !== "ForOfStatement");
      if (held.length > 1 || (held.length === 1 && !isOpaque(held[0]!))) {
        // `url += "…"` adds to what came before; other assignments are alternatives.
        const extended = held.slice(1).every((p) => p.parent?.type === "AssignmentExpression" && p.parent.operator === "+=");
        return extended ? inOrder(held) : either(held);
      }
    }
  }
  // An unknown base (`${API_URL}${path}`) may well end in a slash, so it settles the host.
  return isRawRequestData(n, ctx, writesTo) ? { raw: n } : "fixed";
};

/** A value with no text of its own to read: the variable that holds it names it better. */
const isOpaque = (n: AstNode): boolean => !/^(?:Literal|TemplateLiteral|BinaryExpression|ConditionalExpression|LogicalExpression)$/.test(n.type);

/** The caller's own text, choosing the host this request goes to. */
export const hostPart = (call: AstNode, ctx: RequestDataContext): AstNode | null => {
  const url = call.type === "CallExpression" ? destination(call, ctx) : null;
  const reading = url ? readUrl(url, "", call, ctx, 8) : "fixed";
  return reading !== "fixed" && "raw" in reading ? reading.raw : null;
};
