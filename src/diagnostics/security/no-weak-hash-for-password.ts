import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { isDbReceiver } from "../../core/db-receiver.ts";
import {
  assignedName,
  findAncestor,
  isFunctionLike,
  enclosingFunctionName,
  findEnclosingFunction,
  getMethodName,
  getReceiverName,
  getStaticStringValue,
  staticMemberPath,
} from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";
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
 *
 * One round of SHA-256 or SHA-512 is as fast to guess as MD5, but is also a proper step
 * before bcrypt or in a payment gateway's request. It is reported only when the code
 * shows the digest IS the stored password: compared with, or written to, a record's
 * password field.
 * ❌ const digest = (s) => crypto.createHash("sha1").update(s).digest("hex"); … digest(password)
 * ❌ if (user.password !== crypto.createHash("sha256").update(password).digest("hex")) …
 * ✅ await bcrypt.compare(crypto.createHash("sha256").update(password).digest("base64"), user.hash);
 * ✅ function etagFor(body) { return crypto.createHash("md5").update(body).digest("hex"); }
 */

const WEAK_ALG_RE = /^(md5|md4|sha-?1)$/i;
/** Have I Been Pwned is asked by SHA-1 prefix; its protocol leaves no choice. */
const BREACH_LOOKUP_RE = /pwnedpasswords\.com|haveibeenpwned\.com/i;
const FAST_SHA2_RE = /^sha-?(?:224|256|384|512)$/i;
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

/**
 * `md5(email + process.env.ENCRYPTION_KEY)`: the input holds a secret nobody can guess, so
 * a fast hash is no help to an attacker, whatever the result is called.
 */
const isKeyedByServerSecret = (input: AstNode): boolean =>
  findDescendant(input, (n) => n.type === "MemberExpression" && /^process\.env\.\w*(?:SECRET|KEY)/.test(staticMemberPath(n) ?? "")) !== null;

/** The same, in a function whose name mentions passwords: every other part must say what it is, as `user.email` does. */
const isNamedAndKeyed = (input: AstNode): boolean =>
  isKeyedByServerSecret(input) && findDescendant(input, (n) => n.type === "Identifier" && n.parent?.type !== "MemberExpression") === null;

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
      // Asked at zero hops too: `hash1`, one hop away, is built from the same variable.
      const parts = hops >= 0 ? assembledFrom(n, ctx) : null;
      return parts === null || carriesPassword(parts, ctx, Math.min(hops, 0) - 1);
    })
  ) {
    return true;
  }
  if (hops <= 0) return false;
  return names.some((n) => {
    const binding = ctx.scope.resolveIdentifier(n);
    return binding?.kind === "const" && !!binding.initNode && carriesPassword(binding.initNode, ctx, hops - 1);
  });
};

/** The finished digest: `createHash(a).update(x).digest("hex").toUpperCase()`. */
const wholeChain = (hash: AstNode): AstNode => {
  let at = hash;
  while (at.parent?.type === "MemberExpression" && at.parent.object === at && at.parent.parent?.type === "CallExpression" && at.parent.parent.callee === at.parent) {
    at = at.parent.parent as AstNode;
  }
  return at;
};

const STORED_PASSWORD_RE = /^(?:user_?)?(?:password|passwd|pwd|pass)_?(?:hash|digest)?$|^hashed_?password$/i;
const WRITES_A_ROW = new Set(["create", "createMany", "insert", "insertMany", "insertOne", "update", "updateOne", "updateMany", "upsert", "findOneAndUpdate", "findByIdAndUpdate", "save"]);
const EQUALITY = new Set(["===", "!==", "==", "!="]);

/** Is this digest compared with, or written to, the password column of a record? */
const isStoredAsPassword = (digest: AstNode, ctx: DiagnosticContext, hops = 1): boolean => {
  const parent = digest.parent as AstNode | null | undefined;
  if (parent?.type === "BinaryExpression" && EQUALITY.has(parent.operator)) {
    const other = (parent.left === digest ? parent.right : parent.left) as AstNode;
    return other.type === "MemberExpression" && !other.computed && STORED_PASSWORD_RE.test(String(other.property?.name));
  }
  if (parent?.type === "Property" && parent.value === digest && !parent.computed) {
    if (!STORED_PASSWORD_RE.test(String(parent.key?.name ?? parent.key?.value))) return false;
    const call = findAncestor(parent, (n) => !["ObjectExpression", "Property", "ArrayExpression"].includes(n.type));
    // `{ headers: { password: sha256(p) } }` goes to a client; only a database keeps it.
    return call?.type === "CallExpression" && WRITES_A_ROW.has(getMethodName(call) ?? "") && isDbReceiver(getReceiverName(call) ?? "");
  }
  if (hops === 0 || parent?.type !== "VariableDeclarator" || parent.init !== digest || parent.id?.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(parent.id);
  const scope = findEnclosingFunction(parent) ?? ctx.program;
  return collectDescendants(scope, (n) => n.type === "Identifier" && n !== parent.id && n.name === binding?.name).some(
    (n) => ctx.scope.resolveIdentifier(n) === binding && isStoredAsPassword(n, ctx, hops - 1),
  );
};

/**
 * Calls in this file that hand a password to the parameter being hashed here:
 * `cakephpHash(password, null, true)`, for a function that hashes its `string`.
 */
const passwordCallers = (hash: AstNode, fn: AstNode, ctx: DiagnosticContext): AstNode[] => {
  const id = fn.type === "FunctionDeclaration" ? fn.id : fn.parent?.type === "VariableDeclarator" ? fn.parent.id : null;
  if (id?.type !== "Identifier" || !returnsDigest(hash, fn)) return [];
  const params = (fn.params as AstNode[]).map((p) => (p.type === "AssignmentPattern" ? p.left : p) as AstNode);
  const hashed = new Set(
    hashedInputs(hash, fn).flatMap((input) =>
      collectDescendants(input, (n) => n.type === "Identifier" && !(n.parent?.type === "MemberExpression" && n.parent.property === n && !n.parent.computed), isFunctionLike, true).map((n) => {
        const binding = ctx.scope.resolveIdentifier(n);
        return binding?.kind === "param" ? params.indexOf(binding.declNode) : -1;
      }),
    ),
  );
  const self = ctx.scope.resolveIdentifier(id);
  return collectDescendants(
    ctx.program,
    (n) =>
      n.type === "CallExpression" &&
      n.callee?.type === "Identifier" &&
      n.callee.name === id.name &&
      (n.arguments as AstNode[]).some((arg, i) => hashed.has(i) && carriesPassword(arg, ctx, 0)) &&
      ctx.scope.resolveIdentifier(n.callee) === self,
  );
};

const returnsDigest = (hash: AstNode, fn: AstNode): boolean => {
  const digest = wholeChain(hash);
  return digest === fn.body || (digest.parent?.type === "ReturnStatement" && findEnclosingFunction(digest) === fn);
};

/** `for (i < 10000) h = sha512(h)`: repeating a fast hash is how a slow one is made. */
const isRepeated = (hash: AstNode, fn: AstNode): boolean =>
  findAncestor(hash, (n) => n === fn || /^(?:For|While|DoWhile)\w*Statement$/.test(n.type)) !== fn;

export const noWeakHashForPassword = defineDiagnostic({
  id: "no-weak-hash-for-password",
  title: "Fast hash (MD5, SHA-1, SHA-256) for password storage",
  severity: "error",
  category: "Security",
  tags: ["crypto", "secrets"],
  recommendation:
    "Use a slow, salted, memory-hard KDF for passwords: `argon2.hash(pw)`, `scrypt`, or `bcrypt`. A single round of MD5, SHA-1 or SHA-2 can be guessed billions of times per second on one GPU, with or without a fixed salt. Re-hash each user's password at their next login.",
  create: (ctx) => {
    /** A helper with one branch per algorithm is one mistake, not three. */
    const reported = new Set<AstNode>();
    const isBreachLookup = BREACH_LOOKUP_RE.test(ctx.sourceText);
    return {
      CallExpression: (node) => {
        if (isBreachLookup || getMethodName(node) !== "createHash") return;
        const algo = getStaticStringValue((node.arguments as AstNode[])[0]);
        const weak = !!algo && WEAK_ALG_RE.test(algo);
        if (!algo || !(weak || FAST_SHA2_RE.test(algo))) return;

        const scope = findEnclosingFunction(node) ?? ctx.program;
        const hashesPassword = (): boolean => hashedInputs(node, scope).some((input) => carriesPassword(input, ctx, 1));

        if (weak && ((PASSWORD_RE.test(enclosingFunctionName(scope) ?? "") && !hashedInputs(node, scope).some(isNamedAndKeyed)) || (PASSWORD_RE.test(assignedName(node) ?? "") && !hashedInputs(node, scope).some(isKeyedByServerSecret)) || hashesPassword())) {
          ctx.report(node, `\`createHash("${algo}")\` in a password context is GPU-crackable — use a slow KDF (argon2/scrypt/bcrypt) instead.`);
          return;
        }
        if (!weak && isRepeated(node, scope)) return;
        if (!weak && hashesPassword() && isStoredAsPassword(wholeChain(node), ctx)) {
          ctx.report(node, `The stored password is one round of ${algo}, which a GPU can guess billions of times per second. Use a slow password hash: argon2, scrypt or bcrypt.`);
          return;
        }
        if (reported.has(scope) || scope === ctx.program) return;
        const callers = passwordCallers(node, scope, ctx);
        const proof = weak ? callers[0] : callers.find((call) => isStoredAsPassword(call, ctx));
        if (!proof) return;
        reported.add(scope);
        const line = ctx.sourceText.slice(0, Number(proof.start)).split("\n").length;
        ctx.report(node, `Line ${line} passes a password to this function, which runs one round of a fast hash over it (${algo}). A GPU can guess that billions of times per second. Use a slow password hash: argon2, scrypt or bcrypt.`);
      },
    };
  },
});
