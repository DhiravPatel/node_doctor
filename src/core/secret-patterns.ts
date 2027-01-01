/**
 * Shared secret-detection patterns, used by both the AST diagnostic
 * (`no-hardcoded-secret-literal`) and the whole-tree text scan (env/config
 * files). Keeping them in one place means the two surfaces agree on what a
 * secret looks like and share the same false-positive guards.
 */

// Secret-shaped binding/key names (distinct segments to avoid matching "tokenizer").
export const SECRET_NAME_RE =
  /(^|[._-])(secret|password|passwd|pwd|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|auth[_-]?token|credentials?)([._-]|$)/i;

// Known provider key prefixes anchored to the start of a value — unambiguous.
export const KEY_PREFIX_RE =
  /^(sk_live_|sk_test_|sk-[A-Za-z0-9]|rk_live_|AKIA[0-9A-Z]{4}|ghp_|gho_|github_pat_|xox[baprs]-|AIza[0-9A-Za-z_-]{4}|-----BEGIN (?!(?:[A-Z0-9]+ )*(?:PUBLIC KEY|CERTIFICATE|CERTIFICATE REQUEST|X509 CRL|DH PARAMETERS|EC PARAMETERS)-----))/;

export const PLACEHOLDER_RE =
  /^(changeme|change-me|placeholder|example|dummy|sample|redacted|your[-_.]|<.*>|\{.*\}|x{3,}|\.{3,})/i;

/** A value with enough entropy/shape to plausibly be a real secret. */
export const looksSecretLike = (v: string): boolean =>
  /[0-9]/.test(v) || /[^A-Za-z0-9]/.test(v) || v.length >= 20 || (/[a-z]/.test(v) && /[A-Z]/.test(v));

/**
 * A value that is an IDENTIFIER, not key material: words of letters only, each
 * word single-case (or Capitalized), joined by `_ . - : /`, optionally led by a
 * `#`/`.` (a CSS selector), a `-` (a suffix such as `'-preview'`), or ending
 * in `/` (a path prefix).
 *
 * `looksSecretLike` counts any non-alphanumeric character as entropy, so a
 * separator alone made `'crm_integrations'`, `'SUBSCRIPTION_ACTIVATED'`,
 * `'aiml.access_token'`, `'#cancel_password'` and `'same-origin'` look like
 * secrets. Measured on the 64k-file corpus: 355 of 736 findings were this
 * shape and not one of them was a credential — they were event names, header
 * names, storage keys, permission maps, fetch options and test fixtures.
 *
 * A digit, a symbol outside the separators, or a mixed-case word (`myPassWord`)
 * all disqualify, so `'Password123$'`, `'Billing@Petpooja'` and every
 * random-looking token still reach the name check.
 */
export const looksLikeIdentifier = (v: string): boolean => {
  // Written without a nested quantifier (letters and separators, no two
  // separators adjacent, ending in a letter or `/`), so it is linear by
  // construction rather than by argument.
  if (!/^[#.-]?[A-Za-z][A-Za-z._:/-]*$/.test(v) || /[._:/-]{2}/.test(v) || /[._:-]$/.test(v)) return false;
  return v
    .split(/[._\-:/#]/)
    .filter(Boolean)
    .every((w) => w === w.toLowerCase() || w === w.toUpperCase() || /^[A-Z][a-z]+$/.test(w));
};

/**
 * A dotted KEY PATH — an i18n key or config path such as
 * `'creditCards.errors.contains_secret'` or
 * `'integrations.errorCode.token_unreadable'`: at least three segments, each
 * letters/underscores with no digit. `looksLikeIdentifier` rejects these
 * because a segment is camelCase; a credential never has this shape.
 */
export const looksLikeKeyPath = (v: string): boolean => {
  const segments = v.split(".");
  return segments.length >= 3 && segments.every((seg) => /^[A-Za-z][A-Za-z_]*$/.test(seg));
};

/**
 * A letters-only value that contains the secret word its own binding is named
 * for — `password: 'newPassword'`, `current_password: 'currentPassword'`,
 * `apiToken: 'apiTokenField'`. That is a field naming itself (a form-field or
 * column map), not a credential. A value with a digit or symbol never matches,
 * so `'Password123$'` still fires.
 */
export const valueNamesItsBinding = (name: string, value: string): boolean => {
  if (!/^[A-Za-z]+$/.test(value)) return false;
  const lowered = value.toLowerCase();
  return nameWords(name).some((w) => SECRET_WORDS.has(w) && w !== "key" && lowered.includes(w));
};

/**
 * A provider-shaped key that announces it is fake — the shape a scanner's or
 * redactor's own test suite is full of: `ghp_FAKEtoken…`, AWS's documented
 * `AKIAIOSFODNN7EXAMPLE`, `xoxb-aaaaaaaaaa_`, `ghp_0123456789abcdef…`. Applied
 * in TEST files only: in source, an "example" key is still a key-shaped string
 * someone may later replace with a real one in place.
 */
export const announcesFakeKey = (v: string): boolean =>
  /fake|example|dummy|sample|mock|test|x{4,}|(.)\1{5,}|0123456789|abcdefgh/i.test(v);

/**
 * A value that stands in for a secret rather than being one: a redaction marker
 * (`[REDACTED]`) or a template reference resolved elsewhere
 * (`$account.access_token`). A bcrypt hash (`$2b$10$…`) starts with a digit
 * after the `$` and is deliberately not matched.
 */
export const looksLikeStandIn = (v: string): boolean =>
  /^\[[^\]]*\]$/.test(v) ||
  /^\$[A-Za-z_][\w.]*$/.test(v) ||
  // A template expression resolved at runtime — n8n's `={{$credentials.password}}`,
  // Handlebars/Mustache `{{ secrets.token }}` — names where the value comes from.
  /^=?\{\{[^{}]*\}\}$/.test(v.trim()) ||
  // A PEM block with its body elided (`MIIE....`, `MIIEvQ…`, `<...>`) or too short
  // to hold a key. The shortest real private key body is several hundred characters.
  (/^-----BEGIN [A-Z ]+-----/.test(v) && (/\.{3}|…|</.test(v) || pemBodyLength(v) < 120)) ||
  // A sentinel that marks a secret as absent or masked: n8n's
  // `__n8n_EMPTY_VALUE_<uuid>` and `__n8n_CLIENT_SECRET_VALUE_<uuid>`.
  /^__[A-Za-z0-9]+_(?:[A-Z]+_)*(?:EMPTY|BLANK|MASKED|REDACTED|PLACEHOLDER|SENTINEL|VALUE)_[0-9a-f]{8}-[0-9a-f-]{27}$/.test(v);

/** Characters of base64 between a PEM block's BEGIN and END lines. */
const pemBodyLength = (v: string): number =>
  v
    .replace(/-----(?:BEGIN|END) [A-Z ]+-----/g, "")
    .replace(/[^A-Za-z0-9+/=]/g, "").length;

const nameWords = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s._\-]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());

/** A trailing word that says the binding NAMES or LOCATES a credential. */
const REFERENCE_SUFFIXES: ReadonlySet<string> = new Set([
  "id", "ids", "name", "names", "field", "fields", "header", "headers", "label", "selector",
  "path", "url", "uri", "param", "params", "event", "type", "column", "prefix", "suffix",
  "storage", "cookie", "regex", "pattern", "length", "policy", "hint", "placeholder", "input",
  "route", "endpoint", "query", "attr", "attribute", "file", "filename", "dir", "env", "var",
  "variable", "mode", "format", "schema", "table", "collection", "scope", "scopes", "permission",
  "permissions", "provider", "mechanism", "scheme", "strategy", "algorithm",
]);

const SECRET_WORDS: ReadonlySet<string> = new Set([
  "secret", "password", "passwd", "pwd", "token", "credential", "credentials", "key", "apikey",
]);

/** Words before `_KEY` that make it a storage-key NAME: `TOKEN_KEY`, `PASSWORD_KEY`. */
const STORED_UNDER_KEY: ReadonlySet<string> = new Set(["token", "password", "passwd", "pwd", "credential", "credentials"]);

/**
 * Does this secret-shaped NAME refer to where a credential lives rather than to
 * the credential itself? `OAUTH_TOKEN_URL`, `CRON_SECRET_HEADER`,
 * `GMAIL_CLIENT_SECRET_ENV`, `DIALER_CALL_TOKEN_PREFIX`, `cancel_password_id`,
 * `ACCESS_TOKEN_KEY`.
 *
 * `_KEY` is only a reference after token/password/credential: `SECRET_KEY`,
 * `PRIVATE_KEY`, `API_KEY` and `ACCESS_KEY` ARE secrets and keep firing.
 */
export const isReferenceName = (name: string): boolean => {
  const words = nameWords(name);
  if (words.length < 2) return false;
  const last = words[words.length - 1]!;
  const head = words.slice(0, -1);
  if (REFERENCE_SUFFIXES.has(last) && head.some((w) => SECRET_WORDS.has(w))) return true;
  return last === "key" && STORED_UNDER_KEY.has(words[words.length - 2]!);
};

/** `// fake keys for testing`, `// not a real secret`: the author says what the value is. */
const SAYS_FAKE_RE =
  /\b(?:fake|dummy|made[- ]up|bogus)\s+(?:[\w-]+\s+){0,2}(?:keys?|secrets?|tokens?|passwords?|credentials?|values?)\b|\b(?:is|are)\s+(?:a\s+)?(?:fake|dummy|made[- ]up|bogus)\b|\bnot\s+(?:a\s+|an\s+)?real\s+(?:[\w-]+\s+)?(?:keys?|secrets?|tokens?|passwords?|credentials?)\b|\bnot\s+(?:really\s+|actually\s+|treated\s+as\s+|considered\s+)?a\s+secret\b/i;
/** `// replace the dummy key`, `// was a fake key`: the comment is about another value. */
const ABOUT_ANOTHER_VALUE_RE = /\b(?:replac\w*|instead|swap\w*|was|were|until|before|todo|fixme|never|don'?t|do not|no longer|rather than)\b/i;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*)/;
const ONE_ENTRY_LINES = 12;

/**
 * Does a comment beside the value, or heading the block it is in, say it is no real secret?
 * The block ends at a blank line or a line that opens or closes a brace, and only a comment
 * about `keys` in the plural speaks for more than the entry right below it.
 */
export const isDeclaredFake = (sourceText: string, offset: number): boolean => {
  const says = (comment: string): boolean => SAYS_FAKE_RE.test(comment) && !ABOUT_ANOTHER_VALUE_RE.test(comment);
  const lineStart = sourceText.lastIndexOf("\n", offset - 1) + 1;
  const lineEnd = sourceText.indexOf("\n", offset);
  const trailing = /["'`][,;)}\]\s]*(\/\/.*|\/\*.*)$/.exec(sourceText.slice(offset, lineEnd < 0 ? undefined : lineEnd));
  if (trailing && says(trailing[1]!)) return true;

  const above = sourceText.slice(Math.max(0, lineStart - 2_000), lineStart).split("\n").slice(0, -1);
  let entries = 0;
  while (above.length > 0 && entries <= ONE_ENTRY_LINES) {
    const line = above.pop()!;
    if (COMMENT_LINE_RE.test(line)) {
      const comment = [line];
      while (above.length > 0 && COMMENT_LINE_RE.test(above.at(-1)!)) comment.unshift(above.pop()!);
      const text = comment.map((part) => part.replace(/^\s*(?:\/\/|\/\*+|\*)\s?/, "")).join(" ");
      return says(text) && (entries === 0 || /\b(?:keys|secrets|tokens|passwords|credentials|values)\b/i.test(text));
    }
    if (/^\s*$|[{}]\s*[,;]?\s*$/.test(line)) return false;
    // `NAME:` with its value on the next line is still the same entry.
    if (!/[:=]\s*$/.test(line)) entries++;
  }
  return false;
};

/** A token whose payload is `{}`: it names nobody, so nobody can use it. */
export const isEmptyJwt = (v: string): boolean => {
  const payload = /^eyJ[\w-]*\.([\w-]+)\.[\w-]*$/.exec(v)?.[1];
  return payload !== undefined && /^\{\s*\}$/.test(Buffer.from(payload, "base64url").toString("utf8"));
};

/** `AKIA…`, `ASIA…`: the public half of an AWS key. */
const AWS_KEY_ID_RE = /^A(?:KI|SI)A[0-9A-Z]{16}$/;
const AWS_SECRET_RE = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{40}(?![A-Za-z0-9+/=])/g;

/**
 * An AWS key id with no secret key anywhere in the file. The id alone opens nothing, and
 * tests are full of made-up ones, so it says something only next to its other half.
 */
export const isLoneAwsKeyId = (value: string, sourceText: string): boolean =>
  AWS_KEY_ID_RE.test(value) &&
  !(sourceText.match(AWS_SECRET_RE) ?? []).some((v) => /[a-z]/.test(v) && /[A-Z]/.test(v) && /[0-9]/.test(v));

/** Markers a hand-written test fixture carries and a generated credential does not. */
const FIXTURE_MARKER_RE =
  /test|fake|dummy|mock|stub|example|sample|secret|token|passw|key|redact|invalid|wrong|abcd|bcde|wxyz|0123|1234|2345|9876|(.)\1{3}/i;

const shannonBitsPerChar = (v: string): number => {
  const counts = new Map<string, number>();
  for (const ch of v) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / v.length;
    bits -= p * Math.log2(p);
  }
  return bits;
};

/**
 * A value that looks GENERATED — the only kind worth reporting in a test file.
 *
 * Test fixtures are overwhelmingly hand-written fakes (`'sk-first-1111'`,
 * `'ACEFONE-TEST-TOKEN-0000000000wxyz'`, `'s3cr3t-value'`): 317 of the corpus
 * findings were in test files and nearly all were this. But a real key copied
 * into a spec is still a leak — the corpus has a 64-hex internal API key pasted
 * into three functional specs — so tests are narrowed, not exempted.
 */
export const looksGeneratedCredential = (v: string): boolean =>
  v.length >= 20 && !FIXTURE_MARKER_RE.test(v) && shannonBitsPerChar(v) >= 3.5;

// Provider-shaped tokens that can appear anywhere in a line of text (with length
// bounds so a short prefix alone doesn't match). Used for whole-file text scans.
export const PROVIDER_KEY_INLINE_RE =
  /(sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|gho_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20})/;

/** A blockchain address is public, and `claude-3-5-sonnet-20241022` is a name with a version. */
const PUBLIC_ID_RE = /^0x[0-9a-fA-F]{40}$|^[a-z]{3,}(?:[-_](?:[a-z]+|v?\d+[a-z]?))+$/;

/** Letters and digits with nothing a person would write: the shape a generator prints. */
export const looksGeneratedToken = (v: string): boolean =>
  !PUBLIC_ID_RE.test(v) &&
  /^[A-Za-z0-9+/=_-]{16,}$/.test(v) && /[A-Za-z]/.test(v) && /[0-9]/.test(v) && !PLACEHOLDER_RE.test(v) && !looksLikeStandIn(v);

/**
 * A Meta (Facebook, WhatsApp, Instagram) access token: `EAA` and a long run of letters
 * and digits. Asked only of a whole value. Inside base64 the same letters turn up by
 * chance, and the corpus has hundreds of such runs in SVG, wasm and font data; none of
 * them is a complete quoted string.
 */
export const META_TOKEN_RE = /^EAA[A-Za-z0-9]{80,}$/;

/** `mongodb+srv://user:password@host`: the password, then the first host. */
const CONNECTION_URL_RE =
  /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|mariadb|rediss?|amqps?|mssql|sqlserver):\/\/[^\s:/?#@"'`]*:([^\s/"'`]{8,})@([^\s/:,?#@"'`]+)/gi;
/** Text that stands for a password, or that a template fills in later. */
const NOT_A_PASSWORD_RE = /passw|change.?me|example|placeholder|secret|sample|your|x{4,}|\*{3,}|[<>{}$%]\w*[<>{}]|\$\{?\w|%[sd]/i;
/** Hosts nobody else can reach, and hosts that exist only in documentation. */
const NOT_A_REAL_HOST_RE =
  /^(?:localhost|0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)|(?:^|\.)example\.|\.(?:example|internal|local|localhost|invalid|test)$|(?:^|[.-])(?:your|my-?host|host|hostname|x{3,})[\d.-]|[<>{}$%]/i;

/**
 * Where a database or queue URL with a real password in it starts, or -1. The host has
 * to be one other people could reach: `postgres://app:app@db:5432` in a compose file
 * opens nothing outside that machine.
 */
export const connectionUrlWithPassword = (text: string): number => {
  if (!text.includes("://")) return -1;
  for (const m of text.matchAll(CONNECTION_URL_RE)) {
    const [, password, host] = m as unknown as [string, string, string];
    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password) || NOT_A_PASSWORD_RE.test(password)) continue;
    if (host.includes(".") && !NOT_A_REAL_HOST_RE.test(host)) return m.index;
  }
  return -1;
};

/** A PEM private-key header — an unambiguous committed-key signal. */
export const PEM_PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/;

/** Strip surrounding quotes and a trailing `# comment` from an env/yaml value. */
export const cleanValue = (raw: string): string => {
  let v = raw.trim();
  // Drop an inline comment only when the value isn't quoted.
  if (!/^["']/.test(v)) v = v.replace(/\s+#.*$/, "").trim();
  v = v.replace(/^["']|["']$/g, "").trim();
  return v;
};

/**
 * Decide whether a `name = value` assignment (from source, env, or config) is a
 * committed secret. Returns a short reason, or null when it's safe/placeholder.
 */
export const secretInAssignment = (name: string | null, value: string): string | null => {
  if (value.length < 8) return null;
  if (KEY_PREFIX_RE.test(value) || PROVIDER_KEY_INLINE_RE.test(value)) {
    return "a recognizable provider key";
  }
  if (PLACEHOLDER_RE.test(value)) return null;
  if (!looksSecretLike(value)) return null;
  if (name && SECRET_NAME_RE.test(name)) return `a secret-shaped key (\`${name}\`)`;
  return null;
};
