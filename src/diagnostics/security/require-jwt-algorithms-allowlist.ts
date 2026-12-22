import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getCalleeName, getMethodName, getReceiverName, getObjectProperty, unwrapChain } from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";

/**
 * `jwt.verify(token, key)` called without an `algorithms` allowlist. The library
 * then guesses the algorithms from the shape of the key, and a public key it does
 * not recognise as one becomes an HMAC secret: anyone holding that public key
 * signs an `HS256` token with it and the token verifies.
 *
 * MEASURED against jsonwebtoken 8.5.1 and 9.0.2, with forged tokens. A public key
 * without its PEM header: ACCEPTED. A shared secret: `none` and `RS256` tokens are
 * both rejected, because only HS256/384/512 are allowed for a secret. There is no
 * public key to confuse it with, so a key that is plainly a shared secret is not
 * reported. Every one of the 22 corpus findings was such a secret.
 *
 * Only fires for a `jwt`/`jsonwebtoken`-shaped receiver so unrelated `.verify`
 * methods (argon2.verify, crypto.verify) are never touched.
 *
 * ❌ jwt.verify(token, publicKey);
 * ❌ jwt.verify(token, key, { issuer: "me" });   // no algorithms
 * ✅ jwt.verify(token, publicKey, { algorithms: ["RS256"] });
 * ✅ jwt.verify(token, process.env.JWT_SECRET);  // a shared secret: HMAC only
 */

const JWT_RECEIVER_RE = /(^|\.)(jwt|jsonwebtoken)$/i;

const SECRET_NAME_RE = /secret/i;
const PUBLIC_NAME_RE = /public|cert|pem|jwks?|rsa/i;

/** `jwtSecret`, `config.jwt.secret`, `process.env.JWT_SECRET || "dev"`, `String(secret)`. */
const isSharedSecret = (raw: AstNode | null | undefined, ctx: DiagnosticContext, hops = 2): boolean => {
  const node = unwrapChain(raw);
  if (!node) return false;
  switch (node.type) {
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "ParenthesizedExpression":
      return isSharedSecret(node.expression, ctx, hops);
    case "LogicalExpression":
      return isSharedSecret(node.left, ctx, hops) && isSharedSecret(node.right, ctx, hops);
    case "Literal":
      return typeof node.value === "string" && !/BEGIN|^MII/.test(node.value);
    case "CallExpression":
      return getCalleeName(node) === "String" && isSharedSecret((node.arguments as AstNode[])[0], ctx, hops);
    case "MemberExpression": {
      const name = String(node.property?.name ?? node.property?.value ?? "");
      return SECRET_NAME_RE.test(name) && !PUBLIC_NAME_RE.test(name.replace(/jwt/i, ""));
    }
    case "Identifier": {
      if (SECRET_NAME_RE.test(node.name) && !PUBLIC_NAME_RE.test(node.name.replace(/jwt/i, ""))) return true;
      const init = hops > 0 ? constInitializer(ctx.scope.resolveIdentifier(node)) : null;
      return init !== null && isSharedSecret(init, ctx, hops - 1);
    }
    default:
      return false;
  }
};

export const requireJwtAlgorithmsAllowlist = defineDiagnostic({
  id: "require-jwt-algorithms-allowlist",
  title: "jwt.verify without an algorithms allowlist",
  severity: "warn",
  category: "Security",
  tags: ["auth", "crypto"],
  requires: ["jsonwebtoken"],
  recommendation:
    "Always pass an explicit allowlist, e.g. `jwt.verify(token, key, { algorithms: ['RS256'] })`. Without it the library guesses from the key, and a public key it does not recognise is used as an HMAC secret that anyone can sign with.",
  create: (ctx) => ({
    CallExpression: (node) => {
      if (getMethodName(node) !== "verify") return;
      const receiver = getReceiverName(node);
      if (!receiver || !JWT_RECEIVER_RE.test(receiver)) return;

      const args = (node.arguments as AstNode[]) ?? [];
      const options = args[2];
      if (isSharedSecret(args[1], ctx)) return;

      // No options object at all → no allowlist.
      if (!options) {
        ctx.report(node, "`jwt.verify` is called without an `algorithms` allowlist — if this is a public key the library does not recognise, tokens signed with that public key are accepted.");
        return;
      }

      // An options object that is a literal we can inspect: require `algorithms`.
      // If options is a variable/spread we cannot see, stay silent (precision).
      if (options.type === "ObjectExpression") {
        if (!getObjectProperty(options, "algorithms")) {
          ctx.report(node, "`jwt.verify` options omit the `algorithms` allowlist — pin the accepted algorithms to prevent algorithm confusion.");
        }
      }
    },
  }),
});
