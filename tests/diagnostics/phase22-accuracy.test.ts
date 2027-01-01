/**
 * Phase 22: findings that were wrong on real projects, and the look-alikes that must
 * keep firing. Every silent case is paired with one that differs only in the fact
 * the rule is supposed to judge.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";
import { classifyFileContext, isRelaxedInContext } from "../../src/core/file-context.ts";
import { createdTablesIn, analyzeMigration } from "../../src/diagnostics/migrations/context.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

let root = "";
before(async () => void (root = await mkdtemp(join(tmpdir(), "nd-p22-"))));
after(() => rm(root, { recursive: true, force: true }));

let n = 0;
const project = async (files: Record<string, string>): Promise<string> => {
  const dir = join(root, `p${n++}`);
  for (const [path, text] of Object.entries({ "package.json": '{"name":"app","dependencies":{"express":"4","mysql2":"3"}}', ...files })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
};

const linesOf = async (dir: string, rule: string, options: { only?: string[]; cache?: boolean } = {}): Promise<string[]> => {
  const { only, ...rest } = options;
  const report = await scanProject({ rootDirectory: dir, ...rest, ...(only ? { only: only.map((f) => join(dir, f)) } : {}) });
  return report.findings.filter((f) => f.diagnostic === rule).map((f) => `${f.normalizedFilePath}:${f.line}`);
};

const FANOUT = "no-unbounded-promise-all";
const SQL = "no-sql-template-interpolation";

const helper = (body: string): string => `
export class Media {
  protected base(host) { return (host || "").replace(/\\/+$/, ""); }
  async imageUrl(key) { ${body} }
}`;
const controller = `
import { Media } from "./media.js";
export class Ads extends Media {
  async list(rows) {
    return Promise.all(rows.map(async (row) => ({ ...row, url: await this.imageUrl(row.key) })));
  }
}`;

describe("no-unbounded-promise-all reads the helper before blaming it", () => {
  it("is silent when an inherited async helper only builds a string", async () => {
    const dir = await project({ "media.js": helper('try { return `${this.base(process.env.CDN)}/${key}`; } catch (e) { console.error(e); throw e; }'), "ads.js": controller });
    assert.deepEqual(await linesOf(dir, FANOUT), []);
  });

  it("fires when the same helper sends a request", async () => {
    const dir = await project({ "media.js": helper("return (await fetch(`${this.base(process.env.CDN)}/${key}`)).url;"), "ads.js": controller });
    assert.deepEqual(await linesOf(dir, FANOUT), ["ads.js:5"]);
  });

  it("fires when the helper starts work without awaiting it, or wraps it in a promise", async () => {
    for (const body of ["audit.record(key); return key;", "return new Promise((done) => queue.add(key, done));", "return await key;"]) {
      const dir = await project({ "media.js": helper(body), "ads.js": controller });
      assert.deepEqual(await linesOf(dir, FANOUT), ["ads.js:5"], body);
    }
  });

  it("fires when the helper is in a package it cannot read", async () => {
    const dir = await project({ "ads.js": controller.replace("./media.js", "@acme/media") });
    assert.deepEqual(await linesOf(dir, FANOUT), ["ads.js:5"]);
  });

  it("follows a helper through a second one, and stops at one that queries", async () => {
    const files = (last: string) => ({
      "a.js": 'import { sign } from "./b.js"; export const run = (rows) => Promise.all(rows.map((x) => sign(x)));',
      "b.js": 'import { path } from "./c.js"; export async function sign(x) { return await path(x.key); }',
      "c.js": last,
    });
    assert.deepEqual(await linesOf(await project(files("export const path = async (k) => `/x/${encodeURIComponent(k)}`;")), FANOUT), []);
    assert.deepEqual(await linesOf(await project(files("export const path = async (k) => (await db.files.findOne({ k })).path;")), FANOUT), ["a.js:1"]);
  });

  it("judges a nested Promise.all by its own callback", async () => {
    const files = (inner: string) => ({
      "media.js": helper("return `/cdn/${key}`;"),
      "ads.js": controller.replace("await this.imageUrl(row.key)", `await Promise.all(row.image_ids.map(async (i) => ${inner}))`),
    });
    assert.deepEqual(await linesOf(await project(files("({ url: await this.imageUrl(i) })")), FANOUT), []);
    assert.equal((await linesOf(await project(files("({ url: await axios.get(i) })")), FANOUT)).length, 2);
  });

  it("does not mistake recursion for proof", async () => {
    const dir = await project({ "a.js": "async function walk(n) { return walk(n.next); }\nexport const run = (rows) => Promise.all(rows.map((x) => walk(x)));" });
    assert.deepEqual(await linesOf(dir, FANOUT), ["a.js:2"]);
  });

  it("treats a database `find` as work and an array `find` as not", async () => {
    const file = (body: string) => ({ "a.js": `const pick = async (x) => { ${body} };\nexport const run = (rows) => Promise.all(rows.map((x) => pick(x)));` });
    assert.deepEqual(await linesOf(await project(file("return x.tags.find((t) => t.on);")), FANOUT), []);
    assert.deepEqual(await linesOf(await project(file("return Model.find({ x });")), FANOUT), ["a.js:2"]);
  });

  it("gives the same answer for a changed-files scan, a cached scan and a full scan", async () => {
    const dir = await project({ "media.js": helper("return `/cdn/${key}`;"), "ads.js": controller });
    assert.deepEqual(await linesOf(dir, FANOUT, { only: ["ads.js"] }), []);
    assert.deepEqual(await linesOf(dir, FANOUT, { cache: true }), []);
    // The helper changes; the cached file that calls it does not.
    await writeFile(join(dir, "media.js"), helper("return (await fetch(key)).url;"));
    assert.deepEqual(await linesOf(dir, FANOUT, { cache: true }), ["ads.js:5"]);
    assert.deepEqual(await linesOf(dir, FANOUT, { only: ["ads.js"] }), ["ads.js:5"]);
  });

  it("reads a helper in the same file when only one file is given", () => {
    const code = (body: string) => `const url = async (k) => ${body};\nexport const run = (rows) => Promise.all(rows.map((x) => url(x)));`;
    expectSilent(FANOUT, code("`/x/${k}`"));
    expectFires(FANOUT, code("fetch(k)"));
  });
});

describe("no-sql-template-interpolation follows a builder", () => {
  const clause = (piece: string): string => `
const { shared } = require("./shared");
function build(search, alias = "o") {
  let sql = "";
  const params = [];
  if (!search) return { sql, params };
  const { sql: more, params: p } = shared(search.filters, alias);
  sql += more;
  params.push(...p);
  sql += \` AND \\\`\${alias}\\\`.type = ?\`;
  return { sql, params };
}
exports.report = async (pool, search) => {
  const { sql: where, params } = build(search, "o");
  return pool.execute(\`SELECT id FROM orders o WHERE o.shop = ? \${where}\`, [1, ...params]);
};
exports.piece = ${piece};`;
  const shared = (add: string): string => `
exports.shared = function (filters, table) {
  let sql = "";
  const params = [];
  for (const f of filters) { ${add} params.push(f.value); }
  return { sql, params };
};`;

  it("is silent when a shared builder in another file only adds fixed text", async () => {
    const dir = await project({ "report.js": clause("1"), "shared.js": shared("sql += ` AND \\`${table}\\`.created >= ?`;") });
    assert.deepEqual(await linesOf(dir, SQL), []);
  });

  it("fires when that builder joins a value into the text", async () => {
    const dir = await project({ "report.js": clause("1"), "shared.js": shared("sql += ` AND ${f.field} >= ?`;") });
    assert.deepEqual(await linesOf(dir, SQL), ["report.js:15"]);
  });

  const list = (caller: string, tail = ""): string => `
const SIZES = [25, 50];
function pageSize(v) { const n = parseInt(v, 10); return SIZES.includes(n) ? n : 25; }
async function rows(pool, view, limit) {
  const by = view === "customer" ? "phone" : "id";
  return pool.execute(\`SELECT \${by} FROM orders GROUP BY \${by} LIMIT \${limit}\`);
}
${caller}${tail}`;

  it("judges a private function's parameter by what its callers pass", () => {
    expectSilent(SQL, list("exports.a = (req) => rows(pool, req.body.view, pageSize(req.body.size));"));
    expectFires(SQL, list("exports.a = (req) => rows(pool, req.body.view, req.body.size);"));
    // One careless caller among careful ones is enough.
    expectFires(SQL, list("exports.a = (req) => rows(pool, 1, pageSize(2)); exports.b = (req) => rows(pool, 1, req.body.size);"));
  });

  it("does not trust a function that other files can call", () => {
    const caller = "exports.a = () => rows(pool, 1, 25);";
    expectSilent(SQL, list(caller));
    expectFires(SQL, list(caller, "\nexports.rows = rows;"));
    expectFires(SQL, list(caller, "\nrouter.get('/x', rows);"));
  });

  it("watches an array of clauses that is handed to a function", async () => {
    const code = (add: string, call = "add(conds, req.query)"): string =>
      `${add}\napp.get("/x", (req, res) => { const conds = ["a = 1"]; ${call}; return db.query(\`SELECT * FROM t WHERE \${conds.join(" AND ")}\`); });`;
    expectSilent(SQL, code("function add(list) { list.push('b = 2'); }"));
    expectSilent(SQL, code("", "console.log(conds)"));
    expectFires(SQL, code("function add(list, q) { list.push(`b = '${q.b}'`); }"));
    // In another file: read when the project is scanned.
    const files = (body: string) => ({ "a.js": code('import { add } from "./add.js";'), "add.js": `export const add = (list, q) => { ${body} };` });
    assert.deepEqual(await linesOf(await project(files("list.push('b = 2');")), SQL), []);
    assert.deepEqual(await linesOf(await project(files("list.push(`b = '${q.b}'`);")), SQL), ["a.js:2"]);
  });

  it("reads a closure instead of trusting its arguments", () => {
    const code = (type: string) => `async function load(cols, req) { const pick = (cast) => (cast ? ${type} : "id"); return db.query(\`SELECT \${pick(true)} FROM t\`); }`;
    expectSilent(SQL, code('"CAST(id AS TEXT)"'));
    expectFires(SQL, code("req.query.expr"));
  });

  it("accepts a clause extended with itself, but not with data", () => {
    const code = (add: string) => `async function f(q) { let w = "a = ?"; w = w + ${add}; return db.query(\`SELECT * FROM t WHERE \${w}\`, [1]); }`;
    expectSilent(SQL, code('" AND b = 1"'));
    expectFires(SQL, code('" AND b = " + q.b'));
  });
});

describe("no-db-connection-per-request", () => {
  const RULE = "no-db-connection-per-request";
  const handler = (head: string, body: string): string => `${head}\napp.post("/x", async (req, res) => { ${body} });`;

  it("knows a database client from another kind of client", () => {
    expectSilent(RULE, handler('import Client from "ssh2-sftp-client";', "const c = new Client(); await c.connect({ host: 'a' });"));
    expectSilent(RULE, handler('import net from "node:net";', "const c = net.createConnection({ port: 1 });"));
    expectFires(RULE, handler('import { Client } from "pg";', "const c = new Client({ host: 'a' });"));
    expectFires(RULE, handler('import { Client } from "@acme/db";', "const c = new Client();"));
    expectFires(RULE, handler('import { PrismaClient } from "@acme/data";', "const c = new PrismaClient();"));
  });

  it("allows testing the credentials a user typed in", () => {
    const connect = (host: string) => handler('const mysql = require("mysql2/promise");', `const { h, u } = req.body; const c = await mysql.createConnection({ host: ${host}, user: ${host === "h" ? "u" : "process.env.U"} });`);
    expectSilent(RULE, connect("h"));
    expectFires(RULE, connect("process.env.H"));
  });
});

describe("browser code is not judged as a server", () => {
  const store = 'import { create } from "zustand";\nconst ok = typeof window !== "undefined";\nexport const out = () => fetch(`${import.meta.env.VITE_API}/out`);';

  it("a `typeof window` guard does not make a browser package's file server code", () => {
    assert.equal(classifyFileContext("src/store/auth.ts", store, true), "browser");
    assert.equal(classifyFileContext("src/store/auth.ts", store, false), "source");
    assert.equal(classifyFileContext("src/x.ts", `import fs from "node:fs";\n${store}`, true), "source");
  });

  it("no-dead-async is for server code", () => {
    assert.equal(isRelaxedInContext("no-dead-async", "browser"), true);
    assert.equal(isRelaxedInContext("no-dead-async", "source"), false);
  });

  it("`credentials: \"include\"` does not prove a browser: cal.com's signup handler sends it from the server", () => {
    expectFires("require-fetch-timeout", 'await fetch(`${api}/link`, { method: "POST", credentials: "include" });');
  });
});

describe("a password stored as plain text is named as that", () => {
  const RULE = "no-timing-unsafe-secret-compare";
  const login = (compare: string, from = "await User.findOne({ email })"): string =>
    `const login = async (req, res) => { const { email, password } = req.body; const user = ${from}; if (${compare}) return res.status(401).end(); };`;

  it("says to hash it, as an error", () => {
    const [found] = expectFires(RULE, login("user.password !== password"));
    assert.match(found!.message, /stored as plain text/);
    assert.match(found!.recommendation, /bcrypt|argon2/);
    assert.equal(found!.severity, "error");
  });

  it("keeps the timing advice when the value is not the caller's own text or not a stored record", () => {
    for (const code of [login("user.password !== hashedPassword"), login("user.password !== password", "decryptCredential(row)")]) {
      const [found] = findingsFor(RULE, code);
      assert.match(found!.message, /timing oracle/, code);
      assert.equal(found!.severity, "warn");
    }
  });
});

describe("small precision fixes", () => {
  it("a table of regular expressions is not a table of tokens", () => {
    const rule = "no-hardcoded-secret-literal";
    expectSilent(rule, "const help = [{ token: '(?<name>abc)', desc: 'Named group' }, { token: '(?:abc)', desc: 'Group' }];");
    expectFires(rule, "const conf = { token: 'q7Zk29xLmP4vTt81' };");
    expectFires(rule, "const conf = { password: '(?<name>abc)9' };");
  });

  it("a table rebuilt and renamed in one migration is new under its final name", () => {
    const created = (sql: string) => [...createdTablesIn(analyzeMigration("db/migrations/0002_x.sql", sql)!)].sort();
    assert.deepEqual(created('CREATE TABLE "units_new" (id serial);\nDROP TABLE "units";\nALTER TABLE "units_new" RENAME TO "units";'), ["units", "units_new"]);
    assert.deepEqual(created('ALTER TABLE "old_units" RENAME TO "units";'), []);
  });
});
