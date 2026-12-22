import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

/**
 * Regressions for two false positives our own dogfooding caught: node.doctor
 * firing on the very code that implements its detectors. A false positive is a
 * bug in the diagnostic, so these pin the corrected behaviour in both directions.
 */

// Assembled so this file never contains a scannable provider-key literal.
const LEAKED = `sk_${"live"}_51H8xR2eZvKYlo9aBcDeFgHiJ`;

describe("no-hardcoded-secret-literal: prefix constants are not credentials", () => {
  test("fires on a real key (prefix + material)", () => {
    expectFires("no-hardcoded-secret-literal", `const k = "${LEAKED}";`);
  });
  test("silent on a bare provider prefix — detector code, no key material", () => {
    expectSilent("no-hardcoded-secret-literal", `const p = "sk_live_";`);
    expectSilent("no-hardcoded-secret-literal", `const q = "github_pat_";`);
  });
  test("still fires on a secret-named value with entropy", () => {
    expectSilent("no-hardcoded-secret-literal", `const password = "changeme";`);
    expectFires("no-hardcoded-secret-literal", `const password = "S3cr3t!longEnoughValue";`);
  });
  test("silent on a natural-language value with interior whitespace (a label, not a secret)", () => {
    // A credential token is a single contiguous string; a value with a space is
    // prose that merely sits in a secret-shaped field.
    expectSilent("no-hardcoded-secret-literal", `const credentials = "Credential files";`);
    expectSilent("no-hardcoded-secret-literal", `const apiKey = "See the wiki for setup steps";`);
    expectSilent("no-hardcoded-secret-literal", `const token = { "secret-content": "Files containing a secret" };`);
  });
});

describe("no-redos-prone-regex: an optional group cannot backtrack catastrophically", () => {
  test("fires on a genuinely nested quantifier", () => {
    expectFires("no-redos-prone-regex", `const re = /^(\\w+)*$/;`);
    expectFires("no-redos-prone-regex", `const re = /^(.*)*$/;`);
  });
  test("silent on an optional group containing a quantifier — matches at most once", () => {
    expectSilent("no-redos-prone-regex", `const re = /^\\d+\\.\\d+(?:[-+][0-9A-Za-z.]+)?$/;`);
  });
  test("silent on an ordinary single quantifier", () => {
    expectSilent("no-redos-prone-regex", `const re = /^\\w+$/;`);
  });
});

/**
 * Corpus-measured regressions (64k files). Before this pass 736 findings fired;
 * the silencing cases below are each a shape copied from a real wrong finding,
 * and the firing cases are each a real credential shape from the same corpus
 * (values altered). Every exclusion is pinned in BOTH directions.
 */
describe("no-hardcoded-secret-literal: identifiers, references and fixtures are not credentials", () => {
  const R = "no-hardcoded-secret-literal";

  test("still fires on real credential shapes in source", () => {
    expectFires(R, `const RML_PASSWORD = 'Password123$'`);
    expectFires(R, `const HDFC_API_KEY = 'yGpI3WZybfe4nG3NbiGTIulxFXtDt3GEz36AkivjQy3ZGXjj'`);
    expectFires(R, `const APP_SECRET = 'pp-bridge-cfg-9f3a1e72b84c2d56'`);
    expectFires(R, `urlConfig.password = "Billing@Example"`);
    expectFires(R, `const AUTH_PASSWORD = 'PRAYOSHAWBS123'`);
  });

  test("a _KEY name is a secret unless the word before it is token/password/credential", () => {
    expectFires(R, `const SECRET_KEY = 'q8Zr!x2LmPw9'`);
    expectFires(R, `const JWT_SECRET_KEY = 'a8f5f167f44f4964e6c998dee827110c'`);
    expectFires(R, `const PRIVATE_KEY = 'MIIEvQIBADANBgkqhkiG9w0B'`);
    expectSilent(R, `const ACCESS_TOKEN_KEY = "aiml.access_token"`);
    expectSilent(R, `const TOKEN_KEY = "route_mobile_jwt"`);
  });

  test("silent on identifier-shaped values: event names, header names, maps, fetch options", () => {
    expectSilent(R, `fetch(u, { credentials: "same-origin" })`);
    expectSilent(R, `const m = { 'token.confirmed': 'SUBSCRIPTION_ACTIVATED' }`);
    expectSilent(R, `const m = { 'gallabox-credentials': 'crm_integrations' }`);
    expectSilent(R, `var cancel_password_id = '#cancel_password'`);
    expectSilent(R, `const headers = { apiKey: "x-track-api-key" }`);
    expectSilent(R, `const bucket_name_token = "app-builds/token/"`);
  });

  test("silent on names that locate a credential rather than hold it", () => {
    expectSilent(R, `const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token"`);
    expectSilent(R, `const CRON_SECRET_HEADER = "x-cron-secret"`);
    expectSilent(R, `const GMAIL_CLIENT_SECRET_ENV = "GMAIL_OAUTH_CLIENT_SECRET"`);
    expectSilent(R, `const DIALER_CALL_TOKEN_PREFIX = "dialer_call."`);
  });

  test("silent on redaction markers and template references; a bcrypt hash still fires", () => {
    expectSilent(R, `const x = { access_token: "[REDACTED]" }`);
    expectSilent(R, `const x = { cbm_access_token: "$account.cbm_access_token" }`);
    expectSilent(R, `const creds = { password: "={{$credentials.password}}" }`);
    expectSilent(R, `const cfg = { api_token: "{{ secrets.apiToken }}" }`);
    expectFires(R, `const password_hash = "$2b$10$xyzabcdefghijkl"`);
    expectFires(R, `const cfg = { api_token: "9fA3kQ7mZ2pL8vB4xT6w" }`);
  });

  test("in a test file, hand-written fixtures are silent but a generated key still fires", () => {
    const spec = { filePath: "tests/unit/a.spec.ts" };
    expectSilent(R, `const TOKEN = "ACEFONE-TEST-TOKEN-0000000000wxyz"`, spec);
    expectSilent(R, `const SECRET = "s3cr3t-value"`, spec);
    expectSilent(R, `const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz012345"`, spec);
    expectSilent(R, `const access_token = "fake-access-token-12345"`, { filePath: "src/a.test.ts" });
    expectFires(R, `const INTERNAL_API_KEY = '${"a0231fed5fe9495d49c78071"}${"7006aa8422f15d49a943ecafdd11b9340b4bda5d"}'`, {
      filePath: "tests/functional/a.spec.ts",
    });
    // The same fixture in production source is NOT excused.
    expectFires(R, `const SECRET = "s3cr3t-value"`);
  });

  test("the generic sk- prefix needs real key length; Stripe prefixes keep the short floor", () => {
    expectSilent(R, `const apiKey = "${"sk-"}first-1111"`, { filePath: "tests/unit/a.spec.ts" });
    expectSilent(R, `const k = "${"sk-"}secret-9876"`);
    expectFires(R, `const k = "${"sk-"}proj-Ab3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d"`);
    expectFires(R, `const k = "${LEAKED}"`);
  });
});

describe("no-hardcoded-secret-literal: key paths, self-naming fields, announced fakes", () => {
  const R = "no-hardcoded-secret-literal";
  const spec = { filePath: "src/core/process/env.test.ts" };

  test("silent on an i18n/config key path, even with camelCase segments", () => {
    expectSilent(R, `const errors = { contains_secret: 'creditCards.errors.contains_secret' }`);
    expectSilent(R, `const labels = { token_unreadable: 'integrations.errorCode.token_unreadable' }`);
  });

  test("silent when the value is a field name containing the binding's own secret word", () => {
    expectSilent(R, `const map = { password: 'newPassword', new_password: 'newPassword' }`);
    expectSilent(R, `const map = { current_password: 'currentPassword' }`);
    // A digit or symbol means it is not a field name.
    expectFires(R, `const map = { password: 'newPassword1!' }`);
    // A letters-only value that does NOT name the field is still a password.
    expectFires(R, `const cfg = { password: 'hunterTwoXyz' }`);
  });

  test("in a test file, a provider-shaped key that announces it is fake is silent", () => {
    expectSilent(R, `const env = { GITHUB_TOKEN: '${"ghp_"}FAKEtokenFAKEtokenFAKEtokenFAKEtoken12' }`, spec);
    expectSilent(R, `const id = '${"AKIA"}IOSFODNN7EXAMPLE'`, spec);
    expectSilent(R, `const s = '${"ghp_"}0123456789abcdefghijklmnopqrstuvwxyzAB'`, spec);
    // A random-looking provider key in a test still fires.
    expectFires(R, `const s = '${"ghp_"}Zr8Qm2Lx7Vb4Nc9Tp1Hd6Kf3Ws5Jy0Ga8Ue2Ri'`, spec);
    // And outside tests an "example" key is still reported (pinned behaviour).
    expectFires(R, `const client = { key: "${"sk_live_"}EXAMPLE_not_a_real_key" };`);
  });
});
