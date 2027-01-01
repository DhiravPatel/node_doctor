import { defineTextDiagnostic } from "../../core/text-scan.ts";
import { PROVIDER_KEY_INLINE_RE, PEM_PRIVATE_KEY_RE, META_TOKEN_RE, isLoneAwsKeyId, connectionUrlWithPassword } from "../../core/secret-patterns.ts";

/**
 * A recognizable provider key or private key hardcoded in a config, CI, or IaC
 * file (YAML, JSON, TOML, Dockerfile, `*.tfvars`, …). Only unambiguous provider
 * shapes fire (`sk_live_…`, `AKIA…`, `ghp_…`, `AIza…`, a PEM block), so a
 * `${{ secrets.X }}` reference or an env placeholder never trips it.
 *
 * ❌ docker-compose.yml:  AWS_SECRET_ACCESS_KEY: AKIAIOSFODNN7EXAMPLE…
 * ❌ config.yml:          apiKey: sk_live_<24-char live key>
 * ❌ seed.json:           "page_access_token": "EAAG…"        // a Meta token, as a whole quoted value
 * ❌ seed.json:           "token": "eyJhbGci….eyJ1c2Vy….…"    // a signed token under a token's name
 * ❌ values.yaml:         url: mongodb+srv://app:<password>@db.acme.io/prod
 * ✅ ci.yml:              token: ${{ secrets.NPM_TOKEN }}
 *
 * The last three shapes have no prefix that settles it alone, so each asks for more:
 *  - a Meta token has to be the whole quoted value. Base64 in SVG and wasm holds the
 *    letters `EAA` by chance hundreds of times in the corpus, never as a quoted value;
 *  - a JWT needs a JSON key ending in `token` or `secret`, and a payload that is neither
 *    Supabase's `anon` role, which ships to browsers, nor the jwt.io sample. Whether it
 *    has expired is not asked, because the answer would change from one day to the next;
 *  - a connection URL needs a password that looks real and a host others can reach.
 * In a test an AWS key id counts only when a secret key stands in the same file: the id
 * alone opens nothing. The other three are not looked for in tests, samples or API descriptions, and a data export with
 * hundreds of rows is reported once: the file is what has to go.
 */
/** A PEM block in a test fixture is a key made for the test. A provider key there may be live. */
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|__fixtures__|fixtures?|e2e)\/|\.(?:test|spec)\.[a-z]+$/i;
/** `templates/` is not here: Helm deploys what is in it. */
const SAMPLE_PATH_RE = /(?:^|[/._-])(?:examples?|samples?|mocks?|openapi|swagger|postman)(?:[/._-]|$)|\.(?:template|tmpl)(?:\.|$)/i;
/** The first lines of an OpenAPI or Postman document, whatever the file is called. */
const API_DESCRIPTION_RE = /["']?(?:openapi|swagger|_postman_id)["']?\s*:/;

const PROVIDER_KEY_ALL = new RegExp(PROVIDER_KEY_INLINE_RE.source, PROVIDER_KEY_INLINE_RE.flags.replace("g", "") + "g");

/** A database export is JSON and often large. A YAML or Dockerfile this long is generated. */
const MAX_BYTES = 256 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;

const QUOTED_META_RE = /(["'])(EAA[A-Za-z0-9]{80,})\1/;
const JWT_FIELD_RE = /"([^"]{1,80})"\s*:\s*"eyJ[\w-]{8,}\.(eyJ[\w-]{8,})\.[\w-]{20,}"/g;
const OPEN_KEY_RE = /anon|publishable|public|example|sample/i;

/** The part of a JWT that anyone can read, or null when it is not one. */
const jwtPayload = (part: string): Record<string, unknown> | null => {
  try {
    const claims: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return claims !== null && typeof claims === "object" ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const DAY_SECONDS = 86_400;
/** Issued for a day or less: whoever finds the file finds it dead. Read off the token, not the clock. */
const isShortLived = (claims: Record<string, unknown>): boolean => {
  const issued = claims.iat ?? claims.orig_iat;
  return typeof claims.exp === "number" && typeof issued === "number" && claims.exp - issued <= DAY_SECONDS;
};

/** Firebase's client files. Google documents the `AIza` key in them as an identifier that ships in every app. */
const FIREBASE_CLIENT_RE = /(?:^|\/)google-services\.json$/i;

/** Where a signed token somebody could still use starts, or -1. */
const committedJwt = (line: string): number => {
  // Minified JSON holds many fields on one line.
  for (const m of line.matchAll(JWT_FIELD_RE)) {
    if (!/(?:token|secret)$/i.test(m[1]!) || OPEN_KEY_RE.test(m[1]!)) continue;
    const claims = jwtPayload(m[2]!);
    if (claims && Object.keys(claims).length > 0 && claims.role !== "anon" && !isShortLived(claims) && String(claims.sub) !== "1234567890") return line.indexOf("eyJ", m.index);
  }
  return -1;
};

const committedMetaToken = (line: string): number => {
  const m = QUOTED_META_RE.exec(line);
  return m && META_TOKEN_RE.test(m[2]!) ? m.index + 1 : -1;
};

const committedUrl = (line: string): number => (/^\s*(?:#|\/\/)/.test(line) ? -1 : connectionUrlWithPassword(line));

/** A shape reported once per file: some text the file must contain, where a line holds it, and what to say. */
interface Shape {
  hint: string;
  find: (line: string) => number;
  message: string;
}

const ONCE_PER_FILE: Shape[] = [
  {
    hint: "EAA",
    find: committedMetaToken,
    message:
      "A Meta (Facebook, WhatsApp or Instagram) access token is written in this file. Whoever can read the file can act as that page or business account until the token is revoked. Revoke it, and check the rest of the file: only the first one is reported.",
  },
  {
    hint: '"eyJ',
    find: committedJwt,
    message:
      "A signed token (JWT) is written in this file. Whoever can read the file can use it until it expires, and some never do. Revoke it, and check the rest of the file: only the first one is reported.",
  },
  {
    hint: "://",
    find: committedUrl,
    message:
      "A connection URL with its password is written in this file. Whoever can read the file can log in to that server. Inject the URL as a secret and change the password. Only the first one in the file is reported.",
  },
];

export const noSecretInConfigFile = defineTextDiagnostic({
  id: "no-secret-in-config-file",
  title: "Hardcoded secret in a config or CI file",
  severity: "error",
  category: "Security",
  tags: ["secrets"],
  files: [
    "**/*.yml",
    "**/*.yaml",
    "**/*.json",
    "**/*.toml",
    "**/*.ini",
    "**/*.tfvars",
    "**/*.conf",
    "**/Dockerfile",
    "**/Dockerfile.*",
  ],
  maxBytes: MAX_JSON_BYTES,
  recommendation:
    "Move the secret out of the committed config into an injected secret (CI secret store, environment variable, or secret manager) and reference it. Never commit a provider key or private key.",
  scan: (ctx) => {
    const { content, normalizedFilePath: path } = ctx;
    if (content.length > MAX_BYTES && !/\.json$/i.test(path)) return;
    const lines = content.split("\n");
    const isTest = TEST_PATH_RE.test(path);
    const isFirebaseClient = FIREBASE_CLIENT_RE.test(path);
    const isSample = isTest || SAMPLE_PATH_RE.test(path) || API_DESCRIPTION_RE.test(content.slice(0, 2_000));
    let wanted = isSample ? [] : ONCE_PER_FILE.filter((shape) => content.includes(shape.hint));
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      // A presigned URL carries the access key ID in `X-Amz-Credential=`. The ID
      // identifies the key and is public by design; the secret never appears there.
      const m = [...line.matchAll(PROVIDER_KEY_ALL)].find(
        (hit) =>
          !(isTest && isLoneAwsKeyId(hit[0], content)) && !(isFirebaseClient && hit[0].includes("AIza")) && !/Credential(?:=|%3D)$/i.test(line.slice(Math.max(0, hit.index - 20), hit.index)),
      );
      if (m) {
        ctx.report({
          line: i + 1,
          column: (m.index ?? 0) + 1,
          message: "A recognizable provider key is hardcoded in this config/CI file — inject it as a secret instead.",
        });
        continue;
      }
      if (!isTest && PEM_PRIVATE_KEY_RE.test(line)) {
        ctx.report({ line: i + 1, message: "A PEM private key is embedded in this config file — remove and rotate it." });
        continue;
      }
      for (const shape of wanted) {
        const at = shape.find(line);
        if (at < 0) continue;
        ctx.report({ line: i + 1, column: at + 1, message: shape.message });
        wanted = wanted.filter((other) => other !== shape);
      }
    }
  },
});
