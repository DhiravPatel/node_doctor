import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { importedName } from "../../core/import-source.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";
import { findAncestor, getCalleeName, isFunctionLike, staticMemberPath, unwrapChain } from "../../core/ast.ts";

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
 * Every one of the six guarded assignments in the corpus was that. An options object
 * (`ssl = { rejectUnauthorized: false }`) is silent only when the condition NAMES the
 * opt-in, because `isCloudUrl ? { rejectUnauthorized: false } : {}` turns
 * verification off for everyone in production.
 *
 * A raw `tls.connect({ rejectUnauthorized: false })` in a file that then reads the socket's
 * `authorized` checks the certificate by hand, which is how an inspector has to work.
 *
 * Fires when: verification is explicitly disabled. Stays silent otherwise.
 */

/** Does this run only when some condition holds, within its own function? */
const isConditional = (node: AstNode): boolean => {
  const branch = findAncestor(node, (n) => isFunctionLike(n) || ["IfStatement", "ConditionalExpression", "LogicalExpression", "SwitchCase"].includes(n.type));
  return branch !== null && !isFunctionLike(branch);
};

/** A setting that asks for unverified certificates: `allowUnauthorizedCerts`, `ignoreSSLIssues`. */
const ASKS_FOR_UNVERIFIED_RE =
  /unauthori[sz]ed|insecure|self_?signed|(?:ignore|skip|disable|bypass)_?(?:ssl|tls|cert|verif|https)/i;
/** A setting that asks for verification, so its negation is the opt-in. */
const ASKS_FOR_VERIFIED_RE = /^reject_?unauthori[sz]ed$|(?:verify|strict|validate)_?(?:ssl|tls|cert)|(?:ssl|tls|cert\w*)_?verif/i;

/** Is this reached only when an operator's setting asked for unverified certificates? */
const isOperatorOptIn = (node: AstNode): boolean => {
  let child = node;
  for (let parent = node.parent as AstNode | undefined; parent && !isFunctionLike(parent); child = parent, parent = parent.parent as AstNode | undefined) {
    const guarded =
      ((parent.type === "IfStatement" || parent.type === "ConditionalExpression") && parent.consequent === child) ||
      (parent.type === "LogicalExpression" && parent.operator === "&&" && parent.right === child);
    if (!guarded) continue;
    const test = (parent.type === "LogicalExpression" ? parent.left : parent.test) as AstNode;
    if (asksForUnverified(test, false)) return true;
  }
  return false;
};

/** Does this condition being true (or false, when `negated`) mean the opt-in was chosen? */
const asksForUnverified = (test: AstNode, negated: boolean): boolean => {
  const n = unwrapChain(test);
  if (!n) return false;
  if (n.type === "UnaryExpression" && n.operator === "!") return asksForUnverified(n.argument, !negated);
  if (n.type === "LogicalExpression") {
    // Every way through `a || b` must be an opt-in; either side of `a && b` will do.
    const either = (n.operator === "&&") !== negated;
    const left = asksForUnverified(n.left, negated);
    return either ? left || asksForUnverified(n.right, negated) : left && asksForUnverified(n.right, negated);
  }
  if (n.type === "BinaryExpression" && /^[!=]==?$/.test(n.operator)) {
    const literal = n.right?.type === "Literal" ? n.right.value : undefined;
    if (literal !== true && literal !== false && literal !== "true" && literal !== "false") return false;
    const flips = (String(literal) === "false") !== n.operator.startsWith("!");
    return asksForUnverified(n.left, negated !== flips);
  }
  const name = n.type === "Identifier" ? n.name : n.type === "MemberExpression" && !n.computed ? n.property?.name : null;
  if (typeof name !== "string") return false;
  if (ASKS_FOR_VERIFIED_RE.test(name)) return negated;
  return !negated && ASKS_FOR_UNVERIFIED_RE.test(name);
};

/**
 * `createClient({ tls: { rejectUnauthorized: false } })` from `@clickhouse/client`. Its
 * `tls` option is read for `ca_cert`, `cert` and `key` only, so the setting never reaches
 * the connection and certificates are still checked. Its `http_agent` is a real agent.
 */
const isIgnoredByClickHouse = (property: AstNode, { program, scope }: Pick<DiagnosticContext, "program" | "scope">): boolean => {
  const isTlsOption = (value: AstNode, hops = 3): boolean => {
    if (hops === 0) return false;
    let at = value;
    while (["ConditionalExpression", "LogicalExpression", "TSAsExpression", "TSSatisfiesExpression"].includes(at.parent?.type ?? "")) at = at.parent!;
    const option = at.parent;
    if (option?.type === "VariableDeclarator" && option.init === at && option.id?.type === "Identifier") {
      const binding = scope.resolveIdentifier(option.id);
      const uses = collectDescendants(program, (n) => n.type === "Identifier" && n !== option.id && n.name === option.id.name && scope.resolveIdentifier(n) === binding);
      const values = uses.filter((n) => !(n.parent?.type === "Property" && n.parent.key === n && n.parent.value !== n));
      return binding?.kind === "const" && values.length > 0 && values.every((n) => isTlsOption(n, hops - 1));
    }
    if (option?.type !== "Property" || option.value !== at || option.computed || (option.key?.name ?? option.key?.value) !== "tls") return false;
    const call = option.parent?.parent;
    if (call?.type !== "CallExpression" || call.arguments[0] !== option.parent) return false;
    const from = importedName(call.callee, scope);
    return from?.module === "@clickhouse/client" && from.name === "createClient";
  };
  return property.parent?.type === "ObjectExpression" && isTlsOption(property.parent);
};

/** `tls.connect({ rejectUnauthorized: false })` whose file reads `socket.authorized` itself. */
const isCheckedByHand = (property: AstNode, { program }: Pick<DiagnosticContext, "program">): boolean => {
  const call = property.parent?.parent;
  if (call?.type !== "CallExpression" || !/^(?:tls\.)?connect$/.test(getCalleeName(call) ?? "")) return false;
  return findDescendant(program, (n) => n.type === "MemberExpression" && !n.computed && /^(?:authorized|authorizationError)$/.test(n.property?.name)) !== null;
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
      if (node.value?.type === "Literal" && node.value.value === false && !isOperatorOptIn(node) && !isIgnoredByClickHouse(node, ctx) && !isCheckedByHand(node, ctx)) {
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
