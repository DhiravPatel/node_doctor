import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { findAncestor, isFunctionLike, staticMemberPath } from "../../core/ast.ts";

/**
 * TLS certificate verification turned off. `rejectUnauthorized: false` (on an
 * https/tls/agent options object) and `NODE_TLS_REJECT_UNAUTHORIZED = '0'` both
 * make the client accept ANY certificate — expired, self-signed, or an attacker's
 * — which silently defeats TLS and enables a man-in-the-middle to read and modify
 * every request.
 *
 * ❌ https.get(url, { rejectUnauthorized: false });
 * ❌ process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
 * ❌ https.globalAgent.options.rejectUnauthorized = false;       // every request in the process
 * ❌ request({ url, strictSSL: false });                         // the `request` library's name for it
 * ✅ https.get(url, { ca: fs.readFileSync("corp-ca.pem") });   // trust a real CA
 *
 * An assignment behind an `if` is an operator's opt-in (`if (credentials.allowUnauthorizedCerts)`),
 * the same choice as `rejectUnauthorized: !allowUnauthorizedCerts`, and is silent.
 * Every one of the six guarded assignments in the corpus was that.
 *
 * Fires when: verification is explicitly disabled. Stays silent otherwise.
 */

/** Does this run only when some condition holds, within its own function? */
const isConditional = (node: AstNode): boolean => {
  const branch = findAncestor(node, (n) => isFunctionLike(n) || ["IfStatement", "ConditionalExpression", "LogicalExpression", "SwitchCase"].includes(n.type));
  return branch !== null && !isFunctionLike(branch);
};

export const noDisabledTlsVerification = defineDiagnostic({
  id: "no-disabled-tls-verification",
  title: "TLS certificate verification disabled",
  severity: "error",
  category: "Security",
  tags: ["crypto", "network"],
  recommendation:
    "Keep verification on. If the peer uses a private CA, provide it via the `ca` option (`{ ca: fs.readFileSync('ca.pem') }`) instead of disabling verification. `rejectUnauthorized: false` accepts any certificate and enables man-in-the-middle.",
  create: (ctx) => ({
    Property: (node) => {
      if (node.computed) return;
      const key = node.key;
      const keyName = key?.type === "Identifier" ? key.name : key?.type === "Literal" ? key.value : null;
      if (keyName !== "rejectUnauthorized" && keyName !== "strictSSL") return;
      if (node.value?.type === "Literal" && node.value.value === false) {
        ctx.report(node, `\`${keyName}: false\` disables TLS certificate verification — the client will accept any certificate, enabling man-in-the-middle.`);
      }
    },

    AssignmentExpression: (node) => {
      if (
        node.left?.type === "MemberExpression" &&
        !node.left.computed &&
        node.left.property?.name === "rejectUnauthorized" &&
        node.right?.type === "Literal" &&
        node.right.value === false &&
        !isConditional(node)
      ) {
        ctx.report(node, "Setting `rejectUnauthorized = false` disables TLS certificate verification for everything that uses these options — any certificate is accepted, enabling man-in-the-middle.");
        return;
      }
      if (staticMemberPath(node.left) !== "process.env.NODE_TLS_REJECT_UNAUTHORIZED") return;
      const right = node.right;
      const disabled =
        right?.type === "Literal" && (right.value === "0" || right.value === 0);
      if (disabled) {
        ctx.report(node, "Setting `NODE_TLS_REJECT_UNAUTHORIZED = '0'` disables TLS verification process-wide — every HTTPS connection becomes vulnerable to man-in-the-middle.");
      }
    },
  }),
});
