import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { staticMemberPath } from "../../core/ast.ts";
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
    return {
      Literal: (node) => {
        if (typeof node.value !== "string") return;
        const value = node.value;
        if (value.length < 8) return;

        // A known provider key shape is unambiguous — fire regardless of name, but
        // only when actual key material follows the prefix. A bare `"sk_live_"`
        // constant is what a *detector* is built from, not a credential.
        if (looksLikeStandIn(value)) return;
        const prefix = KEY_PREFIX_RE.exec(value);
        if (prefix && keyMaterialLength(value, prefix[0]) >= minMaterialFor(prefix[0])) {
        if (isTestFile && announcesFakeKey(value)) return;
          ctx.report(node, "A credential with a recognizable provider key prefix is hardcoded in source — move it to the environment or a secret manager.");
          return;
        }

        if (PLACEHOLDER_RE.test(value)) return;
        // A real credential token is a single contiguous string — interior whitespace
        // means natural-language prose (a UI label, a help message, a description)
        // that merely sits in a secret-shaped field, not a secret. `credentials =
        // "See the wiki for setup"` is not a leak. (Provider-key shapes, handled
        // above, never contain spaces, so this cannot mask them.)
        if (/\s/.test(value.trim())) return;
        if (!looksSecretLike(value)) return;
        if (looksLikeIdentifier(value) || looksLikeKeyPath(value) || looksLikeStandIn(value)) return;

        const name = assignedName(node);
        if (name && SECRET_NAME_RE.test(name)) {
          if (!/pass|pwd/i.test(name) && (BARE_PREFIX_RE.test(value) || NAMESPACED_LABEL_RE.test(value))) return;
          if (isReferenceName(name) || valueNamesItsBinding(name, value)) return;
          // `AZURE_CREDENTIALS = 'azureAiSearchApi'`: a camelCase word names a
          // credential TYPE. Only a password binding holds a word as its value.
          if (/^[a-z]+(?:[A-Z][a-z]+)+$/.test(value) && !/pass|pwd/i.test(name)) return;
          if (isTestFile && !looksGeneratedCredential(value)) return;
          ctx.report(node, `A secret-shaped binding (\`${name}\`) is assigned a hardcoded string literal — load it from the environment or a secret manager instead.`);
        }
      },
    };
  },
});
