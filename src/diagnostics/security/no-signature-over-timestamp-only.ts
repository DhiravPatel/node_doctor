import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext, Visitors } from "../../core/types.ts";
import { enclosingFunctionName, findEnclosingFunction, getMethodName, getStaticStringValue, unwrapChain } from "../../core/ast.ts";
import { functionInFile, unwrap } from "../../core/request-data.ts";
import { constInitializer } from "../../core/scope.ts";
import { isTestFile } from "../../core/test-file.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * A request is accepted because of an HMAC, and the HMAC is made from the timestamp
 * alone. It proves that the sender knew the secret once, and says nothing about what was
 * sent: whoever sees one signed request can send the same signature with another body,
 * for as long as that timestamp is accepted.
 *
 * ❌ const expected = createHmac("sha256", SECRET).update(timestamp).digest("hex");
 *    if (token !== expected) return response.unauthorized();
 *    const { order_id, status } = request.body();            // not covered
 * ✅ createHmac("sha256", SECRET).update(`${timestamp}.${request.raw()}`).digest("hex")
 *
 * Reported only where the whole path is in one file: the digest, its comparison, and a
 * function that reads more from the body than the signature itself.
 *
 * DELIBERATE SILENCE
 *   - The side that signs. It must send what the receiver expects; only the receiver can
 *     ask for more. Eleven functions of one backend sign a bare timestamp this way.
 *   - Anything else in the signed text, `order_id + "|" + payment_id` included: naming
 *     the payment is how a payment provider signs a redirect.
 *   - A lone nonce: a CSRF token is an HMAC of a random value, and correct.
 *   - A second hash in the same functions. It may be the one that covers the body.
 *
 * Measured on 73 projects: 39 functions check an HMAC, 37 of them cover the content. The
 * other two are the same payment callback, in two copies of one backend.
 */

/** `timestamp`, `x_timestamp`, `requestTimestamp`, `ts`. */
const TIMESTAMP_RE = /^(?:ts|(?:\w*_)?time_?stamp|\w*Time[sS]tamp)$/i;
/** What a request carries to be checked, as opposed to what it asks for. */
const PROOF_RE = /token|signature|^sig$|hmac|hash|digest|nonce|secret|api_?key/i;

const EQUALITY = new Set(["===", "!==", "==", "!="]);
const SAFE_COMPARE_RE = /^(?:timingSafeEqual|safeCompare|secureCompare|constantTimeCompare|tsscmp)$/i;
const HASHES = new Set(["createHmac", "createHash", "createVerify"]);
const REQUEST_NAMES = new Set(["req", "request"]);

const nameOf = (raw: AstNode | null): string | null => {
  if (raw?.type === "Identifier") return raw.name;
  return raw?.type === "MemberExpression" ? getStaticStringValue(raw.property) ?? (raw.computed ? null : raw.property?.name ?? null) : null;
};

/** The values a signed text is put together from, without its fixed parts. Null when one cannot be named. */
const signedNames = (raw: AstNode | null | undefined, ctx: DiagnosticContext, hops = 3): string[] | null => {
  const n = unwrap(raw);
  if (!n || hops === 0) return null;
  if (n.type === "Literal") return [];
  if (n.type === "TemplateLiteral" || n.type === "BinaryExpression") {
    const parts = n.type === "TemplateLiteral" ? (n.expressions as AstNode[]) : [n.left as AstNode, n.right as AstNode];
    const names = parts.map((p) => signedNames(p, ctx, hops));
    return names.includes(null) ? null : names.flatMap((x) => x!);
  }
  if (n.type === "CallExpression") {
    const method = getMethodName(n);
    if (method === "String") return signedNames(n.arguments[0], ctx, hops);
    return method === "toString" ? signedNames(unwrapChain(n.callee)?.object, ctx, hops) : null;
  }
  const name = nameOf(n);
  if (name === null || TIMESTAMP_RE.test(name) || n.type !== "Identifier") return name === null ? null : [name];
  const init = constInitializer(ctx.scope.resolveIdentifier(n));
  return init ? signedNames(init, ctx, hops - 1) : [name];
};

/** Is `value` in here, directly or through a constant made from it? */
const holds = (n: AstNode, value: AstNode, ctx: DiagnosticContext, hops = 3): boolean => {
  const found = (x: AstNode): boolean => {
    if (x === value) return true;
    if (x.type !== "Identifier" || hops === 0) return false;
    const init = constInitializer(ctx.scope.resolveIdentifier(x));
    return init !== null && holds(init, value, ctx, hops - 1);
  };
  return found(n) || findDescendant(n, found) !== null;
};

const isCompared = (digest: AstNode, fn: AstNode, ctx: DiagnosticContext): boolean =>
  findDescendant(fn, (n) => {
    if (n.type === "BinaryExpression") return EQUALITY.has(n.operator) && (holds(n.left, digest, ctx) || holds(n.right, digest, ctx));
    return n.type === "CallExpression" && SAFE_COMPARE_RE.test(getMethodName(n) ?? "") && (n.arguments as AstNode[]).some((a) => holds(a, digest, ctx));
  }) !== null;

/** `req.body`, `request.body()`, `request.all()`, `c.req.json()`. */
const isWholeBody = (n: AstNode): boolean => {
  const member = n.type === "CallExpression" ? unwrapChain(n.callee) : n;
  if (member?.type !== "MemberExpression" || member.computed || !REQUEST_NAMES.has(nameOf(unwrapChain(member.object)) ?? "")) return false;
  const name = member.property?.name;
  if (n.type === "CallExpression") return name === "body" || name === "all" || name === "json";
  return name === "body" && !(n.parent?.type === "CallExpression" && n.parent.callee === n);
};

const isContent = (key: string | null): boolean => key === null || !(TIMESTAMP_RE.test(key) || PROOF_RE.test(key));

/** Does anything besides the proof get read from this object? */
const readsContent = (value: AstNode, fn: AstNode, ctx: DiagnosticContext): boolean => {
  let at = value;
  while (/^(?:TS\w+Expression|ParenthesizedExpression|ChainExpression|AwaitExpression)$/.test(at.parent?.type ?? "")) at = at.parent!;
  const user = at.parent;
  if (user?.type === "MemberExpression" && user.object === at) return isContent(nameOf(user));
  if (user?.type !== "VariableDeclarator") return true;
  if (user.id.type === "ObjectPattern") return (user.id.properties as AstNode[]).some((p) => isContent(p.type === "Property" ? p.key?.name ?? null : null));
  const binding = ctx.scope.resolveIdentifier(user.id);
  return findDescendant(fn, (n) => {
    if (n.type !== "Identifier" || n === user.id || n.name !== user.id.name || ctx.scope.resolveIdentifier(n) !== binding) return false;
    return n.parent?.type === "MemberExpression" && n.parent.object !== n ? false : readsContent(n, fn, ctx);
  }) !== null;
};

/** Does this function use something of the request body that is not the proof? */
const usesBody = (fn: AstNode, ctx: DiagnosticContext): boolean => findDescendant(fn, (n) => isWholeBody(n) && readsContent(n, fn, ctx)) !== null;

const hashesIn = (fn: AstNode): number => collectDescendants(fn, (n) => n.type === "CallExpression" && HASHES.has(getMethodName(n) ?? "")).length;

export const noSignatureOverTimestampOnly = defineDiagnostic({
  id: "no-signature-over-timestamp-only",
  title: "Request signature covers the timestamp but not the body",
  severity: "warn",
  category: "Security",
  scope: "file",
  tags: ["auth", "crypto"],
  confidence: "high",
  recommendation:
    "Sign the timestamp together with the raw request body, on both sides: createHmac(\"sha256\", secret).update(`${timestamp}.${rawBody}`). Keep the check that the timestamp is recent, and refuse a signature that was already used if the request must not run twice.",
  create: (ctx): Visitors => {
    if (isTestFile(ctx.program, ctx.normalizedFilePath)) return {};
    return {
      CallExpression: (digest) => {
        if (getMethodName(digest) !== "digest") return;
        const update = unwrapChain(unwrapChain(digest.callee)?.object);
        if (update?.type !== "CallExpression" || getMethodName(update) !== "update") return;
        const hmac = unwrapChain(unwrapChain(update.callee)?.object);
        if (hmac?.type !== "CallExpression" || getMethodName(hmac) !== "createHmac") return;

        const names = signedNames(update.arguments[0], ctx);
        if (!names?.length || !names.every((n) => TIMESTAMP_RE.test(n))) return;
        const checker = findEnclosingFunction(digest);
        if (!checker || hashesIn(checker) !== 1 || !isCompared(digest, checker, ctx)) return;

        const callers = collectDescendants(ctx.program, (n) => n.type === "CallExpression" && functionInFile(n, ctx) === checker).map(findEnclosingFunction);
        const acting = [checker, ...callers].find((fn) => fn && (fn === checker || hashesIn(fn) === 0) && usesBody(fn, ctx));
        if (!acting) return;
        const where = enclosingFunctionName(acting);
        ctx.report(
          update,
          `This signature covers only \`${names[0]}\`, not the request body${where ? ` that \`${where}\` acts on` : ""}. Whoever sees one signed request can send its signature again with a different body, for as long as the timestamp is accepted.`,
        );
      },
    };
  },
});
