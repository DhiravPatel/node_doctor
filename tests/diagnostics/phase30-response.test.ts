/** Causes found by judging samples of the secret, response and network rules. Every value here is invented. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const scan = async (files: Record<string, string>, rule: string, root = ".") => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p30-"));
  try {
    for (const [name, code] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    return (await scanProject({ rootDirectory: join(dir, root) })).findings.filter((f) => f.diagnostic === rule);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Looks generated, opens nothing. Joined so that no scanner takes this file for a leak. */
const GENERATED = ["q7Zr9Lm2Xv", "B4nT8wYc6H", "pJ3sDf5GuK"].join("");
const AWS_ID = ["AKIA", "Q7ZR9LM2XVB4NT8W"].join("");
const AWS_SECRET = [GENERATED, "a1/Vb9+Eo2"].join("");
const EMPTY_JWT = ["eyJhbGciOiJIUzI1NiJ9", "e30", "q7Zr9Lm2XvB4nT8wYc6HpJ3sDf5GuK"].join(".");

describe("no-substring-host-check", () => {
  const R = "no-substring-host-check";
  test("silent when a match only changes how the address is written", () => {
    expectSilent(R, `const f = (urls) => urls.map((url) => { if (url.includes("github.com") && url.includes("/blob/")) { return url.replace("github.com", "raw.githubusercontent.com").replace("/blob/", "/"); } return url; });`);
    expectSilent(R, `const raw = (url) => (url.includes("github.com") ? url.replace("github.com", "raw.githubusercontent.com") : url);`);
    expectSilent(R, `function next() { let url = app.pollUrl || fallback; if (url.indexOf("http://a.example.com") !== -1) { app.pollUrl = "https://b.example.com/"; } }`);
  });
  test("fires when a value that does not match is refused, or something else is written", () => {
    expectFires(R, `function f(url) { if (url.includes("github.com")) { return url.replace("/blob/", "/raw/"); } throw new Error("bad host"); }`);
    expectFires(R, `function f(url) { if (url.includes("github.com")) { return url; } return null; }`);
    expectFires(R, `function next() { let url = app.pollUrl; if (url.indexOf("http://a.example.com") !== -1) { app.trusted = true; } }`);
  });
  test("an origin is told what is wrong with an origin", () => {
    const [found] = expectFires(R, `window.addEventListener("message", (event) => { if (!event.origin.endsWith("trusted.com")) return; go(event.data); });`);
    assert.match(found!.message, /https:\/\/eviltrusted\.com/);
    assert.doesNotMatch(found!.message, /userinfo/i);
    expectSilent(R, `if (!event.origin.endsWith(".trusted.com")) return;`);
    assert.match(expectFires(R, `if (event.origin.startsWith("https://trusted.com")) go();`)[0]!.message, /USERINFO/);
  });
});

describe("no-disabled-tls-verification: a certificate checked by hand", () => {
  const R = "no-disabled-tls-verification";
  test("silent for a raw connection whose `authorized` is read", () => {
    expectSilent(R, `const socket = tls.connect({ host, port, rejectUnauthorized: false }); socket.once("secureConnect", () => done({ trusted: socket.authorized, why: socket.authorizationError }));`);
  });
  test("fires when nobody reads it, or when it is an HTTPS agent", () => {
    expectFires(R, `const socket = tls.connect({ host, port, rejectUnauthorized: false }); socket.write(secret);`);
    expectFires(R, `const agent = new https.Agent({ rejectUnauthorized: false }); log(socket.authorized);`);
  });
});

describe("no-weak-hash-for-password: a name for a keyed value", () => {
  const R = "no-weak-hash-for-password";
  test("silent when the input holds a server secret", () => {
    expectSilent(R, "const generatedPassword = createHash('md5').update(`${user.email}${process.env.APP_ENCRYPTION_KEY}`).digest('hex');");
  });
  test("silent in a function about passwords too, when every part says what it is", () => {
    expectSilent(R, "async function setPassword(user) { const old = createHash('md5').update(`${user.email}${process.env.APP_ENCRYPTION_KEY}`).digest('hex'); }");
    expectFires(R, "function hashPassword(pw) { return createHash('md5').update(`${pw}${process.env.APP_ENCRYPTION_KEY}`).digest('hex'); }");
  });
  test("fires for the password itself, peppered or not", () => {
    expectFires(R, "const hashed = createHash('md5').update(`${password}${process.env.PEPPER_KEY}`).digest('hex');");
    expectFires(R, "const generatedPassword = createHash('md5').update(`${user.email}${user.id}`).digest('hex');");
  });
});

describe("secret-in-env-fallback", () => {
  test("the default password of a local Postgres is not a secret", () => {
    expectSilent("secret-in-env-fallback", `const password = process.env.DB_PASSWORD ?? "postgres";`);
    expectFires("secret-in-env-fallback", `const password = process.env.DB_PASSWORD ?? "postgres-${"K7"}q2x";`);
  });
});

describe("no-hardcoded-secret-literal", () => {
  const R = "no-hardcoded-secret-literal";
  const inTest = { filePath: "/repo/tests/a.spec.ts" };
  test("silent when the comment beside the value says it is no secret", () => {
    expectSilent(R, `// fake key for local runs\nconst API_KEY = "${GENERATED}";`);
    expectSilent(R, `const API_KEY = "${GENERATED}"; // not a real key`);
    expectSilent(R, `// An installed app ships this value.\n// (the client secret is obviously not treated as a secret.)\nconst OAUTH_CLIENT_SECRET = "${GENERATED}";`);
    expectSilent(R, `const env = {\n  // dummy keys for testing\n  PUBLIC_KEY:\n    "abc",\n  PRIVATE_KEY: "${GENERATED}",\n};`);
  });
  test("fires when the comment is about something else", () => {
    expectFires(R, `// TODO: replace the fake key\nconst API_KEY = "${GENERATED}";`);
    expectFires(R, `// fake key for local runs\nconst LOCAL_KEY = "abc";\nconst API_KEY = "${GENERATED}";`);
    expectFires(R, `// fake keys for testing\nconst a = 1;\n\nconst API_KEY = "${GENERATED}";`);
    expectFires(R, `// the key of the billing service\nconst API_KEY = "${GENERATED}";`);
  });
  test("a labelled key that really signs something is still reported there", () => {
    const found = findingsFor(R, `import crypto from "node:crypto";\n// dummy secret\nconst SECRET_KEY = "${GENERATED}";\nexport const sign = (b) => crypto.createHmac("sha256", SECRET_KEY).update(b).digest("hex");`);
    assert.deepEqual(found.map((f) => f.line), [4]);
  });
  test("a token with an empty payload is nobody's", () => {
    expectSilent(R, `const ACCESS_TOKEN = "${EMPTY_JWT}";`);
    expectFires(R, `const ACCESS_TOKEN = "${EMPTY_JWT.replace(".e30.", "." + Buffer.from('{"sub":"u1"}').toString("base64url") + ".")}";`);
  });
  test("in a test, a value that cannot belong to a running server", () => {
    expectSilent(R, `const TEST_SECRET = "${GENERATED}";`, inTest);
    expectSilent(R, `const TOKEN = "${GENERATED}";`, { filePath: "/repo/src/VerifyPage.test.tsx" });
    expectSilent(R, `export const LINK_TOKEN = "${GENERATED}";`, { filePath: "/repo/src/tests/groupsFixtures.ts" });
    expectSilent(R, `const env = { DATABASE_URL: "postgresql://postgres:@localhost:5450/app", JWT_SECRET: "${GENERATED}" };`, inTest);
    expectSilent(R, `import { defineConfig } from "@playwright/test"; export const TOKEN = "studio-test-token-4318";`, { filePath: "/repo/playwright.studio.config.ts" });
    expectFires(R, `const INTERNAL_API_KEY = "${GENERATED}";`, inTest);
    expectFires(R, `const env = { DATABASE_URL: "postgresql://db.acme.io/app", JWT_SECRET: "${GENERATED}" };`, inTest);
  });
  test("an AWS key id counts in a test only beside its secret", () => {
    expectSilent(R, `const tags = [{ Key: "${AWS_ID}", Value: "x" }];`, inTest);
    expectFires(R, `const aws = { id: "${AWS_ID}", other: "${AWS_SECRET}" };`, inTest);
    expectFires(R, `const aws = { id: "${AWS_ID}" };`);
  });
  test("the password of a seeded test user", () => {
    expectSilent(R, `const TEST_PASSWORD = "password123";`);
    expectFires(R, `const ADMIN_PASSWORD = "Welcome@4821";`);
    expectFires(R, `const TEST_PASSWORD = "${GENERATED}";`);
  });
});

describe("no-secret-in-config-file", () => {
  const R = "no-secret-in-config-file";
  test("a lone AWS key id in a test, and a token with an empty payload", async () => {
    const lines = async (files: Record<string, string>) => (await scan({ "package.json": "{}", "a.ts": "export {};", ...files }, R)).length;
    assert.equal(await lines({ "test/flow.json": `{ "Key": "${AWS_ID}" }` }), 0);
    assert.equal(await lines({ "test/flow.json": `{ "Key": "${AWS_ID}", "v": "${AWS_SECRET}" }` }), 1);
    assert.equal(await lines({ "config/app.json": `{ "Key": "${AWS_ID}" }` }), 1);
    assert.equal(await lines({ "config/app.json": `{ "token": "${EMPTY_JWT.replace(".e30.", ".eyAgICAgICAgfQ.")}" }` }), 0);
  });
});

describe("require-fetch-timeout: a limit set in another package of the workspace", () => {
  const R = "require-fetch-timeout";
  const call = `import axios from "axios"; export const load = (id: string) => axios.get("https://api.acme.io/" + id);`;
  const workspace = (core: string, apiDeps: object, coreFile = "src/http.ts"): Record<string, string> => ({
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    "package.json": "{}",
    "packages/api/package.json": JSON.stringify({ name: "api", ...apiDeps }),
    "packages/api/src/load.ts": call,
    "packages/core/package.json": JSON.stringify({ name: "@acme/core", dependencies: { axios: "1.12.0" } }),
    [`packages/core/${coreFile}`]: core,
  });
  const LIMIT = `import axios from "axios";\naxios.defaults.timeout = 300000;\n`;
  const uses = { dependencies: { axios: "1.12.0", "@acme/core": "workspace:*" } };
  const count = async (files: Record<string, string>) => (await scan(files, R, "packages/api")).length;

  test("silent when the package is loaded with this one", async () => {
    assert.equal(await count(workspace(LIMIT, uses)), 0);
  });
  test("silent in a plugin whose only host loads it, and not when a second host does not", async () => {
    const plugin = workspace(LIMIT, { dependencies: { axios: "1.12.0" }, devDependencies: { "@acme/core": "workspace:*" } });
    const host = { "packages/host/package.json": JSON.stringify({ name: "host", dependencies: { api: "workspace:*", "@acme/core": "workspace:*" } }) };
    const other = { "packages/other/package.json": JSON.stringify({ name: "other", dependencies: { api: "workspace:*" } }) };
    assert.equal(await count({ ...plugin, ...host }), 0);
    assert.equal(await count({ ...plugin, ...host, ...other }), 1);
  });
  test("fires when it is not, or when the limit is not set at load time", async () => {
    assert.equal(await count(workspace(LIMIT, { dependencies: { axios: "1.12.0" } })), 1);
    assert.equal(await count(workspace(LIMIT, { dependencies: { axios: "1.12.0" }, devDependencies: { "@acme/core": "workspace:*" } })), 1);
    assert.equal(await count(workspace(`import axios from "axios";\nexport const setup = () => {\n  axios.defaults.timeout = 5000;\n};`, uses)), 1);
    assert.equal(await count(workspace(LIMIT.replace("300000", "0"), uses)), 1);
    assert.equal(await count(workspace(LIMIT, uses, "test/http.ts")), 1);
  });
});

describe("no-error-response-with-success-status: a documented contract", () => {
  const R = "no-error-response-with-success-status";
  const controller = (comment: string) => `${comment}\nexport default class Ads { async list(req, res) { try { res.json(await load()); } catch (err) { return res.status(200).json({ status: false, error: err.message }); } } }`;
  test("silent when the class promises a 200 for every answer", () => {
    expectSilent(R, controller("/**\n * Every endpoint returns HTTP 200 with either\n *   {status: true, data} on success, or {status: false, error} on failure.\n */"));
  });
  test("fires when it says something else about 200", () => {
    expectFires(R, controller("/** Lists the ads. Returns 200 with the rows. */"));
    expectFires(R, controller("/** TODO: every endpoint returns 200, also on failure. This is wrong. */"));
    expectFires(R, controller(""));
  });
});

describe("no-math-random-for-token: one value, one finding", () => {
  const R = "no-math-random-for-token";
  test("a password built in several steps is reported once", () => {
    const found = findingsFor(R, `function make() { let password = ""; password += pick[Math.floor(Math.random() * 26)]; for (let i = 0; i < 8; i++) password += all[Math.floor(Math.random() * 62)]; return password; }`);
    assert.equal(found.length, 1);
  });
  test("two variables are each reported, also under one name", () => {
    assert.equal(findingsFor(R, `function a(kind) { if (kind === "x") { const otp = Math.random() * 1e6; send(otp); } else { const otp = Math.random() * 1e6; mail(otp); } }`).length, 2);
    assert.equal(findingsFor(R, `function a() { const token = Math.random().toString(36); const otp = Math.random() * 1e6; return [token, otp]; }`).length, 2);
    assert.equal(findingsFor(R, `function a() { const token = Math.random().toString(36); return token; } function b() { const token = Math.random().toString(36); return token; }`).length, 2);
  });
});

describe("no-timing-unsafe-secret-compare: a one-time code", () => {
  const R = "no-timing-unsafe-secret-compare";
  test("silent for a short code that expires", () => {
    expectSilent(R, `if (row.otp !== otp) throw new Error("wrong code");`);
    expectSilent(R, `const ok = storedOtp === String(inputOtp);`);
  });
  test("fires for the key such codes are made from, and for a token", () => {
    expectFires(R, `if (row.otpSecret !== otpSecret) throw new Error("no");`);
    expectFires(R, `if (apiToken !== expectedToken) throw new Error("no");`);
  });
});

describe("no-trust-proxy-true: `enable` is `set` with true", () => {
  const R = "no-trust-proxy-true";
  const express = { capabilities: ["express"] };
  test("fires for `app.enable`, and not for other settings", () => {
    expectFires(R, `app.enable("trust proxy");`, express);
    expectSilent(R, `app.enable("view cache");`, express);
    expectSilent(R, `app.set("trust proxy", 1);`, express);
  });
});
