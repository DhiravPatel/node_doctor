import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getMethodName, staticMemberPath, unwrapChain } from "../../core/ast.ts";
import { fixedText } from "../../core/fixed-text.ts";
import { constInitializer } from "../../core/scope.ts";
import type { ScopeResolver } from "../../core/scope.ts";
import { envSecretFallback, isWorkingFallback } from "./secret-in-env-fallback.ts";
import {
  SECRET_NAME_RE,
  KEY_PREFIX_RE,
  PLACEHOLDER_RE,
  looksSecretLike,
  looksLikeIdentifier,
  looksLikeStandIn,
  isReferenceName,
  looksGeneratedCredential,
  looksLikeKeyPath,
  valueNamesItsBinding,
  announcesFakeKey,
} from "../../core/secret-patterns.ts";
import { classifyFileContext } from "../../core/file-context.ts";

/**
 * A credential embedded as a string literal in source. Committed secrets live
 * forever in git history, ship in every clone, and cannot be rotated without a
 * code change. This diagnostic fires two ways: a literal whose *name* is secret-shaped
 * (password, apiKey, private key, …), or a literal whose *shape* matches a known
 * provider key prefix (`sk_live_`, `AKIA`, `ghp_`, `xoxb-`, `AIza`, PEM blocks).
 *
 * ❌ const apiKey = "a1b2c3d4e5f6g7h8i9j0";
 * ❌ const key = "sk_live_51H8x…";
 * ✅ const apiKey = process.env.API_KEY;
 * ✅ const apiKey = "changeme";           // obvious placeholder
 *
 * Stays silent for: placeholders, strings under 8 chars, `process.env` reads,
 * and dictionary-word values with no secret-like entropy. Also silent, by
 * corpus measurement (72 projects, ~64k files: 2,289 findings before these
 * exemptions, 146 after, every hand-confirmed real credential kept):
 *  - identifier-shaped values (`'crm_integrations'`, `'aiml.access_token'`,
 *    `'#cancel_password'`, `'same-origin'`) — names, not key material;
 *  - stand-ins: `'[REDACTED]'`, `'$account.access_token'`;
 *  - names that LOCATE a credential: `OAUTH_TOKEN_URL`, `CRON_SECRET_HEADER`,
 *    `CLIENT_SECRET_ENV`, `TOKEN_KEY` (but `SECRET_KEY`/`API_KEY` still fire);
 *  - what every key STARTS with (`PREFIX_LEGACY_API_KEY = 'n8n_api_'`), and a
 *    namespaced label (`DYNAMIC_CREDENTIALS: 'feat:dynamicCredentials'`);
 *  - in a test file, hand-written fixtures (`'sk-first-1111'`,
 *    `'fake-access-token-12345'`). A generated-looking value in a test still
 *    fires: a real key pasted into a spec is a leak like any other.
 * The provider-prefix branch is unaffected by all of the above.
 *
 * A key handed to `jsonwebtoken`'s `sign`/`verify`, to `createCipheriv`/
 * `createDecipheriv` or to `createHmac` is judged by its USE instead:
 * `jwt.sign(claims, "secret")` really is signed with `secret`, so none of the
 * placeholder and entropy exemptions apply. That includes a key joined from
 * constants, one wrapped in `Buffer.from`, a hash or a KDF, and
 * `process.env.JWT_SECRET || "secret"`.
 */

/** Characters of key material required after a provider prefix before it is a credential. */
const MIN_KEY_MATERIAL = 8;

/**
 * The bare `sk-` prefix (OpenAI `sk-…`/`sk-proj-…`, Anthropic `sk-ant-…`) is
 * generic enough that 8 characters of "material" matched hand-written fixtures:
 * all 87 provider-prefix findings in the corpus were `sk-first-1111`,
 * `sk-secret-9876` and the like. Real keys of that family carry 40+ characters,
 * so 20 keeps every one of them while dropping the fixtures. The underscore
 * prefixes (`sk_live_`, `sk_test_`, `rk_live_`) are Stripe's and keep the floor.
 */
const MIN_DASH_SK_MATERIAL = 20;

const keyMaterialLength = (value: string, prefix: string): number =>
  prefix.startsWith("sk-") ? value.length - "sk-".length : value.length - prefix.length;

const minMaterialFor = (prefix: string): number => (prefix.startsWith("sk-") ? MIN_DASH_SK_MATERIAL : MIN_KEY_MATERIAL);

/** `n8n_api_`: words, then the separator the key material would follow. */
const BARE_PREFIX_RE = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*[_-]$/;
/** `feat:dynamicCredentials`: letters only on both sides, so no key material. */
const NAMESPACED_LABEL_RE = /^[a-z]+:[a-z]+(?:[A-Z][a-z]+)*$/;

/** `(?<name>…)`, `\d+`: a regular expression, as in a table of `{ token: "(?:abc)", desc }`. */
const REGEX_SOURCE_RE = /^\(\?(?:[:=!]|<)|\\[dwsbDWSB1-9]/;

/** The binding name a string literal is assigned to, via its parent context. */
const assignedName = (node: AstNode): string | null => {
  const parent = node.parent;
  if (!parent) return null;
  if (parent.type === "VariableDeclarator" && parent.init === node && parent.id?.type === "Identifier") {
    return parent.id.name;
  }
  if (parent.type === "AssignmentExpression" && parent.right === node) {
    const path = staticMemberPath(parent.left);
    return path ? path.split(".").pop()! : null;
  }
  if (parent.type === "Property" && parent.value === node && !parent.computed) {
    const key = parent.key;
    if (key?.type === "Identifier") return key.name;
    if (key?.type === "Literal" && typeof key.value === "string") return key.value;
  }
  return null;
};

/** What is wrong with this string literal, or null. */
const literalProblem = (node: AstNode, isTestFile: boolean): string | null => {
  if (node.type !== "Literal" || typeof node.value !== "string") return null;
  const value = node.value;
  if (value.length < 8) return null;

  // A known provider key shape is unambiguous — fire regardless of name, but
  // only when actual key material follows the prefix. A bare `"sk_live_"`
  // constant is what a *detector* is built from, not a credential.
  if (looksLikeStandIn(value)) return null;
  const prefix = KEY_PREFIX_RE.exec(value);
  if (prefix && keyMaterialLength(value, prefix[0]) >= minMaterialFor(prefix[0])) {
    if (isTestFile && announcesFakeKey(value)) return null;
    return "A credential with a recognizable provider key prefix is hardcoded in source — move it to the environment or a secret manager.";
  }

  if (PLACEHOLDER_RE.test(value)) return null;
  // A real credential token is a single contiguous string — interior whitespace
  // means natural-language prose (a UI label, a help message, a description)
  // that merely sits in a secret-shaped field, not a secret. `credentials =
  // "See the wiki for setup"` is not a leak. (Provider-key shapes, handled
  // above, never contain spaces, so this cannot mask them.)
  if (/\s/.test(value.trim())) return null;
  if (!looksSecretLike(value)) return null;
  if (looksLikeIdentifier(value) || looksLikeKeyPath(value)) return null;

  const name = assignedName(node);
  if (!name || !SECRET_NAME_RE.test(name)) return null;
  if (!/pass|pwd/i.test(name) && (BARE_PREFIX_RE.test(value) || NAMESPACED_LABEL_RE.test(value) || REGEX_SOURCE_RE.test(value))) return null;
  if (isReferenceName(name) || valueNamesItsBinding(name, value)) return null;
  // `AZURE_CREDENTIALS = 'azureAiSearchApi'`: a camelCase word names a
  // credential TYPE. Only a password binding holds a word as its value.
  if (/^[a-z]+(?:[A-Z][a-z]+)+$/.test(value) && !/pass|pwd/i.test(name)) return null;
  if (isTestFile && !looksGeneratedCredential(value)) return null;
  return `A secret-shaped binding (\`${name}\`) is assigned a hardcoded string literal — load it from the environment or a secret manager instead.`;
};

/** Is this `jsonwebtoken`'s `sign` or `verify`, under whatever name it was imported? */
const jsonwebtokenCall = (node: AstNode, scope: ScopeResolver): "sign" | "verify" | null => {
  const callee = unwrapChain(node.callee as AstNode);
  const object = callee?.type === "MemberExpression" && !callee.computed ? unwrapChain(callee.object) : callee;
  if (object?.type !== "Identifier") return null;
  const binding = scope.resolveIdentifier(object);
  const decl = binding?.declNode;
  if (!binding || !decl) return null;

  let imported: string | null = null; // null: the whole module
  if (binding.kind === "import") {
    if (decl.parent?.source?.value !== "jsonwebtoken") return null;
    if (decl.type === "ImportSpecifier") imported = decl.imported?.name ?? null;
    if (imported === "default") imported = null;
  } else {
    const init = binding.initNode;
    if (init?.type !== "CallExpression" || init.callee?.name !== "require" || init.arguments[0]?.value !== "jsonwebtoken") return null;
    if (decl.parent?.type === "Property") imported = decl.parent.key?.name ?? null;
  }
  const method = object === callee ? imported : imported === null ? callee?.property?.name : null;
  return method === "sign" || method === "verify" ? method : null;
};

const PUBLIC_PEM_RE = /^\s*-----BEGIN (?:[A-Z]+ )*(?:PUBLIC KEY|CERTIFICATE)-----/;

/** HMAC keys a public protocol fixes; the secret is what they are applied to. */
const PROTOCOL_HMAC_KEYS = new Set(["WebAppData", "Bitcoin seed", "ed25519 seed", "Nist256p1 seed"]);

interface KeyUse {
  key: AstNode;
  does: string;
  lets: string;
  /** Report a key shared by several calls once. */
  once: boolean;
}

/** The argument this call uses as a signing or encryption key. */
const keyUse = (node: AstNode, scope: ScopeResolver): KeyUse | null => {
  const key = (node.arguments as AstNode[])[1];
  if (!key) return null;
  const method = getMethodName(node);
  if (method === "createCipheriv" || method === "createDecipheriv") {
    return { key, does: method === "createCipheriv" ? "encrypts" : "decrypts", lets: "decrypt everything it protects", once: true };
  }
  if (method === "createHmac") return { key, does: "signs or checks an HMAC", lets: "forge a valid signature", once: true };
  const call = jsonwebtokenCall(node, scope);
  return call && { key, does: call === "sign" ? "signs a JWT" : "verifies a JWT", lets: "mint a token for any user", once: false };
};

const KDF_CALLS = new Set(["scryptSync", "pbkdf2Sync"]);
/** Methods that hand back (part of) what they were called on. */
const PASSES_THROUGH = new Set(["slice", "subarray", "substring", "digest", "toString"]);

/**
 * Where a key's text comes from, through the steps that only change its form:
 * a `const`, `Buffer.from(…)`, a hash, or a KDF. None of them adds a secret.
 */
const keyMaterial = (key: AstNode, scope: ScopeResolver): AstNode => {
  let node = unwrapChain(key) ?? key;
  for (let hops = 0; hops < 8; hops++) {
    let next: AstNode | null | undefined = null;
    if (node.type === "Identifier") next = constInitializer(scope.resolveIdentifier(node));
    else if (node.type === "CallExpression") {
      const method = getMethodName(node) ?? "";
      const receiver = node.callee?.type === "MemberExpression" ? (node.callee.object as AstNode) : null;
      const first = (node.arguments as AstNode[])[0];
      if (staticMemberPath(node.callee) === "Buffer.from" || KDF_CALLS.has(method)) next = first;
      else if (method === "update" && receiver && getMethodName(receiver) === "createHash") next = first;
      else if (PASSES_THROUGH.has(method)) next = receiver;
    }
    if (!next) break;
    node = unwrapChain(next) ?? next;
  }
  return node;
};

/** `@ApiProperty({ example: { clientSecret: "…" } })`: text shown in the API docs. */
const isApiDocExample = (node: AstNode): boolean => {
  let inExample = false;
  for (let n = node.parent as AstNode | undefined; n; n = n.parent as AstNode | undefined) {
    if (n.type === "Property" && !n.computed && /^examples?$/.test(String(n.key?.name ?? n.key?.value))) inExample = true;
    if (n.type === "Decorator") return inExample;
  }
  return false;
};

export const noHardcodedSecretLiteral = defineDiagnostic({
  id: "no-hardcoded-secret-literal",
  title: "Hardcoded credential literal",
  severity: "error",
  category: "Security",
  tags: ["secrets"],
  recommendation:
    "Load secrets from the environment (`process.env.X`) or a secret manager (AWS Secrets Manager, Vault). Never commit a credential — it lives forever in git history and cannot be rotated without a code change.",
  create: (ctx) => {
    const isTestFile = classifyFileContext(ctx.normalizedFilePath, ctx.sourceText) === "test";
    const judged = new Set<AstNode>();
    return {
      Literal: (node) => {
        const message = literalProblem(node, isTestFile);
        if (message && !isApiDocExample(node)) ctx.report(node, message);
      },

      // A spec signs with a made-up key on purpose, so only shipped code is judged.
      CallExpression: (node) => {
        if (isTestFile) return;
        const use = keyUse(node, ctx.scope);
        if (!use) return;
        const source = keyMaterial(use.key, ctx.scope);
        // `encrypt` and `decrypt` share one key: one thing to fix, one finding.
        if (use.once && judged.has(source)) return;
        judged.add(source);

        const fallback = envSecretFallback(source);
        if (fallback && fallback.value !== "") {
          // `secret-in-env-fallback` already reports the ones that look like real keys.
          if (isWorkingFallback(fallback.value)) return;
          ctx.report(use.key, `This ${use.does} with \`process.env.${fallback.name}\`, falling back to a key written in source. When the variable is missing nothing fails, and anyone who reads the repository can ${use.lets}. Fail at startup instead.`);
          return;
        }

        const text = fixedText(source, ctx.scope);
        // A public key or certificate is meant to be read.
        if (!text || PUBLIC_PEM_RE.test(text) || PROTOCOL_HMAC_KEYS.has(text)) return;
        if (literalProblem(source, isTestFile)) return; // already reported where it is written
        ctx.report(use.key, `This ${use.does} with a key written in source. Whoever can read the repository can ${use.lets}, however weak or placeholder-like the key looks. Load it from the environment and fail at startup when it is missing.`);
      },
    };
  },
});
