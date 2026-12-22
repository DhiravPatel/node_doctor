/** SQL injection through a project's own query helper: measured on the corpus, 625 sites the rule used to miss. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

const R = "no-sql-template-interpolation";
const handler = (body: string) => `const common = require("./common");\nexports.save = async function (request, response) { let data = request.body; ${body} };`;
const fires = (name: string, body: string) => test(`fires: ${name}`, () => { expectFires(R, handler(body)); });
const silent = (name: string, body: string) => test(`silent: ${name}`, () => { expectSilent(R, handler(body)); });

describe("no-sql-template-interpolation: SQL run through a wrapper", () => {
  fires("a wrapper named for a query", `common.execQuery("SELECT * FROM t WHERE id='" + data["id"] + "'", db);`);
  fires("a variable taken from the body", `let id = data.id; common.execQuery("DELETE FROM t WHERE id=" + id);`);
  fires("a destructured name", `const { id } = request.body; runQuery(\`UPDATE t SET a = 1 WHERE id = \${id}\`);`);
  fires("a field of a parsed list", `let xs = JSON.parse(data["xs"]); for (const x of xs) common.execQuery("SELECT 1 FROM t WHERE id=" + x.id);`);
  fires("an options object", `const q = \`SELECT * FROM t WHERE id = '\${data.id}'\`; await getClickhouseData({ rawQuery: q });`);
  fires("sqlite's own methods", `db.prepare(\`SELECT * FROM t WHERE id = '\${data.id}'\`).all();`);
  fires("a default beside the value", `let id = data.id || "0"; common.execQuery("SELECT * FROM t WHERE id=" + id);`);
  fires("a string check, which proves nothing", `if (typeof data.id !== "string") return; common.execQuery("SELECT * FROM t WHERE id='" + data.id + "'");`);

  silent("an unknown function, which may escape", `common.execQuery("SELECT * FROM t WHERE id='" + common.replaceSpecialChar(data.id) + "'");`);
  silent("a number", `common.execQuery("SELECT * FROM t WHERE id=" + Number(data.id)); let n = parseInt(data.n); common.execQuery("SELECT * FROM t LIMIT " + n);`);
  silent("a value replaced by a number", `let id = data.id; id = parseInt(id, 10); common.execQuery("SELECT * FROM t WHERE id=" + id);`);
  silent("an allowlist", `if (!["asc", "desc"].includes(data.dir)) return; common.execQuery("SELECT * FROM t ORDER BY id " + data.dir);`);
  silent("a pattern check", `if (!/^\\d+$/.test(data.id)) return; common.execQuery("SELECT * FROM t WHERE id=" + data.id);`);
  silent("a numeric check", `if (typeof data.id !== "number") return; common.execQuery("SELECT * FROM t WHERE id=" + data.id);`);
  silent("a validated body", `const input = schema.parse(request.body); common.execQuery("SELECT * FROM t WHERE id='" + input.id + "'");`);
  silent("a row fetched by the caller's id", `const row = await find(data.id); common.execQuery("SELECT * FROM t WHERE id=" + row.id);`);
  silent("a column looked up in a fixed map", `common.execQuery("SELECT * FROM t ORDER BY " + COLUMNS[data.sort]);`);
  silent("bound values", `common.execQuery("SELECT * FROM t WHERE id = ?", [data.id]);`);
  silent("a call that only logs or formats", `logQuery("SELECT * FROM t WHERE id=" + data.id); formatSql("SELECT * FROM t WHERE id=" + data.id);`);
  silent("text that is not a statement", `common.runTask("select an item: " + data.id); cache.get("update " + data.id);`);
  silent("the signed-in user", `common.execQuery("SELECT * FROM t WHERE id=" + request.user.id);`);

  test("silent outside a request", () => {
    expectSilent(R, `export function load(id) { return common.execQuery("SELECT * FROM t WHERE id=" + id); }`);
  });
});

describe("no-sql-template-interpolation: SQL built up in a variable", () => {
  fires("with +=", `let sql = "UPDATE t SET a = 1"; sql += " WHERE id = '" + data.id + "'"; common.execQuery(sql);`);
  fires("with +=, into a driver's own method", `let sql = "SELECT * FROM t"; if (data.id) sql += " WHERE id = '" + data.id + "'"; db.query(sql);`);
  fires("by reassigning to itself", `let sql = "SELECT * FROM t"; sql = sql + " WHERE id = " + data.id; common.execQuery(sql);`);
  fires("in one of two branches", `let sql; if (data.a) { sql = "SELECT * FROM t WHERE a=" + data.a; } else { sql = "SELECT * FROM t"; } common.execQuery(sql);`);

  test("a reused variable reports only the query that carries the value", () => {
    const found = expectFires(R, handler(`let sql = "SELECT * FROM t WHERE id=" + data.id; common.execQuery(sql); sql = "SELECT * FROM u"; common.execQuery(sql);`));
    assert.equal(found.length, 1);
  });
  silent("when the value is added after the query ran", `let sql = "SELECT * FROM t"; common.execQuery(sql); sql += data.note;`);
  silent("when only fixed clauses are added", `let sql = "SELECT * FROM t"; if (data.active) sql += " WHERE active = 1"; common.execQuery(sql);`);
});

describe("no-sql-template-interpolation: AdonisJS requests", () => {
  const adonis = (body: string) => `export default class C { public async show({ request }: HttpContext) { ${body} } }`;
  test("fires on input(), only() and body()", () => {
    for (const from of ["const id = request.input('id')", "const { id } = request.only(['id'])", "const { id } = request.body()", "const id = request.body().id"]) {
      expectFires(R, adonis(`${from}; return Db.runSql(\`SELECT * FROM t WHERE id = '\${id}'\`);`));
    }
  });
  test("silent on validateUsing()", () => {
    expectSilent(R, adonis("const { id } = await request.validateUsing(schema); return Db.runSql(`SELECT * FROM t WHERE id = '${id}'`);"));
  });
});
