/** SQL injection that was missed, and false alarms on SQL that is safe. Every silent case stands next to one that must keep firing. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent } from "../helpers.ts";

const SQL_RULES = new Set(["no-sql-template-interpolation", "no-tainted-sink-via-helper"]);

const scan = async (files: Record<string, string>) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p29-sql-"));
  try {
    for (const [name, code] of Object.entries(files)) await writeFile(join(dir, name), code);
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => SQL_RULES.has(f.diagnostic));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Lines marked `// BAD` must be reported, each once, and no other line may be. */
const check = async (files: Record<string, string>) => {
  const found = await scan(files);
  const marked = Object.entries(files).flatMap(([name, code]) => code.split("\n").flatMap((line, i) => (line.includes("// BAD") ? [`${name}:${i + 1}`] : [])));
  assert.deepEqual(found.map((f) => `${f.normalizedFilePath}:${f.line}`).sort(), marked.sort(), JSON.stringify(found.map((f) => f.message), null, 1));
  return found;
};

/** A handler with the request body as `d`. */
const handler = (name: string, body: string) => `exports.${name} = async (req, res) => { const d = req.body;\n${body}\n};\n`;

describe("filters gathered by a local function, then joined by another", () => {
  const list = (clean: string, run: string) => `export class T { async list({ request }: any) {
  const { bill } = request.body();
  const clean = (value: unknown) => ${clean};
  const build = (fs: string[], indent: string) => fs.length ? "\\n" + fs.map((f) => \`\${indent}AND \${f}\`).join("\\n" + indent) : "";
  const filters: string[] = []; const aliased: string[] = [];
  const add = (base: string, alias?: string) => { filters.push(base); aliased.push(alias ?? base); };
  const safe = clean(bill);
  if (safe) add(\`invoice_id = '\${safe}'\`, \`o.invoice_id = '\${safe}'\`);
  const where = \`WHERE a = 1 \${build(filters, "  ")}\`;
  const q = \`SELECT id FROM orders \${where}\`;
  ${run}
} }`;
  const DOUBLED = `String(value ?? "").trim().replace(/'/g, "''")`;
  const CLICKHOUSE = "await DbHelpers.getClickhouseData({ rawQuery: q });";

  test("raw text is found", async () => {
    assert.equal((await scan({ "x.ts": list(`String(value ?? "").trim()`, CLICKHOUSE) })).length, 1);
  });
  test("doubled quotes are no escape in ClickHouse, which also reads a backslash", async () => {
    assert.equal((await scan({ "x.ts": list(DOUBLED, CLICKHOUSE) })).length, 1);
  });
  test("the backslash is doubled too, or the database is another one", async () => {
    await check({ "x.ts": list(`String(value ?? "").replace(/\\\\/g, "\\\\\\\\").replace(/'/g, "''")`, CLICKHOUSE) });
    await check({ "x.ts": list(DOUBLED, "await db.execQuery(q);") });
  });
});

describe("text read through a schema", () => {
  const SCHEMA = `import { z } from "zod";
const text = z.union([z.string(), z.null()]).transform((val) => { if (val === null) return undefined; return String(val).trim(); }).optional();
export const schema = z.object({ bill: text, day: z.string().regex(/^\\d+$/), name: z.string().min(2), n: z.number() });`;

  test("an open string stays the caller's text; a pattern or a number does not", async () => {
    await check({
      "schema.ts": SCHEMA,
      "x.ts": `import { schema } from "./schema";
export const a = async (req, res) => { const { name, day, bill, n } = schema.parse(req.body);
  await db.runQuery(\`SELECT * FROM t WHERE day = '\${day}'\`);
  await db.runQuery(\`SELECT * FROM t WHERE n = \${n}\`);
  await db.runQuery(\`SELECT * FROM t WHERE name = '\${name}'\`); // BAD
  await db.runQuery(\`SELECT * FROM t WHERE bill = '\${bill}'\`); // BAD
};`,
    });
  });
});

describe("escaped quotes around a value that has none", () => {
  const common = `exports.esc = function (d) { if (d !== "" && d != null) { return d.toString().replace(/'/g, "''"); } else { return ""; } };
exports.quote = (d) => "'" + d.replace(/'/g, "''") + "'";
exports.execQuery = (q) => q;`;

  test("unquoted is open; quoted, a helper that adds the quotes, and a numeric guard are not", async () => {
    await check({
      "common.js": common,
      "x.js": `const common = require("./common");\n${[
        handler("a", `let where = "a = 1"; if (d.user) where += " AND user_id=" + common.esc(d.user);\ncommon.execQuery("SELECT * FROM t WHERE " + where); // BAD`),
        handler("b", `common.execQuery("SELECT * FROM t WHERE id='" + common.esc(d.id) + "' AND n=" + common.quote(d.n));`),
        handler("c", `if (d.user > 0) common.execQuery("SELECT * FROM t WHERE id=" + common.esc(d.user));`),
        handler("e", `common.execQuery("DELETE FROM t WHERE id = " + d.id.replace(/'/g, "''")); // BAD`),
      ].join("")}`,
    });
  });
});

describe("the caller's text taken a longer way", () => {
  test("a server default before the raw write, and a chained assignment", async () => {
    await check({
      "x.js": handler("a", `let until = today() + " 23:59:59"; let a = ""; let b = "";
if (d.form == 1) { a = b = d.from; until = d.to; }
db.execQuery("SELECT * FROM t WHERE x >= '" + a + "'"); // BAD
db.execQuery("SELECT * FROM t WHERE x <= '" + until + "'"); // BAD`),
      "y.js": handler("a", `let until = d.to; until = today();
db.execQuery("SELECT * FROM t WHERE x <= '" + until + "'");`),
    });
  });
  test("one raw piece in a list of pieces nothing is known about", async () => {
    await check({
      "x.js": handler("a", `const conds = []; if (d.n) conds.push("name = '" + d.n + "'"); conds.push(other(req));
const extra = conds.map((c) => \`AND \${c}\`).join(" ");
db.execQuery(\`SELECT * FROM t WHERE 1=1 \${extra}\`); // BAD`),
      "y.js": handler("a", `const conds = ["a = 1"]; if (d.n) conds.push("name = '" + Number(d.n) + "'");
const extra = conds.map((c) => \`AND \${c}\`).join(" ");
db.execQuery(\`SELECT * FROM t WHERE 1=1 \${extra}\`);`),
    });
  });
  test("a helper that decodes it, against one that cleans it", async () => {
    await check({
      "x.js": `const unhex = (h) => Buffer.from(h, "hex").toString();
const digits = (h) => h.replace(/[^0-9]/g, "");
${handler("a", `const id = unhex(d.id);\ndb.execQuery("SELECT * FROM t WHERE id = '" + id + "'"); // BAD`)}
${handler("b", `const id = digits(d.id);\ndb.execQuery("SELECT * FROM t WHERE id = '" + id + "'");`)}`,
    });
  });
  test("JSON.stringify keeps quotes, and of a number has none", async () => {
    await check({
      "x.js": handler("a", `db.execQuery("UPDATE t SET j='" + JSON.stringify({ u: d.user }) + "'"); // BAD
db.execQuery("UPDATE t SET j='" + JSON.stringify({ u: Number(d.user) }) + "'");`),
    });
  });
});

describe("a guard that settles the value", () => {
  test("a record that exists only for a number proves the number in the helper it is handed to", async () => {
    await check({
      "x.js": `const settle = async (data, order) => {
  if (order.rows.length > 0) execQuery("UPDATE o SET x=1 WHERE id=" + data.oid);
  execQuery("DELETE FROM p WHERE id=" + data.oid); // BAD
};
exports.redeem = async (req, res) => { const data = req.body; let order; if (data.oid > 0) order = execQuery("SELECT * FROM o WHERE id=" + data.oid); await settle(data, order); };`,
    });
  });
  test("`a > 0 || from == '3'` is a number once `from` is not 3", async () => {
    await check({
      "x.js": [
        handler("a", `if (d.id > 0 || d.from == "3") { if (d.from == "3") { f(); } else { execQuery("UPDATE r SET s=1 WHERE id=" + d.id); } }`),
        handler("b", `if (d.id > 0 || d.from == "3") { if (d.from == 2) execQuery("UPDATE r SET s=2 WHERE id=" + d.id); }`),
        handler("c", `if (d.id > 0 || d.from == "3") { if (d.from == "3")\nexecQuery("UPDATE r SET s=3 WHERE id=" + d.id); // BAD\n}`),
      ].join(""),
    });
  });
});

describe("the driver's own escape handed over by name", () => {
  test("map(connection.escape) is safe, map(String) is not", async () => {
    await check({
      "x.js": `const mysql = require("mysql2"); const connection = mysql.createConnection({});
${handler("a", `const names = d.names.map(connection.escape).join(",");\nconnection.query(\`SELECT * FROM t WHERE n IN (\${names})\`);`)}
${handler("b", `const names = d.names.map(String).join(",");\nconnection.query(\`SELECT * FROM t WHERE n IN (\${names})\`); // BAD`)}`,
    });
  });
});

describe("the way named is one that reaches the SQL", () => {
  const SAVE = `const save = async (id, type) => {
  if (type === undefined || type == 3) {
    execQuery("UPDATE o SET x=1 WHERE id='" + id + "'");
  }
};
exports.wrong = async (req, res) => { await save(req.body.id, "9"); };`;
  test("a caller whose fixed argument closes the branch is not named", async () => {
    assert.deepEqual(await scan({ "x.js": SAVE }), []);
    const found = await scan({ "x.js": `${SAVE}\nexports.right = async (req, res) => { await save(req.body.id); };` });
    assert.equal(found.length, 1);
    assert.match(found[0]!.message, /right/);
    assert.doesNotMatch(found[0]!.message, /wrong/);
  });
  test("of two ways, the shorter one is named", async () => {
    const found = await scan({ "x.js": `exports.far = async (req, res) => { await middle(req.body.id); };
const middle = async (id) => { await save(id); };
exports.near = async (req, res) => { await save(req.body.id); };
const save = async (id) => { execQuery("UPDATE o SET x=1 WHERE id='" + id + "'"); };` });
    assert.equal(found.length, 1);
    assert.match(found[0]!.message, /near → /);
  });
  test("an argument that is left out is not the caller's text", async () => {
    const find = `const find = async (id, extra) => { execQuery("SELECT * FROM o WHERE id=" + Number(id) + " " + extra); };`;
    assert.deepEqual(await scan({ "x.js": `${find}\nexports.a = async (req, res) => { await find(req.body.id); };` }), []);
    assert.equal((await scan({ "x.js": `${find}\nexports.a = async (req, res) => { await find(req.body.id, req.body.extra); };` })).length, 1);
  });
});

describe("a URL or a path made by a function", () => {
  test("the host is fixed inside it; a URL handed over as it came is open", async () => {
    await check({
      "x.js": `const axios = require("axios");
const graphUrl = (path) => \`https://graph.example.com/v1/\${path}\`;
const graphGet = (path) => axios.get(graphUrl(path));
const load = (url) => axios.get(url);
exports.a = async (req, res) => { res.json(await graphGet(req.body.id)); };
exports.b = async (req, res) => { res.json(await load(graphUrl(req.body.id))); };
exports.c = async (req, res) => { const d = req.body; res.json(await ping(d.url)); };
const ping = (url) => axios.post(url); // BAD`,
    });
  });
});

describe("an id looked up by a method that reports what went wrong", () => {
  const R = "no-sql-template-interpolation";
  const code = (helper: string, after = "if (auth.error) return auth.response;", arg = "project_id") =>
    `class C { async find(res, id) { const projects = new MongoHelper("p"); const project = await projects.findOne({ project_id: id }); ${helper} }
      async show(req, res) { const { project_id, other } = req.body; const auth = await this.find(res, ${arg}); ${after} await pool.query(\`SELECT * FROM t WHERE p = '\${project_id}'\`); res.end(); } }`;
  const CHECKS = "const isOwner = project ? await owns(project) : false; if (!isOwner) return { error: true, response: res.status(404) }; return { error: false, project };";
  test("silent when the request ends on a report", () => expectSilent(R, code(CHECKS)));
  test("fires when a way out is open, the report is not read, or another value was looked up", () => {
    expectFires(R, code("return { error: false, project };"));
    expectFires(R, code(CHECKS.replace("const isOwner", "if (res.skip) return { project: null }; const isOwner")));
    expectFires(R, code(CHECKS, ""));
    expectFires(R, code(CHECKS, "if (auth.error) return auth.response;", "other"));
    expectFires(R, code(CHECKS.replace(": false;", ": true;")));
  });
  test("the index of a map is a number, its element is not", () => {
    const sql = (part: string) => `app.get("/x", async (req, res) => { const cols = req.query.cols; await pool.query(\`SELECT \${cols.map((name, i) => ${part}).join()} FROM t\`); });`;
    expectSilent(R, sql("`c${i}`"));
    expectFires(R, sql("`c${i} AS ${name}`"));
  });
});
