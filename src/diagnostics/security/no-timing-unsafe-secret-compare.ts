import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { constInitializer } from "../../core/scope.ts";
import { enclosingFunctionName, findEnclosingFunction, getCalleeName, getMethodName, staticMemberPath, unwrapChain } from "../../core/ast.ts";
import { isRawRequestData } from "../../core/request-data.ts";
import { writesTo } from "../../core/sql-text.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * A secret compared with `===` instead of a constant-time comparison. `===`
 * short-circuits at the first differing byte, so response time leaks a prefix
 * oracle: an attacker recovers the secret one byte at a time.
 *
 * ❌ if (signature === expectedSignature) { ... }
 * ✅ if (a.length === b.length && crypto.timingSafeEqual(a, b)) { ... }
 *
 * ❌ const user = await User.findOne({ email }); if (user.password !== req.body.password) …
 *    is reported as what it is, a password stored as plain text, with hashing as the fix.
 */

const EQUALITY_OPS = new Set(["===", "!==", "==", "!="]);
const SECRET_RE = /(secret|token|signature|hmac|apikey|api[_-]?key|seckey|password|passwd|pwd|otp|nonce|digest)/i;

/**
 * `sig` as a word of its own — the abbreviation `signature` misses.
 *
 * Webhook verification is where this rule matters most, and it is routinely
 * written `if (signature !== expectedSig)`: one operand spelled out, one
 * abbreviated. Because BOTH operands must look secret-shaped, the abbreviation
 * on either side silences the whole comparison. Measured on the corpus, this
 * token alone recovers 5 real sites the rule was missing — four
 * `signature !== expectedSig` webhook checks in one backend, and cal.com's
 * `hsSignature !== calculatedSig` Help Scout handler.
 *
 * The word boundaries are what make it safe. A bare substring `sig` would match
 * `config`, `design`, `assign`, `signal`, `signIn`, `sigma`, `origSize` and
 * `significant`; none of those match here, verified against the list.
 *
 * NOTE: this is tested against the ORIGINAL name, not the `-`/`_`-stripped one
 * `SECRET_RE` uses. Stripping would turn `expected_sig` into `expectedsig` and
 * destroy the very boundary this pattern depends on.
 */
const ABBREVIATED_SIG_RE = /(?:^|[^a-zA-Z])sig(?:[^a-zA-Z]|$)|[a-z]Sig(?:[^a-z]|$)/;

/**
 * A name that DESCRIBES a secret rather than holding one: `tokenStatus`,
 * `token_type`, `passwordExpiresAt`. Comparing those leaks nothing.
 */
const DESCRIBES_SECRET_RE =
  /(?:[a-z0-9](?:Status|Type|Kind|State|Count|Length|Id|Ids|Name|Version|At|Expiry)|_(?:status|type|kind|state|count|length|id|ids|name|version|at|expiry))$/;

/** Extract a comparable "name" from an operand (identifier or member tail). */
const operandName = (node: AstNode): string | null => {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") {
    if (!node.computed && node.property?.type === "Identifier") return node.property.name;
    if (node.computed && node.property?.type === "Literal" && typeof node.property.value === "string") {
      return node.property.value;
    }
  }
  return null;
};

/** `String(token ?? "")`, `token.trim()`, `token.toString()`: the same text, compared the same way. */
const textOf = (raw: AstNode): AstNode => {
  const n = unwrapChain(raw) ?? raw;
  if (n.type === "LogicalExpression" && n.operator !== "&&" && n.right.type === "Literal") return textOf(n.left as AstNode);
  if (n.type !== "CallExpression") return n;
  const callee = unwrapChain(n.callee as AstNode);
  const args = n.arguments as AstNode[];
  if (callee?.type === "Identifier" && callee.name === "String" && args.length === 1) return textOf(args[0]!);
  if (callee?.type === "MemberExpression" && args.length === 0 && /^(?:toString|trim)$/.test(getMethodName(n) ?? "")) return textOf(callee.object as AstNode);
  return n;
};

const isSecretShaped = (node: AstNode): boolean => {
  const name = operandName(node);
  if (!name || DESCRIBES_SECRET_RE.test(name)) return false;
  // `SECRET_RE` reads a separator-free name so `api_key` and `apiKey` agree;
  // `ABBREVIATED_SIG_RE` needs the separators, which are its word boundaries.
  return SECRET_RE.test(name.replace(/[-_]/g, "")) || ABBREVIATED_SIG_RE.test(name);
};

/**
 * The COUNTERPART of a secret, in a comparison where only one side is named like
 * one.
 *
 * Requiring BOTH operands to look secret-shaped made the rule quietest on the
 * code it exists for. A webhook HMAC check reads
 * `headerData["x-hub-signature-256"] !== `sha256=${computed}`` — one side is a
 * header string, the other a template literal — and an API-key gate reads
 * `apiKey !== env.get("INTERNAL_API_KEY")`. Neither has two secret-shaped
 * identifiers, so neither fired, while both leak a byte-at-a-time prefix oracle
 * an attacker uses to forge a valid signature. Seventeen such sites were found in
 * the corpus, including three n8n trigger nodes comparing a Meta HMAC and two
 * AdonisJS auth middlewares.
 *
 * These four shapes are the closed set that can only be a secret's counterpart:
 */
const COUNTERPART_NAME_RE = [
  // `pass` as its own word. Written as three alternations rather than one
  // case-insensitive pattern on purpose: `/[a-z]Pass/i` would match `bypass`.
  // `bypass`, `passed`, `compass`, `passenger`, `passthrough` all miss;
  // `ADMIN_PASS`, `providedAuth.pass`, `GOOGLE_LOCAL_PASS` all hit.
  /(?:^|[^a-zA-Z])pass(?:[^a-zA-Z]|$)|[a-z]Pass(?:[^a-z]|$)|(?:^|[^A-Za-z])PASS(?:[^A-Za-z]|$)/,
  // The two words a developer reaches for when holding the value to match.
  /^(expected|provided)/i,
];

/** Getters through which a secret arrives from a header, env var or query. */
const SECRET_ACCESSORS = new Set(["get", "header", "getHeader", "input", "env"]);

const isSecretCounterpart = (node: AstNode): boolean => {
  // (a) the wire format the secret is wrapped in: `` `sha256=${computed}` ``
  if (node.type === "TemplateLiteral") {
    return ((node.expressions as AstNode[] | undefined) ?? []).some((e) => isSecretShaped(e));
  }
  // (b) `env.get("INTERNAL_API_KEY")`, `request.input("secret")`, `headers.get("x-webhook-signature")`
  if (node.type === "CallExpression") {
    const callee = node.callee as AstNode | undefined;
    const method =
      callee?.type === "MemberExpression" && (callee.property as AstNode | undefined)?.type === "Identifier"
        ? String((callee.property as AstNode).name)
        : null;
    if (method === null || !SECRET_ACCESSORS.has(method)) return false;
    const arg = ((node.arguments as AstNode[] | undefined) ?? [])[0];
    const literal = arg?.type === "Literal" && typeof arg.value === "string" ? arg.value : null;
    return literal !== null && (SECRET_RE.test(literal.replace(/[-_]/g, "")) || ABBREVIATED_SIG_RE.test(literal));
  }
  // (c)/(d) a name that can only be the other half of a secret check.
  const name = operandName(node);
  if (name === null) return false;
  return COUNTERPART_NAME_RE.some((re) => re.test(name));
};

/**
 * A password-confirmation check, where there is no oracle to leak.
 *
 * `if (password !== confirmPassword)` compares two values THE SAME SUBMITTER just
 * supplied, in the same request. An attacker learning that their own two strings
 * differ learns nothing, and there is no stored secret to recover byte by byte —
 * so a constant-time compare would be pure ceremony. Fifteen corpus findings were
 * this, all in registration and change-password forms.
 *
 * Both conditions are required. The name test alone would silence
 * `confirmationToken !== token`, which IS a real check against a stored value;
 * demanding an actual password word in BOTH operands closes that, and demanding
 * they be structural siblings (two bare names, or two fields of the same object)
 * keeps `user.passwordHash !== req.body.password` firing.
 */
const PASSWORD_WORD_RE = /(password|passwd|pwd)/i;

const isPasswordConfirmationPair = (left: AstNode, right: AstNode): boolean => {
  const ln = operandName(left);
  const rn = operandName(right);
  if (ln === null || rn === null) return false;
  if (!PASSWORD_WORD_RE.test(ln) || !PASSWORD_WORD_RE.test(rn)) return false;
  if (left.type === "Identifier" && right.type === "Identifier") return true;
  if (left.type === "MemberExpression" && right.type === "MemberExpression" && !left.computed && !right.computed) {
    return staticMemberPath(left.object as AstNode) === staticMemberPath(right.object as AstNode);
  }
  return false;
};

/**
 * Two HASHES of a token — `user.refreshTokenHash === tokenHash`. Hashing before
 * comparing is itself a recognised defence: the attacker controls the token, not
 * its digest, so a matching prefix tells them nothing about the next byte. A name
 * that says signature or HMAC is excluded, because there the digest IS the secret.
 *
 * One side saying so is enough when it says "the hash of a secret": in
 * `client.clientSecret !== hashedSecret` the two could never be equal unless the stored
 * one is a hash as well. Not when the other side is read from the request, for then the
 * caller chooses the digest itself; and not when the hash is keyed.
 */
const HASH_OF_SECRET_RE = /^hashed\w*(?:secret|token|key)$|(?:secret|token|key)_?hash(?:ed)?$/i;

const comparesTokenHashes = (left: AstNode, right: AstNode, ctx: DiagnosticContext): boolean => {
  const names = [left, right].map((n) => operandName(n) ?? "");
  if (names.some((name) => /hmac|signature/i.test(name) || PASSWORD_WORD_RE.test(name))) return false;
  if (names.every((name) => /hash/i.test(name))) return true;
  const hashed = names.findIndex((name) => HASH_OF_SECRET_RE.test(name));
  if (hashed === -1) return false;
  const [hash, other] = hashed === 0 ? [left, right] : [right, left];
  if (other.type !== "MemberExpression" || isRequestValue(other)) return false;
  const from = hash.type === "Identifier" ? ctx.scope.resolveIdentifier(hash)?.initNode : null;
  return !!from && !/hmac/i.test(ctx.sourceText.slice(Number(from.start), Number(from.end)));
};

/** `req.body.token`, `headers["x-token"]`, `ctx.request.query.key`. */
const isRequestValue = (n: AstNode): boolean => {
  for (let at: AstNode | null = n; at; at = unwrapChain(at.type === "MemberExpression" ? (at.object as AstNode) : at.type === "CallExpression" ? (at.callee as AstNode) : null)) {
    const name = at.type === "Identifier" ? at.name : at.type === "MemberExpression" ? operandName(at) : null;
    if (name && /^(?:req|request|ctx|event|body|query|params|headers?|cookies|payload|input)$|headers?$/i.test(name)) return true;
  }
  return false;
};

/**
 * The double-submit CSRF check, `cookieToken !== csrfToken`. Both values come from
 * the same browser, which can read its own cookie, so there is nothing to recover.
 * One side must be named, or read, as a cookie; a token kept in a session is a
 * stored secret and still fires.
 */
const isDoubleSubmitCsrf = (left: AstNode, right: AstNode, ctx: DiagnosticContext): boolean => {
  const isCookie = (n: AstNode): boolean => {
    if (/cookie/i.test(staticMemberPath(n) ?? "")) return true;
    const init = n.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(n)) : null;
    return init !== null && /\bcookie(?:s|Store)?\b/i.test(ctx.sourceText.slice(Number(init.start), Number(init.end)));
  };
  const isCsrf = (n: AstNode): boolean => {
    if (/csrf|xsrf/i.test(operandName(n) ?? "")) return true;
    const init = n.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(n)) : null;
    return init !== null && /csrf|xsrf/i.test(ctx.sourceText.slice(Number(init.start), Number(init.end)));
  };
  return isCookie(left) !== isCookie(right) && (isCsrf(left) || isCsrf(right));
};

/**
 * `request.input("hub.verify_token") === VERIFY_TOKEN`: the question Meta asks once, when a
 * webhook is set up. Whoever knows the token gets their own `hub.challenge` read back to
 * them and nothing else, so there is nothing to win by guessing it. What is posted to the
 * webhook afterwards is signed, and that comparison still fires.
 */
const isWebhookHandshake = (sides: AstNode[], ctx: DiagnosticContext): boolean =>
  sides.some((n) => {
    const root = n.type === "Identifier" ? ctx.scope.resolveIdentifier(n)?.initNode : n;
    return !!root && /hub[._]verify_token/.test(ctx.sourceText.slice(Number(root.start), Number(root.end)));
  });

const OTHER_SECRET_WORD_RE = /secret|token|hmac|signature|key|password|passwd|pwd|digest/;

/**
 * `row.otp !== req.body.otp`: six digits that expire in minutes. Nobody measures a string
 * comparison over the network that fast, and a million guesses are quicker than that
 * anyway: what such a code needs is a limit on attempts. `otpSecret` is a stored key.
 */
const isOneTimeCode = (n: AstNode): boolean => {
  const name = (operandName(n) ?? "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return /(?:^|_)otp(?:_|$)/.test(name) && !OTHER_SECRET_WORD_RE.test(name);
};

/** `this.config.secret !== this.cached.secret` — the process diffing its own two copies. */
const comparesOwnState = (left: AstNode, right: AstNode): boolean =>
  [left, right].every((n) => staticMemberPath(n)?.startsWith("this.") ?? false) &&
  operandName(left) === operandName(right);

/**
 * A constant named as a stand-in for a secret: `OIDC_CLIENT_SECRET_REDACTED_VALUE`.
 * The API returns the placeholder instead of the real secret, and the server
 * checks whether the client sent it back unchanged. The placeholder is public by
 * design; there is nothing to recover. Same reasoning as the literal check above.
 */
const PLACEHOLDER_NAME_RE = /(?:REDACTED|PLACEHOLDER|MASKED|SENTINEL|DUMMY)/i;

/** Every secret word except `signature`/`sig`, which also names a content fingerprint. */
const SECRET_BUT_NOT_SIGNATURE_RE = /(secret|token|hmac|apikey|api[_-]?key|seckey|password|passwd|pwd|otp|nonce|digest|pass)/i;

const namesOnlyASignature = (node: AstNode): boolean => {
  const name = operandName(node);
  return name !== null && !SECRET_BUT_NOT_SIGNATURE_RE.test(name.replace(/[-_]/g, ""));
};

/**
 * Text that ties a comparison to cryptography or to the request: a hash or HMAC
 * being computed, a signature being verified, or a value read off the request.
 */
const CRYPTO_OR_REQUEST_RE =
  /\b(?:createHmac|createHash|createSign|createVerify|timingSafeEqual|hmac|digest|crypto|subtle|verify|headers?|getHeader|req|request|ctx|body|query|params)\b/i;

/**
 * `signature` is also the word for a content fingerprint: the shape of a form
 * field definition, the state of the network, the key a runaway-write detector
 * buckets by. Comparing two fingerprints the process computed itself leaks
 * nothing to anyone. Measured: ten corpus findings were exactly this
 * (`p.signature === sig` in a definition lookup copied into six backends,
 * `lastNetworkSignature === currentSignature`, `r.sig === sig`), and in none of
 * their functions does any hashing, verifying, or request reading happen.
 *
 * So when `signature` is the ONLY word that makes either side look secret, the
 * outermost enclosing function must show the comparison is a verification: it
 * computes the HMAC or reads the header there, or its name says it checks one
 * (`checkSignature(signature, expected)`, where the hashing is the caller's).
 */
const VERIFIER_NAME_RE = /verif|valid|check|auth|webhook|signature|sig(?:[^a-z]|$)|hmac|compare|match/i;

const isFingerprintComparison = (node: AstNode, left: AstNode, right: AstNode, sourceText: string): boolean => {
  if (!namesOnlyASignature(left) || !namesOnlyASignature(right)) return false;
  const outer = outermostFunction(node);
  if (outer === null) return false; // module scope: no function to read, so keep judging
  if (VERIFIER_NAME_RE.test(enclosingFunctionName(outer) ?? "")) return false;
  const start = Number(outer.start ?? 0);
  const end = Number(outer.end ?? start);
  return !CRYPTO_OR_REQUEST_RE.test(sourceText.slice(start, Math.min(end, start + 20_000)));
};

const MINTS_RE = /^(?:randomUUID|randomBytes|nanoid|uuidv4|v4)$/;
const ARRAY_CALLBACKS = new Set(["filter", "find", "findIndex", "findLast", "some", "every", "map"]);

/** The name at the start of `rows[0].claim_token` or `await load().token`. */
const rootIdentifier = (node: AstNode): AstNode | null => {
  let n = unwrapChain(node);
  while (n && n.type !== "Identifier") n = unwrapChain((n.type === "MemberExpression" ? n.object : n.type === "CallExpression" ? n.callee : null) as AstNode | null);
  return n;
};

/**
 * `const token = randomUUID()`, written into some rows and looked for among the rows
 * read back. Each run makes its own value and compares it with its own data, so nobody
 * gets to guess twice. That holds in the function that made the value, and in an array
 * callback inside it. A request handler inside it is something else: there one value
 * answers many callers, so it still fires, as does anything read from a request.
 */
const comparesOwnMintedValue = (node: AstNode, left: AstNode, right: AstNode, ctx: DiagnosticContext): boolean => {
  const isMinted = (n: AstNode): boolean => {
    const init = n.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(n)) : null;
    if (!init) return false;
    const call = getMethodName(init) === "toString" ? unwrapChain(init.callee as AstNode)?.object : init;
    return MINTS_RE.test(getMethodName(call as AstNode) ?? getCalleeName(call as AstNode) ?? "");
  };
  const minted = isMinted(left) ? left : isMinted(right) ? right : null;
  if (!minted) return false;
  const other = minted === left ? right : left;
  const fromRequest = (n: AstNode | null): boolean => {
    if (!n) return false;
    const root = rootIdentifier(n);
    const init = root && ctx.scope.resolveIdentifier(root)?.initNode;
    return isRequestValue(n) || (!!init && isRequestValue(init)) || isRawRequestData(n, ctx, writesTo);
  };
  if (fromRequest(other)) return false;

  const here = findEnclosingFunction(node);
  const home = findEnclosingFunction(ctx.scope.resolveIdentifier(minted)!.declNode);
  if (!here || !home) return false;
  if (here === home) return true;
  const call = here.parent;
  if (call?.type !== "CallExpression" || call.arguments[0] !== here || here.async || !ARRAY_CALLBACKS.has(getMethodName(call) ?? "")) return false;
  const field = rootIdentifier(other);
  return (
    findEnclosingFunction(call) === home &&
    other.type === "MemberExpression" &&
    !!field &&
    ctx.scope.resolveIdentifier(field)?.declNode === here.params[0] &&
    !fromRequest(unwrapChain(call.callee as AstNode)!.object as AstNode)
  );
};

const REFUSES_RE = /\bthrow\b|unauthori[sz]ed|forbidden|\b40[0-4]\b|\bnext\(|\breturn\s+(?:false|null|;)/i;
const STORES_RE = /^(?:upsert|update|save|replace|store|persist)/i;

/**
 * `if (stored.password !== password) await save(userId, { password })`: is it a new one? A wrong
 * guess is not refused, it is written over the stored value, so the next guess meets the
 * last one and nothing can be recovered byte by byte. The very value that was compared has
 * to be what is saved, and being unequal must not end in a refusal.
 */
const onlyAsksIfChanged = (node: AstNode, left: AstNode, right: AstNode, ctx: DiagnosticContext): boolean => {
  const fn = outermostFunction(node);
  const test = node.parent;
  if (!fn || test?.type !== "IfStatement" || test.test !== node) return false;
  const unequal = (node.operator.startsWith("!") ? test.consequent : test.alternate) as AstNode | null;
  const isSaved = (raw: AstNode, within: AstNode): boolean => {
    const binding = raw.type === "Identifier" ? ctx.scope.resolveIdentifier(raw) : null;
    if (!binding) return false;
    const isIt = (n: AstNode): boolean => n.type === "Identifier" && n !== raw && ctx.scope.resolveIdentifier(n) === binding;
    // From where the two are known to differ up to the save, nobody is turned away.
    const from = unequal ? unequal.start : test.end;
    const isSave = (n: AstNode): boolean =>
      n.type === "CallExpression" && n.start > from && STORES_RE.test(getMethodName(n) ?? "") && !REFUSES_RE.test(ctx.sourceText.slice(from, n.start)) &&
      (n.arguments as AstNode[]).some((a) => isIt(a) || findDescendant(a, isIt) !== null);
    return findDescendant(within, isSave) !== null;
  };
  return [left, right].some((side) => isSaved(side, unequal ?? fn));
};

const outermostFunction = (node: AstNode): AstNode | null => {
  let outer: AstNode | null = null;
  for (let fn = findEnclosingFunction(node); fn !== null; fn = findEnclosingFunction(fn.parent)) outer = fn;
  return outer;
};

const PASSWORD_FIELD_RE = /^(?:password|passwd|pwd)$/i;
const LOADS_A_RECORD_RE = /^(?:find|get|fetch|load|select|query|first)/i;

/**
 * `const user = await User.findOne({ email }); if (user.password !== password)`, with
 * `password` exactly as the caller sent it. The two can only ever be equal when the
 * password is stored as plain text, and no constant-time comparison repairs that.
 */
const comparesStoredPlainText = (left: AstNode, right: AstNode, ctx: DiagnosticContext): boolean => {
  const isStored = (n: AstNode): boolean => {
    if (n.type !== "MemberExpression" || n.object?.type !== "Identifier" || !PASSWORD_FIELD_RE.test(operandName(n) ?? "")) return false;
    const init = constInitializer(ctx.scope.resolveIdentifier(n.object));
    return init?.type === "AwaitExpression" && LOADS_A_RECORD_RE.test(getMethodName(init.argument as AstNode) ?? "");
  };
  return (isStored(left) && isRawRequestData(right, ctx, writesTo)) || (isStored(right) && isRawRequestData(left, ctx, writesTo));
};

export const noTimingUnsafeSecretCompare = defineDiagnostic({
  id: "no-timing-unsafe-secret-compare",
  title: "Secret compared with a non-constant-time operator",
  severity: "warn",
  category: "Security",
  tags: ["crypto", "secrets", "auth"],
  recommendation:
    "Compare secrets in constant time: `crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))` after a length check. `===` leaks a prefix oracle through its early exit.",
  create: (ctx) => ({
    BinaryExpression: (node) => {
      if (!EQUALITY_OPS.has(node.operator)) return;
      const l = textOf(node.left as AstNode);
      const r = textOf(node.right as AstNode);
      if (l.type === "Literal" || r.type === "Literal") return; // sentinel check, not a secret compare
      if ([l, r].some((n) => PLACEHOLDER_NAME_RE.test(operandName(n) ?? ""))) return;

      const leftSecret = isSecretShaped(l);
      const rightSecret = isSecretShaped(r);
      // Either both sides are named like secrets, or one is and the other is a
      // shape that can only be its counterpart — a header, an env lookup, or the
      // wire format it is wrapped in.
      const isSecretCompare =
        (leftSecret && rightSecret) ||
        (leftSecret && isSecretCounterpart(r)) ||
        (rightSecret && isSecretCounterpart(l));
      if (!isSecretCompare) return;

      // Two values the same submitter just supplied leak nothing to that submitter.
      if (isPasswordConfirmationPair(l, r) || comparesTokenHashes(l, r, ctx) || comparesOwnState(l, r)) return;
      if (isOneTimeCode(l) || isOneTimeCode(r)) return;
      if (isDoubleSubmitCsrf(l, r, ctx) || isWebhookHandshake([l, r], ctx) || comparesOwnMintedValue(node, l, r, ctx)) return;
      if (onlyAsksIfChanged(node, l, r, ctx)) return;
      if (isFingerprintComparison(node, l, r, ctx.sourceText)) return;

      if (comparesStoredPlainText(l, r, ctx)) {
        ctx.report(
          node,
          "The password the caller sent is compared directly with the one in the database, so passwords are stored as plain text. Anyone who reads that table, a backup or a query log has every user's password.",
          {
            severity: "error",
            recommendation:
              "Store a hash, not the password: `await argon2.hash(password)` or `await bcrypt.hash(password, 12)` when it is set, and `await bcrypt.compare(password, user.password)` here. Hash the existing rows in a migration, or at each user's next login.",
          },
        );
        return;
      }

      ctx.report(
        node,
        "A secret is compared with `===`, whose early exit on the first differing byte leaks a timing oracle — an attacker recovers the value one byte at a time and forges it. Use `crypto.timingSafeEqual` after a length check.",
      );
    },
  }),
});
