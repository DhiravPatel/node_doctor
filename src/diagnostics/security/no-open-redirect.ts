import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import {
  getMethodName,
  rootObjectName,
  findEnclosingFunction,
  looksCallerControlled,
} from "../../core/ast.ts";
import { getCalleeName } from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";
import { writesTo } from "../../core/sql-text.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * `res.redirect(x)` (or `reply.redirect`/`ctx.redirect`) to a caller-controlled
 * URL with no validation in sight. An open redirect turns your trusted domain
 * into a launch pad: `/login?next=https://evil.example` bounces the user to an
 * attacker site after auth, and OAuth/callback flows can leak tokens.
 *
 * We only fire when the target is caller-controlled AND the enclosing handler
 * contains no allowlist / `startsWith` / `URL`-origin check.
 *
 * ❌ app.get("/go", (req, res) => res.redirect(req.query.url));
 * ✅ res.redirect("/dashboard"); // fixed path
 * ✅ if (ALLOW.includes(target)) res.redirect(target); // validated against allowlist
 */

// Terminal-response receivers that own a `.redirect(url)`.
const REDIRECT_RECEIVERS = new Set(["res", "reply", "ctx", "response"]);

// Validation shapes that, if present in the handler, mean the dev is checking.
const GUARD_METHODS = new Set([
  "startsWith",
  "includes",
  "some",
  "every",
  "has",
  "indexOf",
  "test",
  "match",
]);

/** Does the enclosing function apply any URL/allowlist validation? */
const hasValidationGuard = (fn: AstNode): boolean =>
  findDescendant(fn, (n) => {
    if (n.type === "NewExpression" && getCalleeName(n) === "URL") return true;
    if (n.type === "CallExpression") {
      const m = getMethodName(n);
      if (m && GUARD_METHODS.has(m)) return true;
    }
    return false;
  }) !== null;

/**
 * Does this URL expression FIX its destination before any interpolation?
 *
 * An open redirect needs the caller to be able to change WHERE the browser goes.
 * A template literal whose first quasi already spells out an absolute origin plus
 * a path — `` `https://accounts.google.com/o/oauth2/v2/auth?${params}` `` — has a
 * host and path that no interpolation can reach: everything dynamic lands in the
 * query or fragment. The browser goes to Google either way.
 *
 * This was a live false positive at `error` severity, on the OAuth start handler
 * of a real API, and it is worth being precise about why the taint check alone
 * could not save it. The interpolated `state` was
 * `crypto.randomBytes(32).toString("hex")` — about as far from caller data as a
 * value gets. It looked tainted only because taint is file-global: the OTHER
 * exported handler in the same file destructures a `state` from `request.query`,
 * and the two locals share a name. Shape is decidable where that provenance is
 * not, so the rule now asks the question it should always have asked.
 *
 * Three shapes leave the caller no room, written as a template or with `+`:
 *   - `https://host/path...`  an absolute origin followed by at least one
 *     separator. Without it, `https://good.com` + `.evil.com` moves the host.
 *   - `/path...` a site-root-relative path whose second character is not `/`,
 *     so it cannot be read as a protocol-relative `//evil.com` URL.
 *   - a base the caller does not control, then `/`, `?` or `#`:
 *     `` `${getSafeRedirectUrl(x) ?? "/apps"}?error=${e}` ``, `` `${WEB_URL}/done` ``.
 */
const REDIRECT_DESTINATION_FIXED = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/?#]+[/?#]|\/[^/\\]|\0[^/?#]*[/?#])/i;

/** Stands for an interpolated value the caller does not control. */
const TRUSTED_PIECE = "\0";

const isConcat = (n: AstNode): boolean => n.type === "BinaryExpression" && n.operator === "+";

/** The pieces of a template or `+` chain, in order: literal text or an expression. */
const urlPieces = (n: AstNode): (string | AstNode)[] => {
  if (n.type === "Literal") return [String(n.value ?? "")];
  if (isConcat(n)) return [...urlPieces(n.left), ...urlPieces(n.right)];
  if (n.type !== "TemplateLiteral") return [n];
  return (n.quasis as AstNode[]).flatMap((q, i) => {
    const expression = (n.expressions as AstNode[])[i];
    return [String(q.value?.cooked ?? q.value?.raw ?? ""), ...(expression ? urlPieces(expression) : [])];
  });
};

/**
 * A call whose name says it VALIDATES the destination — `getSafeRedirectUrl`,
 * `sanitizeRedirect`, `validateReturnTo`, `toAllowlistedUrl`. Measured: cal.com
 * routes every OAuth callback's `returnTo` through `getSafeRedirectUrl(…)`, and
 * each one was reported at error severity as an open redirect.
 */
const SANITIZER_RE = /safe|saniti[sz]|validat|allow(?:ed|list)|whitelist|trusted/i;

const isSanitizerCall = (n: AstNode): boolean => {
  if (n.type !== "CallExpression") return false;
  const name = getMethodName(n) ?? getCalleeName(n);
  return !!name && SANITIZER_RE.test(name.split(".").pop()!);
};

/**
 * `await stripe.checkout.sessions.create(…)`, `await prisma.payment.findFirst(…)`:
 * the caller's input chose WHICH record, not what it says. The record's own `url`
 * was written by the payment provider or stored earlier.
 */
const RECORD_METHOD_RE = /^(?:create|retrieve|find(?:One|First|Unique|ById)?(?:OrThrow|OrFail)?)$/;

const isFieldOfFetchedRecord = (n: AstNode, ctx: DiagnosticContext): boolean => {
  let root = n;
  while (root.type === "MemberExpression" || root.type === "ChainExpression" || root.type === "TSNonNullExpression") {
    root = (root.type === "MemberExpression" ? root.object : root.expression) as AstNode;
  }
  if (root === n) return false;
  const init = constInitializer(ctx.scope.resolveIdentifier(root));
  const call = init?.type === "AwaitExpression" ? (init.argument as AstNode) : null;
  return (
    call?.type === "CallExpression" &&
    call.callee?.type === "MemberExpression" &&
    RECORD_METHOD_RE.test(getMethodName(call) ?? "")
  );
};

/** Everything a `let` or `var` is ever given, or null when one of those is not a plain expression. */
const plainValues = (id: AstNode, ctx: DiagnosticContext): AstNode[] | null => {
  const binding = ctx.scope.resolveIdentifier(id);
  if (binding?.kind !== "let" && binding?.kind !== "var") return null;
  const writes = writesTo(binding, ctx);
  const isPlain = (w: AstNode): boolean =>
    (w.parent?.type === "VariableDeclarator" && w.parent.init === w) ||
    (w.parent?.type === "AssignmentExpression" && w.parent.operator === "=" && w.parent.right === w && w.parent.left.type === "Identifier");
  return writes.length > 0 && writes.every(isPlain) ? writes : null;
};

/**
 * Can the caller steer this destination? Branches of `??`/`||`/`?:` are judged
 * separately, and a `const` is followed to its initializer, so
 * `getSafeRedirectUrl(state.returnTo) ?? getInstalledAppPath(config)` and
 * `const back = \`/admin/credentials/${id}\`` are both recognized as safe.
 */
export const isSteerable = (n: AstNode | null | undefined, ctx: DiagnosticContext, hops: number): boolean => {
  if (!n) return false;
  if (n.type === "ParenthesizedExpression") return isSteerable(n.expression, ctx, hops);
  if (isSanitizerCall(n) || isFieldOfFetchedRecord(n, ctx)) return false;
  if (n.type === "Literal") return false;
  if (n.type === "TemplateLiteral" || isConcat(n)) {
    // Read left to right until the destination is settled; what follows cannot move it.
    let prefix = "";
    for (const piece of urlPieces(n)) {
      if (typeof piece !== "string" && isSteerable(piece, ctx, hops)) return true;
      prefix += typeof piece === "string" ? piece : TRUSTED_PIECE;
      if (REDIRECT_DESTINATION_FIXED.test(prefix)) return false;
    }
    return false;
  }
  if (n.type === "LogicalExpression") return isSteerable(n.left, ctx, hops) || isSteerable(n.right, ctx, hops);
  if (n.type === "ConditionalExpression") return isSteerable(n.consequent, ctx, hops) || isSteerable(n.alternate, ctx, hops);
  if (n.type === "Identifier" && hops > 0) {
    const init = constInitializer(ctx.scope.resolveIdentifier(n));
    if (init) return isSteerable(init, ctx, hops - 1);
    const assigned = plainValues(n, ctx);
    if (assigned) return assigned.some((value) => isSteerable(value, ctx, hops - 1));
  }
  return looksCallerControlled(n, ctx.taintedBindings);
};

export const noOpenRedirect = defineDiagnostic({
  id: "no-open-redirect",
  title: "Redirect to a caller-controlled URL",
  severity: "error",
  category: "Security",
  tags: ["injection"],
  recommendation:
    "Redirect only to a fixed allowlist of paths or origins: compare the target against a known-good set, or resolve it and assert `new URL(target).origin` is one you trust before calling redirect.",
  create: (ctx) => ({
    CallExpression: (node) => {
      if (getMethodName(node) !== "redirect") return;
      const receiver = rootObjectName(node.callee);
      if (!receiver || !REDIRECT_RECEIVERS.has(receiver)) return;

      const args = (node.arguments as AstNode[]) ?? [];
      if (args.length === 0) return;
      // Express allows `redirect([status,] url)` — the URL is the last argument.
      const url = args[args.length - 1];
      // A destination the caller cannot move is not a redirect vulnerability,
      // whatever the taint set says about the values interpolated after it.
      if (!isSteerable(url, ctx, 3)) return;

      const fn = findEnclosingFunction(node);
      if (fn && hasValidationGuard(fn)) return; // dev is validating — back off

      ctx.report(
        url,
        "Redirecting to a caller-controlled URL with no allowlist check — this is an open redirect (phishing / token leakage).",
      );
    },
  }),
});
