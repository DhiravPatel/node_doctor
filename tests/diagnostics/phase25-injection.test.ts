/**
 * Phase 25: how the caller's text is followed into SQL, paths, URLs and redirects.
 *
 * Every pair below differs in one fact only: the fact that decides whether the text
 * that reaches the sink is still the caller's own.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";
import type { Finding } from "../../src/core/types.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const SQL = "no-sql-template-interpolation";
const HELPER = "no-tainted-sink-via-helper";

let root = "";
before(async () => void (root = await mkdtemp(join(tmpdir(), "nd-p25-inj-"))));
after(() => rm(root, { recursive: true, force: true }));

let n = 0;
const scan = async (files: Record<string, string>, rule: string): Promise<Finding[]> => {
  const dir = join(root, `p${n++}`);
  for (const [path, text] of Object.entries({ "package.json": '{"name":"app","type":"module","dependencies":{"express":"4"}}', ...files })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  const report = await scanProject({ rootDirectory: dir });
  return report.findings.filter((f) => f.diagnostic === rule);
};

/** A request handler with this body. */
const handler = (body: string, outside = ""): string => `${outside}\nexport const h = async (req, res) => {\n${body}\n};\n`;
const fires = (body: string, outside = ""): Finding[] => expectFires(SQL, handler(body, outside));
const silent = (body: string, outside = ""): void => expectSilent(SQL, handler(body, outside));

/** The query most cases end in. */
const byId = (value: string): string => `await db.runQuery("SELECT * FROM t WHERE id='" + ${value} + "'");`;
const inList = (value: string): string => `await db.runQuery("SELECT * FROM t WHERE id IN (" + ${value} + ")");`;
const sorted = (value: string): string => `await db.runQuery("SELECT * FROM t ORDER BY " + ${value});`;

describe("writes are judged field by field", () => {
  it("still blames `data.id` when another field is written", () => {
    fires(`const data = req.body; data.now = new Date(); ${byId("data.id")}`);
  });
  it("is silent when that very field is cleaned", () => {
    silent(`const data = req.body; data.id = common.clean(data.id); ${byId("data.id")}`);
    silent(`const data = req.body; data["id"] = common.clean(data.id); ${byId("data.id")}`);
    silent(`const data = req.body; data.p.id = common.clean(data.p.id); ${byId("data.p.id")}`);
    silent(`const data = req.body; data.p.id = common.clean(data.p.id); const p = data.p; ${byId("p.id")}`);
  });
  it("is silent when a computed write may have cleaned it", () => {
    silent(`const data = req.body; for (const k of Object.keys(data)) data[k] = common.clean(data[k]); ${byId("data.id")}`);
    silent(`const data = req.body; for (let i = 0; i < data.rows.length; i++) data.rows[i].id = common.clean(data.rows[i].id); for (const r of data.rows) ${byId("r.id")}`);
  });
  it("asks a destructured name about its own key", () => {
    fires(`const data = req.body; data.name = common.clean(data.name); const { id } = data; ${byId("id")}`);
    silent(`const data = req.body; data.id = common.clean(data.id); const { id } = data; ${byId("id")}`);
  });
  it("reads every field when the object is handed to a helper", async () => {
    const app = (prepare: string): Record<string, string> => ({
      "app.js": `import { save } from "./store.js";\nexport const h = async (req, res) => { const data = req.body; ${prepare} await save(data); };\n`,
      "store.js": `export const save = async (d) => { await db.runQuery("SELECT * FROM t WHERE owner='" + d.owner + "'"); };\n`,
    });
    assert.equal((await scan(app(""), HELPER)).length, 1);
    assert.equal((await scan(app("data.owner = req.user.id;"), HELPER)).length, 0);
    assert.equal((await scan(app("data.owner = Number(data.owner);"), HELPER)).length, 0);
  });
});

describe("a variable rewritten from itself", () => {
  it("is still the caller's after a trim", () => {
    fires(`let id = req.query.id; id = id.trim(); ${byId("id")}`);
    fires(`let id = req.query.id; id = id ? id : "0"; ${byId("id")}`);
  });
  it("is silent when the rewrite looks at it, cleans it or converts it", () => {
    silent(`let s = req.query.sort; s = COLS[s] ? s : "id"; ${sorted("s")}`);
    silent(`let s = req.query.sort; const ok = isKnown(s); s = ok ? s : "id"; ${sorted("s")}`);
    silent(`let s = req.query.sort; s = s.replace(/[^a-z]/g, ""); ${sorted("s")}`);
    silent(`let s = req.query.ids; s = s.split(",").map(Number).join(","); ${inList("s")}`);
    silent(`let id = req.query.id; id = id.trim(); if (!/^\\d+$/.test(id)) return res.status(400).end(); ${byId("id")}`);
  });
});

describe("defaults", () => {
  it("does not take an empty default for a cleaned value", () => {
    fires(`let s = {}; if (req.body.s) s = JSON.parse(req.body.s); ${byId("s.id")}`);
    fires(`let id; if (req.body.id) id = req.body.id; ${byId("id")}`);
    fires(`const where = {}; where.id = req.body.id; ${byId("where.id")}`);
  });
  it("is silent when what replaces the default is cleaned or the server's", () => {
    silent(`let where = {}; where.id = common.clean(req.body.id); ${byId("where.id")}`);
    silent(`const o = {}; o.name = req.body.name; o.owner = req.user.id; ${byId("o.owner")}`);
  });
});

describe("a value that is replaced only sometimes", () => {
  const code = (step: string): string => `const data = req.body; const hold = data.hold || "0"; let id = data.id; ${step} ${byId("id")}`;
  it("is still the caller's when the test is about something else", () => {
    fires(code("if (hold > 0) { id = hold; }"));
    fires(code("if (hold > 0) id = hold;"));
  });
  it("is not when it was looked at, or when no path keeps it", () => {
    silent(code('if (id === "x" && hold > 0) id = hold;'));
    silent(code('if (hold > 0) { id = hold; } else { id = "0"; }'));
    silent(code("if (hold > 0) { id = hold; } else return;"));
    silent(code("id = hold > 0 ? hold : 1;"));
  });
});

describe("a long way from the request", () => {
  it("follows eight variables however long the expressions between them are", () => {
    fires(`const data = req.body; const params = JSON.parse(data.params); const row = params.rows[0]; const part = row.code.split("-")[0]; ${byId("part")}`);
  });
  it("is silent when one of the steps is a conversion", () => {
    silent(`const data = req.body; const params = JSON.parse(data.params); const row = params.rows[0]; const part = Number(row.code.split("-")[0]); ${byId("part")}`);
  });
});

describe("comparisons that settle a value", () => {
  it("is silent inside a branch where the text equals a server value", () => {
    const dates = `const date = "2026-" + req.body.month; const today = dateFormat(new Date(), "yyyy-mm");`;
    silent(`${dates} if (date == today) { ${byId("date")} }`);
    fires(`${dates} if (date != today) { ${byId("date")} }`);
    // The query reads the parts the compared text was built from.
    silent(`const today = dateFormat(new Date(), "yyyy-mm"); const m = req.body.month; const date = "2026-" + m; if (date === today) { const text = date + " 00:00"; ${byId("text")} }`);
  });
  it("is silent for a literal, a column map, a number and an allowlist, in either order", () => {
    silent(`const data = req.body; if (data.status == 10) { ${byId("data.status")} }`);
    silent(`const s = req.body.status; if (s === "a" || s === "b") { ${byId("s")} }`);
    silent(`const s = req.body.status; if (s !== "a" && s !== "b") return res.status(400).end(); ${byId("s")}`);
    silent(`const s = req.body.sort; if (!COLS[s]) return res.status(400).end(); ${sorted("s")}`, `const COLS = { id: 1 };`);
    silent(`const id = req.body.id; if (!(id > 0)) return res.status(400).end(); ${byId("id")}`);
  });
  it("still fires when the comparison is with the request, is over, or is about presence", () => {
    fires(`const s = req.body.status; if (s === req.body.other) { ${byId("s")} }`);
    fires(`const s = req.body.status; if (s === "a") { log(s); } ${byId("s")}`);
    fires(`const s = req.body.status; if (s !== "" && s !== undefined) { ${byId("s")} }`);
    fires(`let s = req.body.status; if (s === "a") { s = req.body.other; ${byId("s")} }`);
  });
  it("reads a list guarded element by element", () => {
    silent(`const ids = req.body.ids; if (!ids.every((i) => /^\\d+$/.test(i))) return res.status(400).end(); ${inList(`ids.join(",")`)}`);
    silent(`const ids = req.body.ids; if (ids.some((i) => !Number.isInteger(i))) return res.status(400).end(); ${inList(`ids.join(",")`)}`);
    fires(`const ids = req.body.ids; if (ids.some((i) => i === "")) return res.status(400).end(); ${inList(`ids.join(",")`)}`);
  });
});

describe("a call named like a check", () => {
  it("counts when its answer leads to a refusal", () => {
    silent(`const id = req.body.id; if (!isValidId(id)) return res.status(400).end(); ${byId("id")}`);
    silent(`const id = req.body.id; const errors = validateItem(id); if (errors.length) return res.status(400).end(); ${byId("id")}`);
  });
  it("does not count when nothing hangs on the answer", () => {
    fires(`const id = req.body.id; const errors = validateItem(id); console.log(errors); ${byId("id")}`);
  });
  it("is read when it stands in the same file, and has to test the field", () => {
    const query = "await db.runQuery(`ALTER TABLE flows UPDATE name = '${data.name}' WHERE 1`);";
    const guard = `const data = req.body; const errors = validateFlow(data); if (errors.length) return res.status(400).end();`;
    silent(`${guard} ${query}`, `const validateFlow = (d) => { const e = []; if (!/^\\w+$/.test(d.name)) e.push("name"); return e; };`);
    fires(`${guard} ${query}`, `const validateFlow = (d) => { const e = []; if (!/^\\w+$/.test(d.slug)) e.push("slug"); return e; };`);
  });
});

describe("list searches that are not checks", () => {
  const loop = (inside: string): string => `const data = req.body; const seen = []; for (const row of data.rows) { ${inside} ${byId("row.id")} }`;
  it("does not take a note of what was seen for an allowlist", () => {
    fires(loop("if (seen.indexOf(row.id) === -1) seen.push(row.id);"));
    fires(loop("seen.splice(seen.indexOf(row.id), 1);"));
  });
  it("keeps every other search as a check, however its answer travels", () => {
    silent(loop("if (KNOWN.indexOf(row.id) === -1) continue;"));
    silent(`const s = req.query.sort; const ok = COLS.includes(s); if (!ok) return res.status(400).end(); ${sorted("s")}`);
    silent(`const s = req.query.sort; assert(COLS.includes(s), "bad sort"); ${sorted("s")}`);
    silent(`const s = req.query.sort; const errors = []; if (!COLS.includes(s)) errors.push("bad"); if (errors.length) return res.status(400).end(); ${sorted("s")}`);
    silent(`let s = req.query.sort; if (COLS.indexOf(s) === -1) s = "id"; ${sorted("s")}`);
    silent(`const s = req.query.sort; const order = COLS.includes(s) ? s : "id"; ${sorted("order")}`);
  });
  it("sees that looking for the word `select` turns nothing away", () => {
    const pick = (test: string): string => `const raw = String(req.body.query).trim(); const isSql = ${test}.test(raw); const sql = isSql ? raw : NAMED[raw]; await db.runQuery(\`SELECT count(*) FROM (\${sql})\`);`;
    fires(pick("/\\bselect\\b/i"));
    silent(pick("/^[\\w ]+$/"));
  });
});

describe("text joined out of a list", () => {
  it("follows what is pushed, mapped or collected by a loop", () => {
    fires(`const c = []; c.push("name = '" + req.body.q + "'"); await db.runQuery("SELECT * FROM t WHERE " + c.join(" AND "));`);
    fires(`const ids = req.body.ids.map((i) => \`'\${i}'\`).join(","); ${inList("ids")}`);
    fires(`const l = []; for (const x of req.body.ids) l.push(x); ${inList(`l.join(",")`)}`);
    fires(`const l = []; req.body.ids.forEach((x) => { l.push(x); }); ${inList(`l.join(",")`)}`);
  });
  it("is silent for fixed pieces, placeholders and numbers", () => {
    silent(`const l = []; if (req.body.a) l.push("a"); ${inList(`l.join(",")`)}`);
    silent(`const c = [], p = []; if (req.query.a) { c.push("a = ?"); p.push(req.query.a); } await db.runQuery("SELECT * FROM t WHERE " + c.join(" AND "), p);`);
    silent(`const ids = req.body.ids.map((i) => Number(i)).join(","); ${inList("ids")}`);
  });
  it("counts a check around the push", () => {
    silent(`const l = []; for (const x of req.body.ids) { if (Number.isInteger(x)) l.push(x); } ${inList(`l.join(",")`)}`);
    silent(`const l = []; for (const x of req.body.ids) { if (x > 0) l.push(x); } ${inList(`l.join(",")`)}`);
    silent(`const l = []; for (const id of req.body.ids) { if (!isUuid(id)) continue; l.push(\`'\${id}'\`); } ${inList(`l.join(",")`)}`);
  });
  it("gives up on a filter unless it plainly lets any text through", () => {
    fires(`const ids = req.body.ids.filter(Boolean).join(","); ${inList("ids")}`);
    silent(`const ids = req.body.ids.filter((i) => ALLOWED.includes(i)).join(","); ${inList("ids")}`);
    silent(`const ids = req.body.ids.filter((i) => i > 0).join(","); ${inList("ids")}`);
    silent(`const ids = req.body.ids.filter((i) => !isNaN(i)).join(","); ${inList("ids")}`);
    silent(`const ids = req.body.ids.filter(isKnown).join(","); ${inList("ids")}`);
  });
});

describe("keys of an object the caller sent", () => {
  const walkKeys = (setup: string, value: string): string => `${setup} for (const k in ${value}) await db.runQuery("SELECT * FROM t WHERE id=" + k);`;
  it("are the caller's text too", () => {
    fires(walkKeys("", "req.body.rows"));
    fires(walkKeys("const o = req.body.obj ? JSON.parse(req.body.obj) : {};", "o.rows"));
  });
  it("are numbers when it is a list, and names of ours when the server made it", () => {
    silent(walkKeys(`const ids = req.body.csv.split(",");`, "ids"));
    silent(walkKeys("const rows = req.body.rows; if (!Array.isArray(rows)) return res.status(400).end();", "rows"));
    silent(walkKeys("const o = { name: req.body.name };", "o"));
    silent(walkKeys("", "req.params"));
  });
});

describe("statements that were not recognised", () => {
  it("knows ClickHouse's ALTER TABLE … UPDATE and DELETE", () => {
    fires("await db.runQuery(`ALTER TABLE t DELETE WHERE id = '${req.body.id}'`);");
    fires("await db.runQuery(`ALTER TABLE t UPDATE a = 1 WHERE id = '${req.body.id}'`);");
    silent("await db.runQuery(`ALTER TABLE t DELETE WHERE id = '${common.escape(req.body.id)}'`);");
    silent("await db.runQuery(`ALTER TABLE t DELETE WHERE id = ?`, [req.body.id]);");
  });
  it("keeps the rows of an insert whose last comma is cut off", () => {
    const insert = (cut: string): string => `let sql = "INSERT INTO t (a) VALUES "; for (const r of req.body.rows) sql += "('" + r.a + "'),"; sql = ${cut}; await db.runQuery(sql);`;
    fires(insert("sql.slice(0, -1)"));
    fires(insert("sql.substr(0, sql.length - 1)"));
    fires(insert(`sql.replace(/,\\s*$/, "")`));
    silent(insert(`sql.replace(/[^\\w\\s,()*=]/g, "")`));
  });
});

describe("one text that feeds many queries", () => {
  it("is reported once, where the caller's value is joined", () => {
    const found = findingsFor(SQL, handler(`const s = JSON.parse(req.body.search); let where = ""; where += " AND created >= '" + s.from + "'";
      const a = db.runQuery("SELECT count(*) FROM orders WHERE 1" + where);
      const b = db.runQuery("SELECT sum(total) FROM orders WHERE 1" + where);
      const c = db.runQuery("SELECT max(id) FROM orders WHERE 1" + where);`));
    assert.equal(found.length, 1);
    assert.match(found[0]!.message, /`s\.from`/);
  });
  it("is reported again for a second value", () => {
    const found = findingsFor(SQL, handler(`const s = JSON.parse(req.body.search); let where = " AND created >= '" + s.from + "'";
      const a = db.runQuery("SELECT count(*) FROM orders WHERE 1" + where);
      const b = db.runQuery("SELECT sum(total) FROM orders WHERE 1" + where + " AND id='" + s.id + "'");`));
    assert.equal(found.length, 2);
    assert.match(found[1]!.message, /`s\.id`/);
  });
});

describe("options objects", () => {
  const held = (after: string): string => `const sql = \`SELECT * FROM t WHERE id = '\${req.body.id}'\`; const options = { rawQuery: sql }; ${after} await clickhouse.getClickhouseData(options);`;
  it("reads one held in a const", () => {
    fires(held(""));
    fires(held("console.log(options);"));
  });
  it("stays out of it once the object is changed or checked", () => {
    silent(held("options.rawQuery = common.escape(sql);"));
    silent(held("Object.assign(options, build());"));
    silent(held("validateQuery(options);"));
    silent(`let options = { rawQuery: "SELECT * FROM t WHERE id = '" + req.body.id + "'" }; options = build(); await clickhouse.getClickhouseData(options);`);
  });
  it("sees the folder `sendFile` is kept in", () => {
    const send = (options: string): string => `const express = require("express"); const app = express(); app.get("/f/:name", (req, res) => { ${options} res.sendFile(req.query.name, options); });`;
    expectSilent("no-path-traversal", send(`const options = { root: "/srv/files" };`));
    expectFires("no-path-traversal", send(`const options = { maxAge: 1000 };`));
    expectFires("no-path-traversal", send(`let options = { root: "/srv/files" }; options = build();`));
  });
  it("reads the address out of a held axios config", async () => {
    const app = (url: string): Record<string, string> => ({
      "app.js": `import { load } from "./load.js";\nexport const h = async (req, res) => { res.json(await load(req.body.host)); };\n`,
      "load.js": `import axios from "axios";\nexport const load = async (host) => { const config = { method: "get", url: ${url} }; return axios(config); };\n`,
    });
    const [found] = await scan(app("`https://${host}/data`"), HELPER);
    assert.match(found?.message ?? "", /chooses the host/);
    assert.equal((await scan(app("`https://api.example.com/${host}`"), HELPER)).length, 0);
  });
});

describe("SQL returned by a function of the same file", () => {
  it("is read with the arguments of the call", () => {
    fires("await db.query(pageQuery(req.body.limit));", "const pageQuery = (limit) => `SELECT * FROM t LIMIT ${limit}`;");
    fires("const make = (limit) => { const at = 'LIMIT ' + limit; return { rawQuery: `SELECT * FROM t ${at}` }; }; await db.runQuery(make(req.body.limit));");
  });
  it("is silent when the function escapes, converts, checks or picks from a list", () => {
    const run = "await db.query(make(req.body.v));";
    silent(run, "const make = (v) => `SELECT * FROM t WHERE id = '${common.escape(v)}'`;");
    silent(run, "const make = (v) => { const n = Math.min(100, parseInt(v)); return `SELECT * FROM t LIMIT ${n}`; };");
    silent(run, "const make = (v) => { if (!/^\\d+$/.test(v)) throw new Error('bad'); return `SELECT * FROM t WHERE id = ${v}`; };");
    silent(run, "const make = (v) => { validateId(v); return `SELECT * FROM t WHERE id = ${v}`; };");
    silent(run, "const make = (v) => { const col = { a: 'a' }[v]; return `SELECT * FROM t ORDER BY ${col}`; };");
  });
  it("is silent when the caller checked the value first", () => {
    silent("const id = req.body.id; if (!/^\\d+$/.test(id)) return res.status(400).end(); await db.runQuery(make(id));", "const make = (v) => `SELECT * FROM t WHERE id = ${v}`;");
  });
  it("does not see through a helper that checks its input and hands it back", () => {
    silent(`const b = guard(req.body); ${byId("b.id")}`, "const guard = (b) => { validateBody(b); return b; };");
    silent(`const id = mustId(req.body.id); ${byId("id")}`, "const mustId = (id) => { if (!isUUID(id)) throw new Error('bad'); return id; };");
  });
});

describe("decoders", () => {
  it("give the same text back", () => {
    fires(`const id = decodeURIComponent(req.query.id); ${byId("id")}`);
    fires(`const id = atob(req.query.id); ${byId("id")}`);
    fires(`const id = Buffer.from(req.query.id, "base64").toString(); ${byId("id")}`);
  });
  it("are not any function", () => {
    silent(`const id = encodeURIComponent(req.query.id); ${byId("id")}`);
    silent(`const id = hash(req.query.id); ${byId("id")}`);
  });
});

describe("query-builder methods that take SQL", () => {
  it("fires on the raw ones", () => {
    fires("await knex('t').whereRaw(`name = '${req.query.name}'`);");
    fires("await knex('t').orderByRaw(req.query.sort);");
    fires("await User.findAll({ order: sequelize.literal(req.query.sort) });");
    fires("await repo.createQueryBuilder('u').where(`u.name = '${req.query.name}'`).getMany();");
  });
  it("is silent for bound values, fixed choices and methods that quote a name", () => {
    silent("await knex('t').whereRaw('name = ?', [req.query.name]);");
    silent("await knex('t').orderByRaw(SORTS[req.query.sort] ?? 'id');", "const SORTS = { a: 'a' };");
    silent("await repo.createQueryBuilder('u').where('u.name = :n', { n: req.query.name }).getMany();");
    silent("await repo.createQueryBuilder('u').orderBy(req.query.sort).getMany();");
    silent("await knex('t').where(req.query.field, req.query.v);");
    silent("await knex('t').orderBy(req.query.sort, 'asc');");
    silent("await knex('t').where(`${req.query.field}`, 1);");
  });
  it("reports a whole statement only for a database client made here", () => {
    const [found] = fires("await pool.query(req.body.sql);", `import { Pool } from "pg"; const pool = new Pool();`);
    assert.match(found!.message, /`query` runs it as SQL/);
    silent("await search.query(req.body.query);", `import { Client } from "@elastic/elasticsearch"; const search = new Client();`);
    silent("await apollo.query(req.body.query);");
    silent("await client.execute(req.body.command);");
  });
});

describe("the answer of a lookup is not the caller's text", () => {
  const REDIRECT = "no-open-redirect";
  const go = (body: string): string => `const express = require("express"); const app = express(); app.get("/x", async (req, res) => { ${body} });`;
  it("is silent for a stored record, a query and a decrypted state", () => {
    expectSilent(REDIRECT, go("const link = await Links.findOne({ code: req.params.code }).lean(); res.redirect(link.url);"));
    expectSilent(REDIRECT, go(`const rows = await db.query("SELECT url FROM links WHERE code = ?", [req.params.code]); res.redirect(rows[0].url);`));
    expectSilent(REDIRECT, go("const { url } = JSON.parse(await decrypt(req.query.state)); res.redirect(url);"));
    expectSilent(REDIRECT, go("const claims = jwt.verify(req.query.token, SECRET); res.redirect(claims.next);"));
    expectSilent("no-unsafe-regexp-from-input", go("const field = await Fields.findById(req.body.id); res.json(new RegExp(field.pattern).test('x'));"));
    expectSilent("no-prototype-pollution", go("const totals = {}; for (const row of await Rows.find({ day: req.query.day })) totals[row.user][row.day] = row.n; res.json(totals);"));
  });
  it("still fires when an awaited call hands the request on", () => {
    for (const read of ["schema.parseAsync(req.body)", "readBody(req)", "validateBody(req)", "Model.create(req.body)"]) {
      expectFires(REDIRECT, go(`const b = await ${read}; res.redirect(b.next);`));
    }
    expectFires(REDIRECT, go("const { value } = await joi.validateAsync(req.query); res.redirect(value.url);"));
    expectFires(REDIRECT, go("const raw = await getRawBody(req); const b = JSON.parse(raw); res.redirect(b.next);"));
    expectFires(REDIRECT, go("const url = await resolveUrl(req.query.url); res.redirect(url);"));
    expectFires(REDIRECT, go("const item = req.body.items.find((i) => i.primary); res.redirect(item.url);"));
    expectFires("no-path-traversal", go(`const [f, files] = await form.parse(req); fs.readFileSync(path.join("/srv", files.a[0].originalFilename));`));
    expectFires("no-prototype-pollution", go("const data = await parser.parse(req.body.xml); const o = {}; o[data.a][data.b] = 1;"));
  });
  it("does not blame the name an upload parser gave a file", () => {
    const drop = (field: string): string => `import { rm } from "node:fs/promises"; import express from "express"; const app = express(); app.post("/x", async (req, res) => { const { files } = req.body; for (const file of files) await rm(file.${field}); });`;
    expectSilent("no-path-traversal", drop("filepath"));
    expectFires("no-path-traversal", drop("target"));
  });
});

describe("a lookup by the same value does not make it safe", () => {
  it("still fires when the table may hold what users typed", () => {
    fires("const t = req.body.tag; const p = await Tags.findOne({ tag: t }); if (!p) return res.status(404).send(); await db.query(`SELECT * FROM t WHERE tag = '${t}'`);");
  });
});

describe("the printed way of a value", () => {
  it("is the way of the blamed parameter, not of its neighbour", async () => {
    const found = await scan(
      {
        "a.js": `import { mid } from "./mid.js";\nexport const first = async (req, res) => { await mid(req.body.name, 1); };\n`,
        "b.js": `import { save } from "./save.js";\nexport const second = async (req, res) => { await save(1, req.body.id); };\n`,
        "mid.js": `import { save } from "./save.js";\nexport const mid = async (name, id) => { await save(name, id); };\n`,
        "save.js": `export const save = async (name, id) => { log(name); await db.runQuery("SELECT * FROM t WHERE id='" + id + "'"); };\n`,
      },
      HELPER,
    );
    assert.equal(found.length, 1);
    assert.match(found[0]!.message, /`id`.*b\.js:second → save\.js:save/);
  });
});

describe("what the review of this phase found", () => {
  const SQL = "no-sql-template-interpolation";
  const run = (v: string) => `await db.runQuery("SELECT * FROM t WHERE x = " + ${v});`;
  const COLS = 'const COLS = { name: "name", id: "id" };';
  const route = (body: string) => `${COLS} app.post("/x", async (req, res) => { const data = req.body; ${body} });`;

  it("a value replaced by one of our own is not the caller's", () => {
    for (const code of [
      `let active = req.query.active; active = active === "true" ? 1 : 0; ${run("active")}`,
      `let dir = req.query.dir; dir = dir === "desc" ? "DESC" : "ASC"; ${run("dir")}`,
      `let s = req.query.s; s = COLS[s] || "id"; ${run("s")}`,
      `data.status = data.paid ? "paid" : "open"; ${run("data.status")}`,
      `let cols = req.body.cols; cols = ["id", "name"]; ${run('cols.join(",")')}`,
    ]) expectSilent(SQL, route(code));
    expectFires(SQL, route(`let id = ""; if (!id) id = "0"; id = req.body.id; ${run("id")}`));
    expectFires(SQL, route(`let id = req.body.id; if (!id) id = "0"; ${run("id")}`));
    expectFires(SQL, route(`data.status = data.paid ? "paid" : "open"; ${run("data.id")}`));
  });

  it("a default after a failed comparison settles the value", () => {
    expectSilent(SQL, route(`let dir = req.query.dir || "asc"; dir = dir.toLowerCase(); if (dir !== "asc" && dir !== "desc") dir = "asc"; ${run("dir")}`));
    expectSilent(SQL, route(`let s = req.query.sort; s = s.trim(); if (!COLS[s]) s = "id"; ${run("s")}`));
    expectSilent(SQL, route(`let s = req.query.sort; if (!COLS[s]) { s = "id"; } ${run("s")}`));
    expectFires(SQL, route(`let s = req.query.sort; if (!COLS[s]) s = "id"; s = req.query.other; ${run("s")}`));
    expectFires(SQL, route(`let s = req.query.sort; let t = req.query.t; if (!COLS[s]) t = "id"; ${run("s")}`));
    expectFires(SQL, route(`let s = req.query.sort; if (!COLS[s]) s = req.query.fallback; ${run("s")}`));
  });

  it("a check that asks something else does not clean the text", () => {
    expectFires(SQL, route(`const { email } = req.body; const taken = await users.checkEmail(email); if (taken) return res.status(409).end(); ${run("email")}`));
    expectFires(SQL, route(`const { email } = req.body; if (await checkIfUserExists(email)) return; ${run("email")}`));
    expectSilent(SQL, route(`const { id } = req.body; if (!isValidId(id)) return; ${run("id")}`));
    expectSilent(SQL, route(`const { id } = req.body; const errors = validateId(id); if (errors) return; ${run("id")}`));
  });

  it("knows more ways to write a check", () => {
    for (const code of [
      `for (const k in req.body.sets) { if (!Object.prototype.hasOwnProperty.call(COLS, k)) continue; ${run("k")} }`,
      `const { ids } = req.body; if (!ids.every(isUuid)) return; ${run('ids.map((i) => `\'${i}\'`).join(",")')}`,
      `let s = req.query.s; s = s.trim(); if (!Object.keys(COLS).some((c) => c === s)) return; ${run("s")}`,
      `let d = req.query.d; d = d.trim(); if (!/^\\d{4}$/.exec(d)) return; ${run("d")}`,
      `let d = req.query.d; d = d.trim(); if (!moment(d, "YYYY-MM-DD", true).isValid()) return; ${run("d")}`,
      `let id = req.query.id; id = id.trim(); assertId(id); ${run("id")}`,
    ]) expectSilent(SQL, route(code));
    expectFires(SQL, route(`let d = req.query.d; d = d.trim(); if (!moment(d).isValid()) return; ${run("d")}`));
    expectFires(SQL, route(`let id = req.query.id; id = id.trim(); logId(id); ${run("id")}`));
    expectFires(SQL, `function assertId(id) { return id > 0; } ${route(`let id = req.query.id; assertId(id); ${run("id")}`)}`);
  });

  it("cleaning each element, or the object in place, counts", () => {
    const rows = (clean: string) => route(`const rows = req.body.rows; ${clean} const v = rows.map((r) => \`(\${r.id})\`).join(","); ${run("v")}`);
    expectFires(SQL, rows(""));
    expectSilent(SQL, rows("for (const r of rows) r.id = db.escape(r.id);"));
    expectSilent(SQL, rows("rows.forEach((r) => { r.id = parseInt(r.id, 10); });"));
    expectFires(SQL, rows("for (const r of rows) r.seen = true;"));
    expectSilent(SQL, route(`data.now = new Date(); sanitize(data); ${run("data.id")}`));
    expectFires(SQL, route(`data.now = new Date(); audit(data); ${run("data.id")}`));
  });

  it("the indexes of a list are numbers", () => {
    expectFires(SQL, route(`const items = req.body.items; for (const i in items) { ${run("i")} }`));
    expectSilent(SQL, route(`const items = req.body.items; if (items.length > 9) return; for (const i in items) { ${run("i")} }`));
  });

  it("a stored record gives back what was put in", () => {
    const save = (field: string) => `app.post("/x", async (req, res) => { const doc = await Document.create({ name: req.body.name, owner: req.user.id }); fs.writeFileSync(path.join("/srv/files", doc.${field}), "x"); });`;
    expectFires("no-path-traversal", save("name"));
    expectSilent("no-path-traversal", save("_id"));
    expectFires("no-open-redirect", 'app.post("/x", (req, res) => { const item = _.find(req.body.items, { primary: true }); res.redirect(item.url); });');
    expectSilent("no-open-redirect", 'app.post("/x", async (req, res) => { const session = await stripe.checkout.sessions.create({ customer_email: req.body.email }); res.redirect(session.url); });');
  });

  it("a silenced query does not silence the next one", () => {
    const code = (comment: string) => `app.get("/x", async (req, res) => {\n  let w = "a = 1"; w += " AND b = '" + req.query.b + "'";\n${comment}\n  await db.query("SELECT * FROM t WHERE " + w);\n\n  await db.query("SELECT COUNT(*) FROM t WHERE " + w);\n});`;
    assert.deepEqual(expectFires(SQL, code("// node-doctor-disable-next-line no-sql-template-interpolation -- admin page")).map((f) => f.line), [6]);
  });

  it("only a call that runs SQL is said to", () => {
    const code = (call: string) => `import mysql from "mysql2"; const pool = mysql.createPoolCluster(); app.get("/x", (req, res) => { pool.${call}; });`;
    expectFires(SQL, code("query(req.query.sql)"));
    expectSilent(SQL, code("getConnection(req.query.region)"));
  });

  it("two texts built from each other end quickly", () => {
    const code = (branches: number) =>
      `app.get("/x", (req, res) => { const q = req.query; let from = q.a, to = q.b; ${Array.from({ length: branches }, (_, i) => `if (q.r == ${i}) { from = to + "${i}"; to = from + " 23:59"; }`).join("\n")} db.runQuery("SELECT * FROM t WHERE d > '" + from + "' AND d < '" + to + "'"); });`;
    expectFires(SQL, code(3));
    const started = process.cpuUsage().user;
    findingsFor(SQL, code(60));
    assert.ok(process.cpuUsage().user - started < 3_000_000);
  });
});
