/**
 * Phase 26, the rules with few findings each: causes that a hand check of 394 of their
 * findings on 73 real projects turned up. Every silent case has a twin that still fires.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { looksVendoredLibrary } from "../../src/core/config.ts";
import { scanProject } from "../../src/core/scan.ts";
import type { Finding } from "../../src/core/types.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

let root = "";
before(async () => void (root = await mkdtemp(join(tmpdir(), "nd-p26s-"))));
after(() => rm(root, { recursive: true, force: true }));

let n = 0;
const scan = async (files: Record<string, string>, rule: string): Promise<Finding[]> => {
  const dir = join(root, `p${n++}`);
  for (const [path, text] of Object.entries({ "package.json": '{"name":"app","type":"module","dependencies":{"express":"4","pg":"8"}}', ...files })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  const report = await scanProject({ rootDirectory: dir });
  return report.findings.filter((f) => f.diagnostic === rule);
};
const count = async (files: Record<string, string>, rule: string, expected: number): Promise<void> =>
  assert.equal((await scan(files, rule)).length, expected, JSON.stringify(files));

describe("no-unbounded-module-cache: what the key is", () => {
  const RULE = "no-unbounded-module-cache";
  const cache = (params: string, key: string, before = "") => ({
    "src/cache.ts": `const cache = new Map<string, unknown>();\nexport function load(${params}) { ${before} const hit = cache.get(${key}); if (hit) return hit; const made = make(); cache.set(${key}, made); return made; }`,
  });
  it("silent for things a business has a fixed number of", async () => {
    await count(cache("tenantId: string", "tenantId"), RULE, 0);
    await count(cache("restaurant_id: number", "key", "const key = String(restaurant_id);"), RULE, 0);
    await count(cache("lang: string, code: string", "key", "const key = `${lang} ${code}`;"), RULE, 0);
    await count(cache("budget: string", "budget"), RULE, 0);
  });
  it("fires for users, tokens, the request, and names that say nothing", async () => {
    await count(cache("userId: string", "userId"), RULE, 1);
    await count(cache("lang: string, sessionToken: string", "key", "const key = `${lang} ${sessionToken}`;"), RULE, 1);
    await count(cache("req: Request", "req.query.region"), RULE, 1);
    await count(cache("req: Request", "region", "const region = req.query.region;"), RULE, 1);
    await count(cache("key: string", "key"), RULE, 1);
    await count(cache("row: Row", "hash(row)"), RULE, 1);
  });
});

describe("no-sync-io-in-request-path: one question to the file system", () => {
  const RULE = "no-sync-io-in-request-path";
  const handler = (body: string) => findingsFor(RULE, `app.get("/x", (req, res) => { ${body} });`);
  it("is one warning per function", () => {
    const found = handler("if (!fs.existsSync(dir)) fs.mkdirSync(dir); res.end();");
    assert.deepEqual(found.map((f) => f.severity), ["warn"]);
  });
  it("adds nothing beside a heavier call", () => {
    const found = handler('if (fs.existsSync(file)) res.end(fs.readFileSync(file, "utf8"));');
    assert.equal(found.length, 1);
    assert.equal(found[0]!.severity, "error");
    assert.match(found[0]!.message, /readFileSync/);
  });
  it("in a loop it is an error, each one", () => {
    assert.deepEqual(handler("for (const f of files) { if (fs.existsSync(f)) fs.unlinkSync(f); }").map((f) => f.severity), ["error", "error"]);
    assert.deepEqual(handler("files.forEach((f) => fs.statSync(f));").map((f) => f.severity), ["error"]);
  });
});

it("no-sync-bcrypt-in-request-path: a salt is sixteen random bytes", () => {
  const RULE = "no-sync-bcrypt-in-request-path";
  expectSilent(RULE, `app.post("/x", async (req, res) => { const salt = bcrypt.genSaltSync(10); res.json(await bcrypt.hash(req.body.pw, salt)); });`);
  expectFires(RULE, `app.post("/x", (req, res) => { res.json(bcrypt.hashSync(req.body.pw, bcrypt.genSaltSync(10))); });`);
});

it("no-disabled-tls-verification: an option ClickHouse's client never reads", () => {
  const RULE = "no-disabled-tls-verification";
  const from = (module: string) => `import { createClient } from "${module}";`;
  expectSilent(RULE, `${from("@clickhouse/client")} createClient({ url, tls: { rejectUnauthorized: false } as any });`);
  expectSilent(RULE, `${from("@clickhouse/client")} const tls = cloud ? { rejectUnauthorized: false } : {}; createClient({ url, tls });`);
  expectSilent(RULE, `${from("@clickhouse/client")} const t: any = cloud ? { rejectUnauthorized: false } : {}; createClient({ url, tls: t });`);
  expectFires(RULE, `${from("redis")} createClient({ url, tls: { rejectUnauthorized: false } });`);
  expectFires(RULE, `${from("@clickhouse/client")} createClient({ url, http_agent: new https.Agent({ rejectUnauthorized: false }) });`);
  expectFires(RULE, `${from("@clickhouse/client")} const tls = { rejectUnauthorized: false }; createClient({ url, tls }); https.get(url, tls);`);
  expectFires(RULE, `const a = a || { rejectUnauthorized: false };`);
});

describe("cors-credentials-reflect: AdonisJS cookies that stay home", () => {
  const RULE = "cors-credentials-reflect";
  const app = (sameSite: string, extra: Record<string, string> = {}) => ({
    "config/cors.ts": `import { defineConfig } from "@adonisjs/cors"; export default defineConfig({ enabled: true, origin: true, credentials: true });`,
    "config/app.ts": `export const http = defineConfig({ cookie: { httpOnly: true, sameSite: ${sameSite} } });`,
    ...extra,
  });
  it("silent when every cookie is lax or strict", async () => {
    await count(app("'lax'"), RULE, 0);
  });
  it("fires when one is not, and for Express", async () => {
    await count(app("'none'"), RULE, 1);
    await count(app("env.get('SAME_SITE')"), RULE, 1);
    await count(app("'lax'", { "app/login.ts": `response.cookie("sid", id, { sameSite: "none", secure: true });` }), RULE, 1);
    await count({ "config/cors.ts": app("''")["config/cors.ts"] }, RULE, 1);
    await count({ ...app("'lax'"), "config/cors.ts": `app.use(cors({ origin: true, credentials: true }));` }, RULE, 1);
  });
});

it("express-async-handler-unprotected: an inline handler that awaits a helper which cannot fail", async () => {
  const RULE = "express-async-handler-unprotected";
  const files = (helper: string) => ({
    "src/app.js": `import express from "express"; import { lookup } from "./lookup.js"; const app = express(); app.get("/x", async (req, res) => { const row = await lookup(req.query.id); res.json(row); });`,
    "src/lookup.js": helper,
  });
  await count(files("export async function lookup(id) { try { return await db.find(id); } catch (e) { console.error(e); return null; } }"), RULE, 0);
  await count(files("export async function lookup(id) { return await db.find(id); }"), RULE, 1);
});

it("dockerfile-copies-dotenv-into-image: one leak through two stages is one finding", async () => {
  const RULE = "dockerfile-copies-dotenv-into-image";
  const stages = (last: string) => ({ Dockerfile: `FROM node:22 AS builder\nCOPY .env ./\nFROM node:22\n${last}\nUSER node\n` });
  const found = await scan(stages("COPY --from=builder /app/.env ./"), RULE);
  assert.deepEqual(found.map((f) => f.line), [4]);
  assert.deepEqual((await scan(stages("COPY --from=0 /app/.env ./"), RULE)).map((f) => f.line), [4]);
  assert.deepEqual((await scan(stages("COPY --from=builder /app/dist ./"), RULE)).map((f) => f.line), [2]);
});

it("no-unreachable-code: a leftover return of true, false or null", () => {
  const RULE = "no-unreachable-code";
  expectSilent(RULE, "function f() { return save(); return false; }");
  expectSilent(RULE, "function f() { return save(); return undefined; }");
  expectFires(RULE, "function f() { return a; return b; }");
  expectFires(RULE, "function f() { return true; return false; }");
  expectFires(RULE, "function f() { return save(); log(); return false; }");
});

it("no-broken-sort-comparator: one parameter", () => {
  const RULE = "no-broken-sort-comparator";
  expectSilent(RULE, "rows.sort((a) => (a.pinned ? -1 : 1));");
  expectFires(RULE, "rows.sort((a) => (a.pinned ? 0 : 1));");
  assert.match(expectFires(RULE, "rows.sort((a) => a.total);")[0]!.message, /takes only one element/);
});

it("secret-in-env-fallback: refused at startup", () => {
  const RULE = "secret-in-env-fallback";
  const code = (guard: string) => `const secret = process.env.JWT_SECRET || "dev-only-key-123"; ${guard}`;
  expectSilent(RULE, code(`if (isProduction && secret === "dev-only-key-123") { throw new Error("set JWT_SECRET"); }`));
  expectSilent(RULE, code(`if (isProduction && secret === "dev-only-key-123") process.exit(1);`));
  expectFires(RULE, code(`if (isProduction && secret === "dev-only-key-123") { console.warn("set JWT_SECRET"); }`));
  expectFires(RULE, code(`if (isProduction && secret === "another-key-123") { throw new Error("set JWT_SECRET"); }`));
});

it("no-secret-in-config-file: Firebase's client file, and tokens issued for a day", async () => {
  const RULE = "no-secret-in-config-file";
  const google = JSON.stringify({ current_key: "AIza" + "SyD4x9Kq2Lm7Np3Rt6Vw8Yb1Zc5Fh0Gj2Qa" });
  await count({ "android/google-services.json": google }, RULE, 0);
  await count({ "config/keys.json": google }, RULE, 1);
  const jwt = (claims: object) => {
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    return JSON.stringify({ access_token: `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}.c2lnbmF0dXJlLXNpZ25hdHVyZS1zaWc` });
  };
  await count({ "seed.json": jwt({ user: 7, iat: 1_700_000_000, exp: 1_700_003_600 }) }, RULE, 0);
  await count({ "seed.json": jwt({ user: 7, iat: 1_700_000_000, exp: 1_800_000_000 }) }, RULE, 1);
  await count({ "seed.json": jwt({ user: 7, exp: 1_700_003_600 }) }, RULE, 1);
});

it("migrations: quoted schema names, and a type the column was added with", async () => {
  const INDEX = "migration-index-without-concurrently";
  const TYPE = "migration-column-type-rewrite";
  const file = (sql: string) => ({ "db/migrations/0002_a.sql": sql });
  const uuid = `CREATE TABLE z ("id" uuid DEFAULT gen_random_uuid(), "j" jsonb);\n`;
  await count(file(`${uuid}CREATE TABLE "parents" ("id" uuid DEFAULT gen_random_uuid(), "n" jsonb);\nCREATE INDEX "i" ON "public"."parents" ("n");\n`), INDEX, 0);
  const other = await scan(file(`${uuid}CREATE TABLE "parents" ("id" uuid DEFAULT gen_random_uuid(), "n" jsonb);\nCREATE INDEX "i" ON "public"."children" ("n");\n`), INDEX);
  assert.match(other[0]?.message ?? "", /`children`/);
  const change = "ALTER TABLE t ALTER COLUMN lic TYPE smallint;\n";
  await count(file(`${uuid}ALTER TABLE t ADD COLUMN IF NOT EXISTS lic smallint;\n${change}`), TYPE, 0);
  await count(file(`${uuid}ALTER TABLE t ADD COLUMN IF NOT EXISTS lic integer;\n${change}`), TYPE, 1);
  await count(file(`${uuid}ALTER TABLE t ADD COLUMN IF NOT EXISTS other smallint;\n${change}`), TYPE, 1);
});

it("no-prototype-pollution: a key checked against a list", () => {
  const RULE = "no-prototype-pollution";
  const code = (guard: string, after = "") => `app.post("/x", (req, res) => { let { kind, field } = req.body; kind = String(kind); ${guard} ${after} model[kind].total = 1; res.end(); });`;
  expectFires(RULE, code(""));
  expectSilent(RULE, code(`if (!["display", "video"].includes(kind)) { return res.status(400).end(); }`));
  expectFires(RULE, code(`if (!["display", "video"].includes(kind)) { console.warn(kind); }`));
  expectFires(RULE, code(`if (!["display", "constructor"].includes(kind)) return;`));
  expectFires(RULE, code(`if (!["display", "video"].includes(kind)) return;`, "kind = field;"));
});

it("a UMD wrapper as a minifier writes it", () => {
  assert.equal(looksVendoredLibrary(`!(function (a) { if ("function" == typeof define && define.amd) define(["jquery"], a); else a(jQuery); })(function (a) {});`), true);
  assert.equal(looksVendoredLibrary(`function isDefined(x) { return "function" == typeof x; }`), false);
});

it("no-uncleared-module-interval: a browser tab has no process to hold open", async () => {
  const RULE = "no-uncleared-module-interval";
  await count({ "public/updater.js": "setInterval(function () { check(); }, 10000);" }, RULE, 0);
  await count({ "src/updater.js": "setInterval(function () { check(); }, 10000);" }, RULE, 1);
});

it("no-unbounded-promise-all: a list of promises filled by forEach", () => {
  const RULE = "no-unbounded-promise-all";
  const code = (fill: string, list = "ids") => `export async function f(ids) { const jobs = []; ${list}.forEach((id) => { ${fill} }); await Promise.all(jobs); }`;
  expectFires(RULE, code("jobs.push(prisma.row.delete({ where: { id } }));"));
  expectFires(RULE, `export async function f(ids) { const jobs = []; ids.forEach((id) => jobs.push(fetch(url + id))); await Promise.all(jobs); }`);
  expectFires(RULE, code("const found = prisma.row.findMany({ where: { id } }); jobs.push(found);"));
  expectSilent(RULE, code("const next = id + 1; jobs.push(next);"));
  expectSilent(RULE, code("jobs.push(id + 1);"));
  expectSilent(RULE, code("jobs.push(limit(() => fetch(url + id)));"));
  expectSilent(RULE, code("jobs.push(fetch(url + id));", "ids.slice(0, 5)"));
  expectSilent(RULE, code("jobs.push(fetch(url + id));", '["a", "b"]'));
});
