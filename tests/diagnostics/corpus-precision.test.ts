/**
 * False positives found by classifying error-severity corpus findings, each
 * paired with the nearest real defect, which must keep firing.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectFires, expectSilent } from "../helpers.ts";
import { scanProject } from "../../src/core/scan.ts";
import { looksVendoredLibrary } from "../../src/core/config.ts";
import { classifyFileContext } from "../../src/core/file-context.ts";

const scanFiles = async (files: Record<string, string>): Promise<string[]> => {
  const root = await mkdtemp(join(tmpdir(), "nd-precision-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
    const report = await scanProject({ rootDirectory: root });
    return report.findings.map((f) => `${f.diagnostic} ${f.normalizedFilePath}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("request handlers: `get` and `all` are ordinary words", () => {
  const R = "no-sync-io-in-request-path";
  test("silent in callbacks nothing serves a request with", () => {
    expectSilent(R, `await Promise.all(names.map(async (n) => { fs.readFileSync(n); }));`);
    expectSilent(R, `http.get("http://localhost/x", () => { fs.readFileSync("a"); });`);
    expectSilent(R, `const v = this.cache.get("key", () => fs.readFileSync("a"));`);
    expectSilent(R, `db.all("SELECT * FROM t", () => { fs.readFileSync("a"); });`);
  });
  test("fires in every real registration form", () => {
    expectFires(R, `app.get("/x", (req, res) => { fs.readFileSync("a"); });`);
    expectFires(R, `app.all("*", asyncHandler(async (q, s) => { fs.readFileSync("a"); }));`);
    expectFires(R, `router.route("/x").get((q, s) => { fs.readFileSync("a"); });`);
    expectFires(R, `app.use((q, s, next) => { fs.readFileSync("a"); });`);
    expectFires(R, `app.get("/x", async (q, s) => { await Promise.all(ids.map(async (i) => fs.readFileSync(i))); });`);
  });
});

describe("no-express4-removed-api: own keys, on the request itself", () => {
  const R = "no-express4-removed-api";
  test("silent on inherited method names and on nested values", () => {
    expectSilent(R, `app.post("/x", (req, res) => { parse(req.rawBody.toString()); });`);
    expectSilent(R, `const n = response.statusCode.toString(); const h = req.hasOwnProperty("x");`);
    expectSilent(R, `const v = req.validator.param("id");`);
  });
  test("fires on the removed calls", () => {
    expectFires(R, `app.get("/x", (req, res) => { find(req.param("id")); });`);
    expectFires(R, `app.get("/x", (req, res) => { res.status(200).sendfile("a"); });`);
  });
});

describe("no-tainted-sink-via-helper: `RegExp#exec` is not a shell", () => {
  const run = (body: string): Promise<string[]> =>
    scanFiles({
      "package.json": `{"name":"x","dependencies":{"express":"4"}}`,
      "src/helper.js": `import { exec } from "node:child_process";\nexport function helper(value) { ${body} }\n`,
      "src/app.js": `import { helper } from "./helper.js";\napp.get("/x", (req, res) => { helper(req.query.d); res.end(); });\n`,
    });
  test("silent for a regex, fires for child_process", async () => {
    const hit = (ids: string[]): boolean => ids.some((id) => id.startsWith("no-tainted-sink-via-helper"));
    assert.equal(hit(await run(`return /^(\\d+)$/.exec(value.trim());`)), false);
    assert.equal(hit(await run(`return db.exec(value);`)), false);
    assert.equal(hit(await run(`return exec(value);`)), true);
  });
});

describe("no-weak-hash-for-password: judged by what is hashed", () => {
  const R = "no-weak-hash-for-password";
  test("silent when a password is only nearby", () => {
    expectSilent(R, `function me(user) { return { emailMd5: createHash("md5").update(user.email).digest("hex"), hasPassword: !!user.password }; }`);
    expectSilent(R, `function put(body, credentials) { sign(credentials); headers["Content-MD5"] = createHash("md5").update(body).digest("base64"); }`);
    expectSilent(R, `function key(credentials) { return createHash("sha1").update(JSON.stringify({ credentials })).digest("base64"); }`);
    expectSilent(R, "function digest(auth, realm) { return createHash('md5').update(`${auth.user}:${realm}:${auth.password}`).digest('hex'); }");
  });
  test("fires when the password is the input, or the result", () => {
    expectFires(R, `app.post("/l", (req) => createHash("md5").update(req.body.password).digest("hex"));`);
    expectFires(R, `function f(user) { const h = createHash("sha1"); h.update(user.password); return h.digest("hex"); }`);
    expectFires(R, `function f(user) { const input = user.password + user.salt; return createHash("md5").update(input).digest("hex"); }`);
    expectFires(R, `function f(user) { const generatedPassword = createHash("md5").update(user.email).digest("hex"); save(generatedPassword); }`);
  });
});

describe("no-missing-await-on-query: some calls return no promise", () => {
  const R = "no-missing-await-on-query";
  test("silent for callbacks and synchronous stores", () => {
    expectSilent(R, `connection.query(sql, function (err, rows) { done(rows); });`);
    expectSilent(R, `conn.execute({ sqlText, complete: (err, _, rows) => done(rows) });`);
    expectSilent(R, `pool.on("connection", (connection) => { connection.query("SET time_zone = '+00:00'"); });`);
    expectSilent(R, `db.transaction(() => { repo.insert(project); });`);
    expectSilent(R, `function f(p) { repo.insert(p); const row = repo.findById(p.id); return row.name; }`);
  });
  test("fires where a promise really floats", () => {
    expectFires(R, `db.transaction(async (tx) => { db.insert(project); });`);
    expectFires(R, `async function f(p) { repo.insert(p); const row = await repo.findById(p.id); return row.name; }`);
    expectFires(R, `async function f(p) { repo.insert(p); const q = repo.findById(p.id); q.then(log); }`);
    expectFires(R, `bus.on("tick", () => { db.user.update({ data }); });`);
  });
});

describe("no-listener-added-per-request: emitters that die with the request", () => {
  const R = "no-listener-added-per-request";
  const h = (body: string): string => `app.get("/x", async (q, s) => { ${body} });`;
  test("silent for nested responses and values obtained in the handler", () => {
    expectSilent(R, h(`ctx.response.response.on("close", stop);`));
    expectSilent(R, h(`const [meta, file] = await load(q); file.stream.on("end", done);`));
  });
  test("fires for a shared emitter", () => {
    expectFires(R, h(`bus.on("tick", go);`));
    expectFires(R, h(`services.events.on("tick", go);`));
  });
});

describe("no-path-traversal: directories the server chose", () => {
  const R = "no-path-traversal";
  test("silent", () => {
    expectSilent(R, `async function run(ctx) { return path.join(ctx.workDir, "out.json"); }`);
    expectSilent(R, `async function h(req) { const config = await read(req.user.id); return path.resolve(config.backup_folder); }`);
  });
  test("fires on request data, beside such a directory or not", () => {
    expectFires(R, `async function run(ctx) { return path.join(ctx.workDir, ctx.query.name); }`);
    expectFires(R, `async function h(req) { return path.join(config.root, req.body.dir); }`);
  });
});

describe("no-sql-template-interpolation: assembled from literals", () => {
  const R = "no-sql-template-interpolation";
  test("silent when every write to every piece is a literal", () => {
    expectSilent(R, "function f(id) { const c = ['a = ?']; if (id) c.push('b = ?'); const w = c.join(' AND '); return db.query(`SELECT * FROM t WHERE ${w}`, [id]); }");
    expectSilent(R, "const COLS = ['x', 'y']; function sel(cols) { return cols.map((c) => `d(${c})`).join(', '); } function f() { return db.query(`SELECT ${sel(COLS)} FROM t`); }");
    expectSilent(R, "function f(d) { let w = 'a = ?'; if (d) w += ' AND b = ?'; return db.query(`SELECT * FROM t WHERE ${w}`, [d]); }");
    expectSilent(R, "function f(d) { const dir = d ? 'ASC' : 'DESC'; return db.query(`SELECT * FROM t ORDER BY a ${dir}`); }");
    expectSilent(R, "function f() { return db.query(`SELECT Id FROM ${Tables.CONTACT} LIMIT 1`); }");
    expectSilent(R, "function f(t) { return db.query(`SHOW COLUMNS FROM ${escapeSqlIdentifier(t)}`); }");
  });
  const BUILDER = (push: string): string =>
    "function where(f) { const c = ['a = ?']; const params = [f.a]; if (f.b) { " + push + " params.push(f.b); } return { sql: c.join(' AND '), params }; } function run(f) { const { sql, params } = where(f); return db.query(`SELECT * FROM t WHERE ${sql}`, params); }";
  test("follows a clause builder in the same file, property by property", () => {
    expectSilent(R, BUILDER("c.push('b = ?');"));
    expectFires(R, BUILDER("c.push('b = ' + f.b);"));
    expectFires(R, BUILDER("c.push('b = ?');").replace("const { sql, params }", "const { params: sql, params }"));
    expectSilent(R, "function sub() { return 'SELECT id FROM o WHERE d > ?'; } function f(p) { return db.query(`SELECT COUNT(*) FROM (${sub()}) AS x`, p); }");
    expectFires(R, "function sub(t) { return 'SELECT id FROM ' + t; } function f(t) { return db.query(`SELECT COUNT(*) FROM (${sub(t)}) AS x`); }");
    expectFires(R, "function where(f) { return { sql: 'a = ?', ...f }; } function f(q) { const { sql } = where(q); return db.query(`SELECT * FROM t WHERE ${sql}`); }");
  });
  test("fires when a single write is not", () => {
    expectFires(R, "function f(req) { const c = ['a = ?']; c.push(`b = '${req.query.b}'`); return db.query(`SELECT * FROM t WHERE ${c.join(' AND ')}`); }");
    expectFires(R, "function f(d) { let w = 'a = 1'; w = d.where; return db.query(`SELECT * FROM t WHERE ${w}`); }");
    expectFires(R, "function f(d) { let w = 'a = 1'; ({ w } = d); return db.query(`SELECT * FROM t WHERE ${w}`); }");
    expectFires(R, "function f(d) { { const w = 'a'; use(w); } for (const w of d) { db.query(`SELECT * FROM t WHERE ${w}`); } }");
    expectFires(R, "function f(d) { return db.query(`SELECT * FROM t ORDER BY a ${d ? 'ASC' : d.dir}`); }");
    expectFires(R, "function f(email) { return conn.query(`SELECT Id FROM ${Tables.CONTACT} WHERE Email = '${email}'`); }");
  });
});

describe("no-query-in-loop: one statement per table", () => {
  const R = "no-query-in-loop";
  test("silent when the loop supplies the table name", () => {
    expectSilent(R, "async function f() { for (const table of tables) { await db.query(`TRUNCATE TABLE \"${table}\" CASCADE`); } }");
    expectSilent(R, "async function f() { for (const e of entries) { const sql = `DELETE FROM \\`${e.table}\\``; await db.execute(sql); } }");
  });
  test("fires when it supplies a value, or the table is fixed", () => {
    expectFires(R, "async function f() { for (const id of ids) { await db.query(`SELECT * FROM users WHERE id = ${id}`); } }");
    expectFires(R, "async function f(table) { for (const id of ids) { await db.query(`DELETE FROM ${table} WHERE id = ?`, [id]); } }");
  });
});

describe("file context", () => {
  test("attack-only rules are relaxed in tests; credentials and bugs are not", () => {
    const at = { filePath: "test/db.test.ts" };
    const sql = "async function f(t) { await db.query(`DELETE FROM ${t}`); }";
    expectSilent("no-sql-template-interpolation", sql, at);
    expectFires("no-sql-template-interpolation", sql, { filePath: "src/db.ts" });
    expectFires("no-missing-await-on-query", `async function f() { db.user.create({ data }); }`, at);
  });
  test("a tool's config file is not a server; an application's is", () => {
    assert.equal(classifyFileContext("apps/web/vite.config.ts", ""), "tooling");
    assert.equal(classifyFileContext("vitest.unit.config.mts", ""), "tooling");
    assert.equal(classifyFileContext("src/database.config.ts", ""), "source");
    const middleware = `export default { configureServer(s) { s.middlewares.use((req, res) => { fs.readFileSync("a"); }); } };`;
    expectSilent("no-sync-io-in-request-path", middleware, { filePath: "vite.config.js" });
    expectFires("no-sync-io-in-request-path", middleware, { filePath: "src/server.js" });
  });
  test("infrastructure rules skip test fixtures, not real infrastructure", async () => {
    const tf = `resource "aws_s3_bucket" "b" {\n  acl = "public-read"\n}\n`;
    const ids = await scanFiles({ "package.json": `{"name":"x"}`, "infra/main.tf": tf, "tests/fixtures/main.tf": tf });
    assert.deepEqual(ids.filter((id) => id.startsWith("no-public-cloud-storage")), ["no-public-cloud-storage infra/main.tf"]);
  });
});

describe("bundled output", () => {
  const line = `var a=${"b(1),".repeat(600)}0;`;
  test("a hashed name and a machine-length line together mark a small bundle", () => {
    assert.equal(looksVendoredLibrary(line, "public/assets/landing-CeHXhRNP.js"), true);
    assert.equal(looksVendoredLibrary(line, "trace/index.Bx16ehp1.js"), true);
  });
  test("neither alone does, so a small unanalyzable file is still surfaced", () => {
    assert.equal(looksVendoredLibrary(line, "src/user-settings.js"), false);
    assert.equal(looksVendoredLibrary(line, "src/handler.js"), false);
    assert.equal(looksVendoredLibrary("const a = 1;\n", "src/landing-CeHXhRNP.js"), false);
  });
});

describe("no-query-in-loop: a list of statements cannot be batched", () => {
  const R = "no-query-in-loop";
  test("silent when the loop supplies the SQL itself", () => {
    expectSilent(R, `async function f() { for (const stmt of statements) { await db.query(stmt); } }`);
    expectSilent(R, `async function f() { for (const m of migrations) { await db.execute(m.sql, m.params); } }`);
    expectSilent(R, `async function f() { for (let i = 0; i < queries.length; i++) { const { query, values } = queries[i]; await db.execute(query, values); } }`);
    expectSilent(R, `async function f() { for (const stmt of statements) { const s = /x/.test(stmt) ? stmt.replace("a", "b") : stmt; await db.query(s); } }`);
  });
  test("fires when the SQL is written in the code", () => {
    expectFires(R, `async function f() { for (const o of orders) { await db.query("SELECT * FROM items WHERE order_id = ?", [o.id]); } }`);
    expectFires(R, "async function f() { for (const o of orders) { const sql = `SELECT * FROM items WHERE order_id = ${o.id}`; await db.query(sql); } }");
    expectFires(R, `const SQL = "SELECT 1 FROM t WHERE id = ?"; async function f() { for (const o of orders) { await db.query(SQL, [o.id]); } }`);
    expectFires(R, `async function f() { for (const id of ids) { await db.user.findUnique(id); } }`);
    expectFires(R, `async function f() { for (const o of orders) { const { sql, params } = build(o.id); await db.query(sql, params); } }`);
  });
});

describe("no-prototype-pollution: a fresh object under the key takes the write", () => {
  const R = "no-prototype-pollution";
  const handler = (body: string): string => `app.post("/x", (req, res) => { const out = {}; const k = req.body.k; ${body} });`;
  test("silent when the same key was just assigned a new object", () => {
    expectSilent(R, handler(`out[k] = {}; out[k].count = 1;`));
    expectSilent(R, handler(`out[k] = { n: 0 }; for (let r = 1; r < 5; r++) { out[k][names[r]] = r; }`));
    expectSilent(R, handler(`out[req.body.id] = {}; log(k); out[req.body.id].x = 1;`));
  });
  test("fires when `__proto__` would skip or undo the assignment", () => {
    expectFires(R, handler(`if (!out[k]) out[k] = {}; out[k].count = 1;`));
    expectFires(R, handler(`if (out[k] === undefined) { out[k] = {}; } out[k].count = 1;`));
    expectFires(R, handler(`out[k] = out[k] || {}; out[k].count = 1;`));
    expectFires(R, handler(`out[k] = 5; out[k].count = 1;`));
    expectFires(R, `app.post("/x", (req, res) => { const out = {}; let k = req.body.a; out[k] = {}; k = req.body.b; out[k].count = 1; });`);
    expectFires(R, handler(`out[k].count = 1; out[k] = {};`));
  });
});

describe("no-sql-template-interpolation: arithmetic is a number", () => {
  const R = "no-sql-template-interpolation";
  test("silent on a computed offset", () => {
    expectSilent(R, "const offset = (page - 1) * size; db.query(`SELECT * FROM t LIMIT ${Number.parseInt(n, 10)} OFFSET ${offset}`);");
  });
  test("fires on +, which concatenates", () => {
    expectFires(R, "const offset = page + size; db.query(`SELECT * FROM t OFFSET ${offset}`);");
  });
});
