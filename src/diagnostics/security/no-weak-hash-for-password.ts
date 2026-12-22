import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import {
  assignedName,
  enclosingFunctionName,
  findEnclosingFunction,
  getMethodName,
  getReceiverName,
  getStaticStringValue,
  staticMemberPath,
} from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";
import { collectDescendants } from "../../core/walk.ts";
import type { DiagnosticContext } from "../../core/types.ts";

/**
 * MD5/SHA-1 used in a password-storage context. Fast hashes are exactly wrong for
 * passwords — a commodity GPU does billions of guesses a second. Password hashing
 * wants a slow, salted, memory-hard KDF (argon2/scrypt/bcrypt). A fast hash for
 * an ETag or cache key is fine and not flagged (context-gated).
 *
 * The context is WHAT IS HASHED, or what the result is called — not whether a
 * password is mentioned somewhere in the same function. An S3 client computes
 * `Content-MD5` next to its credentials, and a profile handler returns
 * `emailMd5` next to `passwordAdded`; neither hashes a password. Two more names
 * mislead: `credentials.clientId` is a field of an object that happens to be called
 * credentials, and `const password = Buffer.concat([encryptionKey, salt])` is the
 * key-derivation step of OpenSSL's file format, whose parts say what it holds.
 *
 * ❌ function hashPassword(pw) { return crypto.createHash("md5").update(pw).digest("hex"); }
 * ✅ await argon2.hash(password);
 * ✅ function etagFor(body) { return crypto.createHash("md5").update(body).digest("hex"); }
 */

const WEAK_ALG_RE = /^(md5|md4|sha-?1)$/i;
const PASSWORD_RE = /(password|passwd|passphrase|pwd|credential)/i;

/** What `.update(…)` feeds this hash: chained on the call, or through its variable. */
const hashedInputs = (hash: AstNode, scope: AstNode): AstNode[] => {
  const member = hash.parent as AstNode | undefined;
  if (member?.type === "MemberExpression" && member.object === hash) {
    const call = member.parent as AstNode | undefined;
    return getMethodName(member) === "update" && call?.type === "CallExpression" ? (call.arguments as AstNode[]) : [];
  }
  const name = member?.type === "VariableDeclarator" && member.id?.type === "Identifier" ? String(member.id.name) : null;
  if (name === null) return [];
  return collectDescendants(
    scope,
    (n) => n.type === "CallExpression" && getMethodName(n) === "update" && getReceiverName(n) === name,
  ).flatMap((n) => n.arguments as AstNode[]);
};

const isSerialization = (n: AstNode): boolean => n.type === "CallExpression" && getMethodName(n) === "stringify";

/** `credentials` in `credentials.clientId`: the field says what is hashed, not its container. */
const isContainerOfNamedField = (n: AstNode): boolean =>
  /^\w*credentials?$/i.test(String(n.name)) && n.parent?.type === "MemberExpression" && n.parent.object === n && !n.parent.computed;

/** The bytes a `const` was assembled from: `const password = Buffer.concat([key, salt])`. */
const assembledFrom = (n: AstNode, ctx: DiagnosticContext): AstNode | null => {
  const init = constInitializer(ctx.scope.resolveIdentifier(n));
  return init?.type === "CallExpression" && staticMemberPath(init.callee) === "Buffer.concat" ? init : null;
};

/**
 * Does this expression carry a password? A name read directly, or through one
 * `const`. A serialized object (`JSON.stringify(sshConfig)`) is a cache key over
 * a whole config, and RFC 2617 digest auth (`user:realm:password`) mandates MD5.
 */
const carriesPassword = (expr: AstNode, ctx: DiagnosticContext, hops: number): boolean => {
  if (isSerialization(expr)) return false;
  const names = collectDescendants(
    expr,
    (n) => n.type === "Identifier" && !(n.parent?.type === "Property" && n.parent.key === n && !n.parent.shorthand),
    isSerialization,
    true,
  );
  if (names.some((n) => /realm/i.test(n.name))) return false;
  if (
    names.some((n) => {
      if (!PASSWORD_RE.test(n.name) || isContainerOfNamedField(n)) return false;
      const parts = hops > 0 ? assembledFrom(n, ctx) : null;
      return parts === null || carriesPassword(parts, ctx, hops - 1);
    })
  ) {
    return true;
  }
  if (hops === 0) return false;
  return names.some((n) => {
    const binding = ctx.scope.resolveIdentifier(n);
    return binding?.kind === "const" && !!binding.initNode && carriesPassword(binding.initNode, ctx, hops - 1);
  });
};

export const noWeakHashForPassword = defineDiagnostic({
  id: "no-weak-hash-for-password",
  title: "Weak hash (MD5/SHA-1) for password storage",
  severity: "error",
  category: "Security",
  tags: ["crypto", "secrets"],
  recommendation:
    "Use a slow, salted, memory-hard KDF for passwords: `argon2.hash(pw)`, `scrypt`, or `bcrypt`. MD5/SHA-1 are GPU-crackable at billions of guesses per second.",
  create: (ctx) => ({
    CallExpression: (node) => {
      if (getMethodName(node) !== "createHash") return;
      const algo = getStaticStringValue((node.arguments as AstNode[])[0]);
      if (!algo || !WEAK_ALG_RE.test(algo)) return;

      const scope = findEnclosingFunction(node) ?? ctx.program;
      const passwordContext =
        PASSWORD_RE.test(enclosingFunctionName(scope) ?? "") ||
        PASSWORD_RE.test(assignedName(node) ?? "") ||
        hashedInputs(node, scope).some((input) => carriesPassword(input, ctx, 1));
      if (!passwordContext) return;

      ctx.report(
        node,
        `\`createHash("${algo}")\` in a password context is GPU-crackable — use a slow KDF (argon2/scrypt/bcrypt) instead.`,
      );
    },
  }),
});
