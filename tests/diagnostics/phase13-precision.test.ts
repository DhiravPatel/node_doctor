/** Precision pairs measured on the corpus: each silent case was a real finding on correct code. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { runTextScan } from "../../src/core/text-scan.ts";
import { migrationAddNotNullWithoutDefault } from "../../src/diagnostics/migrations/migration-add-not-null-without-default.ts";
import { noSecretInConfigFile } from "../../src/diagnostics/secrets/no-secret-in-config-file.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const ACE = `import { BaseCommand } from "@adonisjs/core/ace";`;

describe("no-unbounded-module-cache: keys an app has few of", () => {
  const R = "no-unbounded-module-cache";
  test("silent on locales, currencies and table names", () => {
    expectSilent(R, "const f = new Map(); function g(currency, locale) { const key = `${locale}|${currency}`; f.set(key, 1); }");
    expectSilent(R, `const c = new Map(); class M { load() { c.set(this.tableName, 1); } }`);
    expectSilent(R, `const s = new Map(); function ok(locale) { s.set(locale, true); }`);
  });
  test("silent in a command that exits", () => {
    expectSilent(R, `${ACE} const seen = new Set(); export default class X extends BaseCommand { async run() { seen.add(this.id); } }`);
  });
  test("fires when one part of the key is open, or the command stays alive", () => {
    expectFires(R, "const f = new Map(); function g(userId, locale) { f.set(`${locale}|${userId}`, 1); }");
    expectFires(R, `const f = new Map(); function g(req) { f.set(req.query.table, 1); }`);
    expectFires(R, `const f = new Map(); function g(locale, id) { f.set(locale, 1); f.set(id, 1); }`);
    expectFires(R, `${ACE} const seen = new Set(); export default class X extends BaseCommand { static options = { staysAlive: true }; async run() { seen.add(this.id); } }`);
  });
});

describe("no-stateful-global-regex-test: a fresh regex per call", () => {
  const R = "no-stateful-global-regex-test";
  test("silent when the function builds it and uses it once", () => {
    expectSilent(R, `export const ok = (s) => { const RE = /[ab]/g; return !RE.test(s); };`);
  });
  test("fires when it is used twice, or outlives the call", () => {
    expectFires(R, `export const ok = (a, b) => { const RE = /[ab]/g; return RE.test(a) && RE.test(b); };`);
    expectFires(R, `export const make = () => { const RE = /[ab]/g; return (s) => RE.test(s); };`);
    expectFires(R, `const RE = /[ab]/g; export const ok = (s) => RE.test(s);`);
  });
});

describe("no-nondeterministic-stable-key: one key for several steps", () => {
  const R = "no-nondeterministic-stable-key";
  test("silent when the key ties two writes together", () => {
    expectSilent(R, `async function f(v) { const idempotencyKey = randomUUID(); await save(v, idempotencyKey); await queue.enqueue({ idempotencyKey, v }); }`);
  });
  test("fires once on a single use, and a log line is not a second step", () => {
    const src = `async function f(v) { const idempotencyKey = randomUUID(); logger.info({ idempotencyKey }); await charge(v, { idempotencyKey }); }`;
    assert.equal(findingsFor(R, src).length, 1);
    expectFires(R, `async function f(v) { await charge(v, { idempotencyKey: randomUUID() }); }`);
  });
});

describe("no-unanchored-security-regex: the operator's own setting", () => {
  const R = "no-unanchored-security-regex";
  test("silent on a host taken from process.env", () => {
    expectSilent(R, `const uri = process.env.MONGO_URI; const host = uri.replace(/^x/, "").split("/")[0]; if (!/staging\\.example\\.com/.test(host)) throw new Error("no");`);
  });
  test("fires on a host from anywhere else", () => {
    expectFires(R, `function f(req) { const host = req.query.url.split("/")[2]; if (/staging\\.example\\.com/.test(host)) go(); }`);
    expectFires(R, `const host = lookup(process.env.NAME); if (/staging\\.example\\.com/.test(host)) go();`);
  });
});

describe("no-error-response-with-success-status: a page is not an envelope", () => {
  const R = "no-error-response-with-success-status";
  test("silent on a rendered view, fires on JSON", () => {
    expectSilent(R, `async function h({ response, view }) { try { await go(); } catch (err) { return response.send(await view.render("form", { error: err.message })); } }`);
    expectFires(R, `async function h({ response }) { try { await go(); } catch (err) { return response.send({ error: err.message }); } }`);
  });
});

describe("no-sensitive-data-in-logs: an Ace command's terminal", () => {
  const R = "no-sensitive-data-in-logs";
  const cmd = (log: string): string => `${ACE} export default class X extends BaseCommand { async run() { ${log} } }`;
  test("silent on this.logger in a command, fires elsewhere", () => {
    expectSilent(R, cmd("this.logger.info(`API Key: ${apiKey}`);"));
    expectFires(R, cmd("console.log(apiKey);"));
    expectFires(R, "class S { run() { this.logger.info(`API Key: ${apiKey}`); } }");
  });
});

const scanText = async (rule: typeof noSecretInConfigFile, name: string, content: string): Promise<number> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p13-"));
  try {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
    return (await runTextScan(dir, { textDiagnostics: [rule] })).length;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("migration-add-not-null-without-default: MySQL fills the rows itself", () => {
  const run = (name: string, sql: string) => scanText(migrationAddNotNullWithoutDefault, name, sql);
  test("silent on MySQL, except for date types", async () => {
    assert.equal(await run("migrations/1.sql", "ALTER TABLE t ADD COLUMN c varchar(36) CHARACTER SET utf8mb4 NOT NULL;"), 0);
    assert.equal(await run("migrations/mysql/1.sql", "ALTER TABLE t ADD COLUMN c int NOT NULL;"), 0);
    assert.equal(await run("migrations/mysql/1.sql", "ALTER TABLE t ADD COLUMN c datetime NOT NULL;"), 1);
  });
  test("fires on Postgres and on SQLite's backticks", async () => {
    assert.equal(await run("migrations/1.sql", `ALTER TABLE "t" ADD COLUMN "c" text NOT NULL;`), 1);
    assert.equal(await run("migrations/1.sql", "ALTER TABLE `t` ADD COLUMN `c` text NOT NULL;"), 1);
  });
});

describe("no-secret-in-config-file: a key made for a test", () => {
  const pem = `{ "privateKey": "-----BEGIN RSA PRIVATE KEY-----\\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu" }`;
  test("silent on a PEM fixture, fires on the same key in real config", async () => {
    assert.equal(await scanText(noSecretInConfigFile, "nodes/test/crypto.json", pem), 0);
    assert.equal(await scanText(noSecretInConfigFile, "config/crypto.json", pem), 1);
  });
  test("fires on a provider key even in a fixture", async () => {
    assert.equal(await scanText(noSecretInConfigFile, "test/user.json", `{ "Key": "${"AKIA" + "R4X3VE4ZALQYFEMT"}", "Other": "${"q7Zt0Vb3Lk9Xw2Rf6Ny1" + "Hc8Md5Pg4Sj0Ta7Ue3Bi"}" }`), 1);
    // The id alone is the public half of the key.
    assert.equal(await scanText(noSecretInConfigFile, "test/user.json", `{ "Key": "${"AKIA" + "R4X3VE4ZALQYFEMT"}" }`), 0);
  });
});
