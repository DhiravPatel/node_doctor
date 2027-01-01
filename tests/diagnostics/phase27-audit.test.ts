/**
 * Phase 27: what a second, untouched random sample of 300 findings got wrong. Every
 * silent case is paired with one that differs only in the fact that decides.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";
import type { Finding } from "../../src/core/types.ts";
import { expectFires, expectSilent } from "../helpers.ts";

let root = "";
before(async () => void (root = await mkdtemp(join(tmpdir(), "nd-p27-"))));
after(() => rm(root, { recursive: true, force: true }));

let n = 0;
const scan = async (files: Record<string, string>, rule: string): Promise<Finding[]> => {
  const dir = join(root, `p${n++}`);
  for (const [path, text] of Object.entries({ "package.json": '{"name":"app","type":"module","dependencies":{"express":"4","@prisma/client":"5"}}', ...files })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  const report = await scanProject({ rootDirectory: dir });
  return report.findings.filter((f) => f.diagnostic === rule);
};

const PAGE = "require-pagination-limit";
const FAN_OUT = "no-unbounded-promise-all";
const INDEX = "migration-index-without-concurrently";

describe("a list whose length is checked first", () => {
  const code = (check: string, then = "await Promise.all(ids.map((id) => axios.delete(`/x/${id}`)));") =>
    `const MAX = 50; app.post("/x", async (req, res) => { const { ids } = req.body; ${check} ${then} res.end(); });`;
  it("is as long as the check allows", () => {
    expectSilent(FAN_OUT, code("if (ids.length > MAX) return res.status(400).end();"));
    expectSilent(FAN_OUT, code('if (!Array.isArray(ids) || ids.length > 20) { throw new Error("too many"); }'));
    expectSilent(FAN_OUT, code("if (!(ids.length <= 20)) return res.status(400).end();"));
    expectSilent(FAN_OUT, code("", "if (ids.length <= MAX) { await Promise.all(ids.map((id) => axios.delete(`/x/${id}`))); }"));
    expectSilent(FAN_OUT, 'app.post("/x", async (req, res) => { if (req.body.ids.length > 20) return res.status(400).end(); await Promise.all(req.body.ids.map((id) => axios.delete(id))); });');
  });
  it("not when the check lets long ones by, is of another list, or comes too early", () => {
    expectFires(FAN_OUT, code("if (ids.length < 1) return res.status(400).end();"));
    expectFires(FAN_OUT, code("if (ids.length > 5000) return res.status(400).end();"));
    expectFires(FAN_OUT, code("if (ids.length > req.query.max) return res.status(400).end();"));
    expectFires(FAN_OUT, code("if (ids.length > MAX) console.warn(ids.length);"));
    expectFires(FAN_OUT, code("if (ids.length > MAX && !req.user.admin) return res.status(400).end();"));
    expectFires(FAN_OUT, code("if (req.body.tags.length > MAX) return res.status(400).end();"));
    expectFires(FAN_OUT, code("if (ids.length > MAX) return res.status(400).end(); ids.push(...more);"));
    expectFires(FAN_OUT, code("", "if (ids.length <= MAX) { res.end(); } else { await Promise.all(ids.map((id) => axios.delete(id))); }"));
  });
});

describe("a filter chosen between two", () => {
  const query = "return prisma.membership.findMany({ where });";
  it("is bounded when both are", () => {
    expectSilent(PAGE, `const f = (u, o) => { let where; if (u) { where = { userId: u.id }; } else { where = { userId: o }; } ${query} };`);
    expectSilent(PAGE, `const f = (ids, names) => { const where = ids ? { id: { in: ids } } : { userId: names }; ${query} };`);
  });
  it("not when one is not, or a later step replaces it", () => {
    expectFires(PAGE, `const f = (u, o) => { let where; if (u) { where = { userId: u.id }; } else { where = { accepted: true }; } ${query} };`);
    expectFires(PAGE, `const f = (u) => { let where; if (u) { where = { userId: u.id }; } ${query} };`);
    expectFires(PAGE, `const f = (u, o) => { let where; if (u) { where = { userId: u.id }; } else { where = { userId: o }; } where = { accepted: true }; ${query} };`);
    expectFires(PAGE, `const f = (ids) => { const where = ids ? { id: { in: ids } } : {}; ${query} };`);
  });
  it("in a helper that returns [] for nobody", async () => {
    const files = (other: string) => ({
      "src/memberships.js": `const filterFor = async (id) => { const user = await find(id); let where; if (!user) return []; if (user.a) { where = { userId: user.a }; } else { where = { ${other} }; } return where; };
        export const list = async (id) => { const where = await filterFor(id); if (Array.isArray(where)) return where; return prisma.membership.findMany({ where }); };`,
    });
    assert.equal((await scan(files("userId: user.b"), PAGE)).length, 0);
    assert.equal((await scan(files("accepted: true"), PAGE)).length, 1);
  });
  it("a team's slug names one team; an event type's does not", () => {
    const code = (model: string) => `const f = (by) => { const where = {}; if (by.id) where.id = by.id; else where.slug = by.slug; return prisma.${model}.findMany({ where }); };`;
    expectSilent(PAGE, code("team"));
    expectFires(PAGE, code("eventType"));
  });
});

describe("several indexes on one table in one migration", () => {
  it("are one finding per table", async () => {
    const sql = "ALTER TABLE brands ADD COLUMN data jsonb;\nCREATE INDEX a ON brands (x);\nCREATE INDEX b ON brands (y);\nCREATE INDEX c ON orders (z);\n";
    const found = await scan({ "migrations/0002_add.sql": sql }, INDEX);
    assert.deepEqual(found.map((f) => f.line), [2, 4]);
  });
});

const SQL = "no-sql-template-interpolation";
const LOOP = "no-query-in-loop";
const SYNC = "no-sync-io-in-request-path";
const REACH = "no-sync-io-reachable-from-handler";

describe("LIMIT start,size read from a field", () => {
  const code = (start: string, limit: string) =>
    `app.post("/x", async (req, res) => { const data = req.body; const page = 2; let start = ${start}; res.json(await db.execQuery("SELECT id FROM t LIMIT " + ${limit})); });`;
  it("text in the size spoils the number in front of it", () => {
    expectSilent(SQL, code('data["per_page"] * page', 'start + "," + data["per_page"]'));
    expectSilent(SQL, code("data.per_page * page", 'start + "," + data["per_page"]'));
  });
  it("not when it stands first, is another field, or is written again", () => {
    expectFires(SQL, code('data["per_page"] * page', 'data["per_page"] + " OFFSET " + start'));
    expectFires(SQL, code("data.size * page", 'start + "," + data["per_page"]'));
    expectFires(SQL, code("data.per_page * page; data.per_page = req.query.size", 'start + "," + data.per_page'));
  });
});

describe("a variable filled only behind a check", () => {
  const code = (test: string, before = "", fill = 'if (data.id > 0) { order = await db.execQuery("SELECT 1"); }', after = "") =>
    `app.post("/x", async (req, res) => { const data = req.body; let order${before}; ${fill} ${after} if (${test}) { await db.execQuery("DELETE FROM t WHERE id=" + data.id); } res.end(); });`;
  it("carries the check to where its fields are read", () => {
    expectSilent(SQL, code("order.data.length > 0"));
    expectSilent(SQL, code("data.ok && order.data.length > 0"));
    expectSilent(SQL, code("order.data.length > 0", " = null"));
    expectSilent(SQL, code("order"));
  });
  it("not when reading it cannot fail, may not happen, or proves nothing", () => {
    expectFires(SQL, code("order?.data.length > 0"));
    expectFires(SQL, code("data.force || order.data.length > 0"));
    expectFires(SQL, code("!(data.force && order.data.length > 0)"));
    expectFires(SQL, code("order.data.length > 0", " = { data: [1] }"));
    expectFires(SQL, code("order.data.length > 0", "", 'if (data.id) { order = await db.execQuery("SELECT 1"); }'));
    expectFires(SQL, code("order.data.length > 0", "", undefined, "data.id = req.query.id;"));
    expectFires(SQL, code("order.data.length > 0", "", undefined, 'order = await db.execQuery("SELECT 2");'));
  });
});

describe("a variable refilled behind a test of itself", () => {
  it("does not send the check round in circles", () => {
    expectFires(SQL, `app.post("/x", async (req, res) => { const data = req.body; let page = await first(); while (page.more) { if (page.rows.length > 0) { page = await next(page); } } if (page.rows.length > 0) { await db.execQuery("DELETE FROM t WHERE id=" + data.id); } res.end(); });`);
  });
});

describe("a delete per element of a transaction", () => {
  it("is a query; a Map's is not", () => {
    expectFires(LOOP, "const f = (ids) => db.transaction(async (tx) => { for (const id of ids) { await tx.delete(rows, { id }); } });");
    expectSilent(LOOP, "const f = async (ids) => { const seen = new Map(); for (const id of ids) { await seen.delete(id); } };");
  });
});

describe("small synchronous calls", () => {
  const handler = (body: string) => `import fs from "node:fs"; app.get("/x", (req, res) => { ${body} res.end(); });`;
  it("are not reported in the loop of a heavier one", () => {
    assert.equal(expectFires(SYNC, handler("for (const f of files) { if (fs.existsSync(f)) out.push(fs.readFileSync(f)); }")).length, 1);
    expectFires(SYNC, handler("for (const f of files) { if (fs.existsSync(f)) out.push(f); }"));
  });
  const reached = (body: string) => ({
    "src/app.js": 'import express from "express"; import { load } from "./load.js"; const app = express(); app.get("/x", (req, res) => { res.json(load(req.query.a)); });',
    "src/load.js": `import fs from "node:fs"; export const load = (p) => { ${body} };`,
  });
  it("in a helper are weighed the same way", async () => {
    const heavy = await scan(reached("if (fs.existsSync(p)) return fs.readFileSync(p); return null;"), REACH);
    assert.deepEqual(heavy.map((f) => [f.severity, /`(\w+)`/.exec(f.message)![1]]), [["error", "readFileSync"]]);
    const small = await scan(reached("if (fs.existsSync(p)) return fs.statSync(p); return null;"), REACH);
    assert.deepEqual(small.map((f) => [f.severity, /`(\w+)`/.exec(f.message)![1]]), [["warn", "existsSync"]]);
    const loop = await scan(reached("const out = []; for (const x of p) out.push(fs.statSync(x)); return out;"), REACH);
    assert.deepEqual(loop.map((f) => f.severity), ["error"]);
  });
});

describe("a loop with a known number of passes", () => {
  const log = "for (const c of changes) await prisma.log.create({ data: c });";
  it("over a list filled by hand", () => {
    expectSilent(LOOP, `const f = async (a, b) => { const changes = []; if (a) changes.push({ a }); if (b) changes.push({ b }); ${log} };`);
    expectFires(LOOP, `const f = async (rows) => { const changes = []; for (const r of rows) changes.push({ r }); ${log} };`);
    expectFires(LOOP, `const f = async (rows) => { const changes = []; rows.forEach((r) => changes.push({ r })); ${log} };`);
    expectFires(LOOP, `const f = async (rows) => { const changes = []; changes.push(...rows); ${log} };`);
  });
  it("over what a helper writes out", async () => {
    const files = (other: string) => ({
      "src/x.js": `const filters = (v, rows) => { if (!v) return [{ rows }]; return ${other}; };
        export const find = async (v, rows) => { for (const where of filters(v, rows)) { await prisma.value.update({ where, data: { seen: true } }); } };`,
    });
    assert.equal((await scan(files("[{ v }, { rows }]"), LOOP)).length, 0);
    assert.equal((await scan(files("[{ v }, ...rows]"), LOOP)).length, 1);
    assert.equal((await scan(files("rows.map((r) => ({ r }))"), LOOP)).length, 1);
  });
  it("that asks once and keeps something that is never empty", () => {
    const code = (kept: string) =>
      `const f = async (rows, events) => { let byId = null; for (const r of rows) { if (!byId) { const found = await prisma.stage.findMany({ where: { id: { in: events.map((e) => e.id) } } }); byId = ${kept}; } use(r, byId); } };`;
    expectSilent(LOOP, code("new Map(found.map((x) => [x.id, x]))"));
    expectFires(LOOP, code("found[0]"));
  });
});

describe("a rule that calls one finding a warning", () => {
  const files = { "src/app.js": 'import fs from "node:fs"; import express from "express"; const app = express(); app.get("/x", (req, res) => { res.json(fs.existsSync("a")); });' };
  it("is heard in a project scan, unless the config sets the severity", async () => {
    assert.deepEqual((await scan(files, SYNC)).map((f) => f.severity), ["warn"]);
    const config = { "node-doctor.config.json": `{ "diagnostics": { "${SYNC}": "error" } }` };
    assert.deepEqual((await scan({ ...files, ...config }, SYNC)).map((f) => f.severity), ["error"]);
  });
});

describe("a fan-out that opens little", () => {
  it("translations come from a catalogue in the process", () => {
    expectSilent(FAN_OUT, 'export const f = (rows) => Promise.all(rows.map(async (p) => ({ t: await getTranslation(p.locale, "common") })));');
    expectFires(FAN_OUT, "export const f = (rows) => Promise.all(rows.map(async (p) => ({ t: await translateText(p.text, p.locale) })));");
    expectFires(FAN_OUT, 'export const f = (rows) => Promise.all(rows.map(async (p) => { const t = await getTranslation(p.locale, "common"); await sendMail(p, t); }));');
  });
  it("Prisma gathers findUnique into one query, and nothing else", () => {
    const code = (query: string) => `export const f = (ids) => Promise.all(ids.map(async (id) => { const t = await ${query}({ where: { id } }); return { id, t }; }));`;
    expectSilent(FAN_OUT, code("prisma.team.findUnique"));
    expectSilent(FAN_OUT, code("this.prismaClient.team.findUnique"));
    expectFires(FAN_OUT, code("prisma.team.findFirst"));
    expectFires(FAN_OUT, code("repo.findUnique"));
    expectFires(FAN_OUT, "export const f = (ids) => Promise.all(ids.map(async (id) => { const t = await prisma.team.findUnique({ where: { id } }); await fetch(t.url); }));");
  });
  it("one transaction runs its queries in turn", () => {
    const code = (extra: string) => `export const f = (rows) => db.transaction(async (tx) => { await Promise.all(rows.map(async (r) => { await tx.query("INSERT INTO t VALUES (?)", [r.id]); ${extra} })); });`;
    expectSilent(FAN_OUT, code(""));
    expectFires(FAN_OUT, code("await fetch(r.url);"));
  });
  it("a private helper only ever given written-out lists", () => {
    const code = (call: string, head = "") => `${head} async function removeAll(rows) { await Promise.all(rows.map((f) => fs.rm(f))); } export const f = async (a, b, rows) => { const both = [a, b]; await removeAll(both); await ${call}; };`;
    expectSilent(FAN_OUT, code("removeAll([a])"));
    expectFires(FAN_OUT, code("removeAll(rows)"));
    expectFires(FAN_OUT, code("each(removeAll)"));
    expectFires(FAN_OUT, code("removeAll([a])", "export"));
  });
  it("what one person connected by hand, not everybody's or the caller's", () => {
    expectSilent(FAN_OUT, "export const f = (user) => Promise.all(user.credentials.map((c) => refresh(c)));");
    expectSilent(FAN_OUT, "export const f = (calendarCredentials) => Promise.all(calendarCredentials.map((c) => refresh(c)));");
    expectFires(FAN_OUT, "export const f = async () => { const usersWithCredentials = await User.findAll(); await Promise.all(usersWithCredentials.map((u) => refresh(u))); };");
    expectFires(FAN_OUT, "export const f = (user) => Promise.all(user.orders.map((c) => refresh(c)));");
    expectFires(FAN_OUT, "export const f = async () => { const webhooks = await Webhook.findAll(); await Promise.all(webhooks.map((w) => refresh(w))); };");
    expectFires(FAN_OUT, 'app.post("/x", async (req, res) => { await Promise.all(req.body.webhooks.map((w) => refresh(w))); res.end(); });');
  });
});

describe("options of one member", () => {
  const code = (some: string) => `const f = (userId, orgId) => prisma.option.findMany({ where: { assigned: { some: ${some} } } });`;
  it("belong to one person", () => {
    expectSilent(PAGE, code("{ member: { userId } }"));
    expectFires(PAGE, code("{ member: { active: true } }"));
    expectFires(PAGE, code("{ eventType: { teamId: orgId } }"));
  });
});
