import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findAncestor, getMethodName, getStaticStringValue, isFunctionLike, REQUEST_ROOTS, staticMemberPath, unwrapChain } from "../../core/ast.ts";
import { findDescendant } from "../../core/walk.ts";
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
  looksGeneratedToken,
  connectionUrlWithPassword,
  META_TOKEN_RE,
  isDeclaredFake,
  isEmptyJwt,
  isLoneAwsKeyId,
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
 * Also silent: a value whose own comment says it is fake or no secret, a JWT with an empty
 * payload, and in tests a value that cannot belong to a running server (see `isMadeForTest`).
 *
 * Three more places a secret is written, none of them a secret-shaped binding:
 *  - the check itself, `if (token !== "IRry4k…")`. The other side has to come from the
 *    request and be named like a secret, and the text has to look generated. A startup
 *    check on `env.JWT_SECRET === "<old default>"` compares configuration, and an `===`
 *    whose branch only throws bans a known value, so both are silent;
 *  - a camelCase name that ENDS in the secret word, `expectedToken = "…"`, when the value
 *    looks generated. Not in tests: 29 such names there held made-up values;
 *  - a database or queue URL with a password and a host others can reach. Silent in tests
 *    and under a name such as `placeholder` or `example`, where it is there to be read.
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

/** `expectedToken`, `userApiKey`: the secret word comes last. `SECRET_NAME_RE` wants `_`, `.` or `-` around it. */
const CAMEL_SECRET_RE = /[a-z0-9](?:Secret|Password|Passwd|Pwd|Token|ApiKey|SecretKey|AccessKey|PrivateKey|EncryptionKey|SigningKey)$/;
/** Tokens that are handed out on purpose, or that mark a place in a list. */
const OPEN_TOKEN_RE = /(?:public|publishable|anon|search|csrf|xsrf|page|cancel|sync|continuation)[A-Za-z]*(?:Token|Key)$/i;

const holdsGeneratedSecret = (name: string, value: string): boolean =>
  CAMEL_SECRET_RE.test(name) && !OPEN_TOKEN_RE.test(name) && !/^phc_/.test(value) && looksGeneratedToken(value);

/** Names of text that is shown to people: `placeholder="mongodb+srv://…"`, `EXAMPLES = […]`. */
const SHOWN_TEXT_RE = /example|placeholder|sample|demo|mock|fake|fixture|hint|help|description/i;

const isShownText = (node: AstNode): boolean => {
  for (let n = node.parent as AstNode | null | undefined; n && !isFunctionLike(n); n = n.parent) {
    const name = n.type === "VariableDeclarator" ? n.id?.name : n.type === "Property" || n.type === "PropertyDefinition" ? (n.key?.name ?? n.key?.value) : n.type === "JSXAttribute" ? n.name?.name : null;
    if (typeof name === "string" && SHOWN_TEXT_RE.test(name)) return true;
    if (n.type === "JSXElement") return false;
  }
  return false;
};

/** The page of a docs site or a Storybook that shows a component: `demos/form-demo.tsx`, `button.stories.tsx`. */
const SHOWN_PAGE_RE = /(?:^|\/)(?:demos?|stories)\/.*\.[jt]sx$|[.-](?:demos?|stories)\.[jt]sx?$/i;

/** `expect(sign).toBe("eyJ…")`: a token this test made itself, written down as the expected answer. */
const isExpectedJwt = (node: AstNode): boolean =>
  /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(String(node.value)) &&
  findAncestor(node, (n) => {
    if (n.type !== "CallExpression" || n.callee?.type !== "MemberExpression") return false;
    let root = n.callee as AstNode;
    while (root.type === "MemberExpression" || root.type === "CallExpression") root = (root.type === "MemberExpression" ? root.object : root.callee) as AstNode;
    return root.type === "Identifier" && root.name === "expect";
  }) !== null;

const SAYS_TEST_RE = /(?:^|_)(?:test|fake|mock|dummy|demo)(?:_|$)/i;
const spaced = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");

/** A component test, or the values a suite shares: `Users.test.tsx`, `tests/groupsFixtures.ts`. */
const FAKE_BACKEND_RE = /\.(?:test|spec)\.[jt]sx$|fixtures?\.[cm]?[jt]sx?$/i;
const LOCAL_URL_RE = /:\/\/(?:[^/@\s]*@)?(?:localhost|127\.0\.0\.1)\b/;

/**
 * In a test, a generated-looking value may be the key of a running server, pasted in. Not
 * when its name says test, when the test renders a component and answers its requests
 * itself, or when it is set next to a database on this machine.
 */
const isMadeForTest = (node: AstNode, name: string, path: string): boolean => {
  if (SAYS_TEST_RE.test(spaced(name)) || FAKE_BACKEND_RE.test(path)) return true;
  const settings = node.parent?.type === "Property" ? (node.parent.parent as AstNode) : null;
  return settings?.type === "ObjectExpression" && (settings.properties as AstNode[]).some((p) => LOCAL_URL_RE.test(getStaticStringValue(p.value) ?? ""));
};

const CONNECTION_URL_MESSAGE =
  "The password in this connection URL is written in source. Whoever can read the repository, or an old copy of it, can log in to that server. Move the URL to the environment, and change the password: it stays in the git history.";

/** What is known about the file a literal is in. */
interface FileFacts {
  isTestFile: boolean;
  isShownPage: boolean;
  path: string;
  sourceText: string;
}

/** What is wrong with this string literal, or null. */
const literalProblem = (node: AstNode, { isTestFile, isShownPage, path, sourceText }: FileFacts): string | null => {
  if (node.type !== "Literal" || typeof node.value !== "string") return null;
  const value = node.value;
  if (value.length < 8) return null;

  // A known provider key shape is unambiguous — fire regardless of name, but
  // only when actual key material follows the prefix. A bare `"sk_live_"`
  // constant is what a *detector* is built from, not a credential.
  if (looksLikeStandIn(value)) return null;
  if (connectionUrlWithPassword(value) === 0) return isTestFile || isShownText(node) ? null : CONNECTION_URL_MESSAGE;
  const prefix = KEY_PREFIX_RE.exec(value);
  if ((prefix && keyMaterialLength(value, prefix[0]) >= minMaterialFor(prefix[0])) || META_TOKEN_RE.test(value)) {
    if (isTestFile && (announcesFakeKey(value) || isLoneAwsKeyId(value, sourceText))) return null;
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

  // From here on only the name speaks for a secret, and a demo form has to hold something.
  const name = isShownPage ? null : assignedName(node);
  if (!name) return null;
  if (!SECRET_NAME_RE.test(name) && (isTestFile || !holdsGeneratedSecret(name, value))) return null;
  if (!/pass|pwd/i.test(name) && (BARE_PREFIX_RE.test(value) || NAMESPACED_LABEL_RE.test(value) || REGEX_SOURCE_RE.test(value))) return null;
  if (isReferenceName(name) || valueNamesItsBinding(name, value)) return null;
  // `AZURE_CREDENTIALS = 'azureAiSearchApi'`: a camelCase word names a
  // credential TYPE. Only a password binding holds a word as its value.
  if (/^[a-z]+(?:[A-Z][a-z]+)+$/.test(value) && !/pass|pwd/i.test(name)) return null;
  if (isEmptyJwt(value)) return null;
  if (isTestFile && (!looksGeneratedCredential(value) || isExpectedJwt(node) || isMadeForTest(node, name, path))) return null;
  // `TEST_PASSWORD = "password123"` in a seed script logs in to the user that script makes.
  if (/^(?:test|demo)_/i.test(spaced(name)) && !looksGeneratedCredential(value)) return null;
  return `A secret-shaped binding (\`${name}\`) is assigned a hardcoded string literal — load it from the environment or a secret manager instead.`;
};

const EQUALITY = new Set(["===", "!==", "==", "!="]);

/** The value's own name, or the one it is read by: `token`, `req.query.token`, `request.header("x-cron-token")`. */
const readName = (node: AstNode): string | null => {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") return node.computed ? getStaticStringValue(node.property) : (node.property?.name ?? null);
  return node.type === "CallExpression" ? getStaticStringValue(node.arguments[0]) : null;
};

/** Is this text the caller sent, rather than a row or a setting looked up with it? */
const isFromRequest = (node: AstNode, ctx: DiagnosticContext): boolean => {
  let root: AstNode | null = node;
  while (root && root.type !== "Identifier") root = unwrapChain((root.type === "MemberExpression" ? root.object : root.type === "CallExpression" ? root.callee : null) as AstNode | null);
  if (!root || !ctx.taintedBindings.hasRef(root)) return false;
  if (REQUEST_ROOTS.has(root.name)) return root !== node;
  const init = ctx.scope.resolveIdentifier(root)?.initNode;
  return !!init && init.type !== "AwaitExpression" && findDescendant(init, (n) => n.type === "AwaitExpression", isFunctionLike) === null;
};

/** `if (token === "leaked") throw …`: the text is refused, not accepted. */
const onlyThrows = (test: AstNode): boolean => {
  if (test.operator !== "===" && test.operator !== "==") return false;
  let at: AstNode = test;
  while (at.parent?.type === "LogicalExpression") at = at.parent;
  const branch = at.parent?.type === "IfStatement" && at.parent.test === at ? (at.parent.consequent as AstNode) : null;
  const first = branch?.type === "BlockStatement" ? (branch.body as AstNode[]).at(-1) : branch;
  return first?.type === "ThrowStatement";
};

/** The secret in `if (request.header("x-cron-token") !== "IRry4k…")`, with the name the caller sends it under. */
const comparedSecret = (node: AstNode, ctx: DiagnosticContext): { literal: AstNode; name: string } | null => {
  if (!EQUALITY.has(node.operator)) return null;
  const literal = [node.left, node.right].find((n: AstNode) => n.type === "Literal" && typeof n.value === "string") as AstNode | undefined;
  if (!literal || !looksGeneratedToken(literal.value)) return null;
  const other = unwrapChain((literal === node.left ? node.right : node.left) as AstNode);
  const name = other && readName(other);
  if (!name || !SECRET_NAME_RE.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2")) || isReferenceName(name)) return null;
  return isFromRequest(other, ctx) && !onlyThrows(node) ? { literal, name } : null;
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

const PUBLIC_PEM_RE = /^\s*-----BEGIN (?:[A-Z]+ )*(?:PUBLIC KEY|CERTIFICATE|CERTIFICATE REQUEST)-----/;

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
    // `playwright.studio.config.ts` starts the server its tests talk to.
    const isTestFile =
      classifyFileContext(ctx.normalizedFilePath, ctx.sourceText) === "test" || /\bfrom\s*["']@playwright\/test["']/.test(ctx.sourceText);
    const isShownPage = SHOWN_PAGE_RE.test(ctx.normalizedFilePath);
    const file: FileFacts = { isTestFile, isShownPage, path: ctx.normalizedFilePath, sourceText: ctx.sourceText };
    const judged = new Set<AstNode>();
    const isLabelledFake = (node: AstNode): boolean => isDeclaredFake(ctx.sourceText, Number(node.start));
    return {
      Literal: (node) => {
        const message = literalProblem(node, file);
        if (message && !isApiDocExample(node) && !isLabelledFake(node)) ctx.report(node, message);
      },

      /** `mongodb+srv://user:pw@host/${name}`: only the end is filled in later. */
      TemplateLiteral: (node) => {
        const [head] = node.quasis as AstNode[];
        const text = (head?.value?.cooked ?? "") as string;
        if (connectionUrlWithPassword(text) !== 0 || isTestFile || isShownText(node)) return;
        // With something still to come, the host is known only once a `/` or `?` closes it.
        if (node.expressions.length === 0 || /@[^/?@]+[/?][^@]*$/.test(text)) ctx.report(node, CONNECTION_URL_MESSAGE);
      },

      BinaryExpression: (node) => {
        const compared = isTestFile ? null : comparedSecret(node, ctx);
        if (!compared) return;
        ctx.report(
          compared.literal,
          `The caller's \`${compared.name}\` is checked against a secret written in source. Whoever can read the repository, or an old copy of it, passes this check, and changing the secret takes a release. Load it from the environment and compare the two with \`crypto.timingSafeEqual\`.`,
        );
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
        if (literalProblem(source, file) && !isLabelledFake(source)) return; // already reported where it is written
        ctx.report(use.key, `This ${use.does} with a key written in source. Whoever can read the repository can ${use.lets}, however weak or placeholder-like the key looks. Load it from the environment and fail at startup when it is missing.`);
      },
    };
  },
});
