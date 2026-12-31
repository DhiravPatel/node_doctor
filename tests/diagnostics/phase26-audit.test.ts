/**
 * Phase 26: what a random sample of the findings on 73 real projects got wrong. Every
 * silent case is paired with one that differs only in the fact that decides.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";
import type { Finding } from "../../src/core/types.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

let root = "";
before(async () => void (root = await mkdtemp(join(tmpdir(), "nd-p26-"))));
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

const SQL = "no-sql-template-interpolation";
const DATE = "no-local-date-as-iso-datestring";
const PAGE = "require-pagination-limit";
const STATUS = "no-error-response-with-success-status";
const FAN_OUT = "no-unbounded-promise-all";
const LOOP = "no-query-in-loop";

describe("LIMIT start,size", () => {
  const code = (sql: string, start = "size * page") =>
    `app.get("/x", async (req, res) => { const size = req.query.size; const page = 2; let start = ${start}; if (start < 0) start = 0; res.json(await db.runQuery(${sql})); });`;
  it("text in the size spoils the number in front of it", () => {
    expectSilent(SQL, code('"SELECT * FROM t LIMIT " + start + "," + size'));
    expectSilent(SQL, code("`SELECT * FROM t LIMIT ${start}, ${size}`"));
  });
  it("not when the size comes first, or the start is not made from it", () => {
    expectFires(SQL, code('"SELECT * FROM t LIMIT " + size + " OFFSET " + start'));
    expectFires(SQL, code('"SELECT * FROM t LIMIT " + start + "," + size', "10 * page"));
    expectFires(SQL, code('"SELECT * FROM t WHERE a IN (" + start + "," + size + ")"'));
  });
});

describe("a query after return", () => {
  const code = (before: string) => `app.get("/x", async (req, res) => { ${before} try { await db.query("DELETE FROM t WHERE id = '" + req.query.id + "'"); } catch (e) { res.sendStatus(500); } });`;
  it("never runs", () => {
    expectSilent(SQL, code("return res.sendStatus(204);"));
    expectFires(SQL, code("if (!req.query.id) return res.sendStatus(204);"));
  });
});

describe("a date copied from local midnight", () => {
  const code = (step: string, reset = "today.setHours(0, 0, 0, 0);") => `const today = new Date(); ${reset} ${step}`;
  it("is still at midnight after moving by whole days", () => {
    expectFires(DATE, code("const mon = new Date(today); mon.setDate(today.getDate() - 3); export const day = mon.toISOString().slice(0, 10);"));
    expectFires(DATE, code("const mon = new Date(today); export const day = new Date(mon.getTime() - weeks * 7 * 86400000).toISOString().slice(0, 10);"));
    expectFires(DATE, code("const DAY = 24 * 60 * 60 * 1000; export const day = new Date(today.getTime() + DAY).toISOString().slice(0, 10);"));
  });
  it("is not when the original is any time of day, or it moves by hours", () => {
    expectSilent(DATE, code("const mon = new Date(today); mon.setDate(today.getDate() - 3); export const day = mon.toISOString().slice(0, 10);", ""));
    expectSilent(DATE, code("export const day = new Date(today.getTime() + 330 * 60000).toISOString().slice(0, 10);"));
    expectSilent(DATE, code("const mon = new Date(today); mon.setHours(12); export const day = mon.toISOString().slice(0, 10);"));
    expectSilent(DATE, code("const mon = new Date(today); mon.setTime(other); export const day = mon.toISOString().slice(0, 10);"));
  });
});

describe("a 200 that a comment explains", () => {
  const code = (comment: string) => `app.get("/x", async (req, res) => { try { res.json(await run()); } catch (err) {\n${comment}\nreturn res.json({ error: err.message }); } });`;
  it("was chosen", () => {
    expectSilent(STATUS, code("// Returned as 200 so the message reaches the UI"));
    expectSilent(STATUS, code("/* 200 on purpose: the partner retries anything else */"));
    expectFires(STATUS, code("// send the message to the UI"));
    expectFires(STATUS, code("// TODO: this should not be a 200"));
  });
});

describe("a write after the claim failed and left", () => {
  const code = (step: string) => `for (const id of ids) { const r = await Order.updateOne({ _id: id, state: "new" }, { $set: { state: "mine" } }); ${step} await Order.updateOne({ _id: id }, { $set: { done: true } }); }`;
  it("only runs for a row that was won", () => {
    const lines = (step: string) => findingsFor(LOOP, `import { Order } from "./models/order.js"; import mongoose from "mongoose";\nexport async function run(ids) { ${code(step)} }`).length;
    const kept = lines("if (r.modifiedCount === 0) { log(id); }");
    assert.equal(lines("if (r.modifiedCount === 0) continue;"), kept - 1);
  });
});

describe("a bounded fan-out", () => {
  const code = (options: string) => `export async function run(u) { const res = await axios.get(u, ${options}); const posts = res.data.data || []; return Promise.all(posts.map(async (p) => axios.get(p.url))); }`;
  it("by the page size asked of the other service", () => {
    expectSilent(FAN_OUT, code("{ params: { limit: 10 } }"));
    expectFires(FAN_OUT, code("{ params: { limit: size } }"));
    expectFires(FAN_OUT, code("{ params: { sort: 10 } }"));
  });
  it("in a script run by hand", () => {
    const all = "export const run = (files) => Promise.all(files.map(async (f) => fetch(f)));";
    expectSilent(FAN_OUT, all, { filePath: "/app/scripts/build.mjs" });
    expectFires(FAN_OUT, all, { filePath: "/app/src/build.mjs" });
  });
});

describe("a findMany filter put together in steps", () => {
  const code = (steps: string) => `export async function find(l) { const where = {}; ${steps} return prisma.team.findMany({ where, select }); }`;
  it("is bounded when every way through bounds it", () => {
    expectSilent(PAGE, code('if ("id" in l) where.id = l.id; else { where.userId = l.userId; }'));
    expectSilent(PAGE, code("where.userId = l.userId; if (l.on) where.on = true;"));
    expectFires(PAGE, code("if (l.id) where.id = l.id;"));
    expectFires(PAGE, code('if (l.id) where.id = l.id; else where.state = "on";'));
  });
  it("is read in the helper that builds it", async () => {
    const files = (more: string) => ({
      "src/where.js": `export async function whereFor(id) { ${more} return { where: { userId: id } }; }`,
      "src/repo.js": 'import { whereFor } from "./where.js"; export async function find(id) { const { where } = await whereFor(id); return prisma.membership.findMany({ where }); }',
    });
    assert.equal((await scan(files(""), PAGE)).length, 0);
    assert.equal((await scan(files("if (!id) return { where: { accepted: true } };"), PAGE)).length, 1);
  });
  it("by the parent the rows are parts of", () => {
    const by = (model: string, key: string) => `prisma.${model}.findMany({ where: { ${key}: id } });`;
    expectSilent(PAGE, by("rolePermission", "roleId"));
    expectFires(PAGE, by("user", "roleId"));
    expectSilent(PAGE, by("host", "eventTypeId"));
    expectFires(PAGE, by("product", "typeId"));
  });
});

describe("a client under another name", () => {
  const files = (from: string) => ({
    "src/sync.js": 'import { readFileSync } from "node:fs"; export function load() { return readFileSync("x"); }',
    "src/app.js": `import web from "${from}"; import { load } from "./sync.js"; web.get("/list", (err, reply) => { load(); });`,
  });
  it("is not a router", async () => {
    assert.equal((await scan(files("request"), "no-sync-io-reachable-from-handler")).length, 0);
    assert.equal((await scan(files("./router.js"), "no-sync-io-reachable-from-handler")).length, 1);
  });
});

describe("text appended to the caller's", () => {
  const code = (more: string) =>
    `app.post("/x", async (req, res) => { const s = req.body; const q = {}; q.where = "a = 0"; if (s.p) q.where += " AND b = '" + s.p + "'"; ${more} res.json(await db.runQuery("SELECT * FROM o WHERE " + q.where)); });`;
  it("takes nothing away, whatever it is", () => {
    expectFires(SQL, code(""));
    expectFires(SQL, code('q.where += " AND c = " + other;'));
    expectFires(SQL, code('let start = s.size * s.page; q.where += " LIMIT " + start;'));
  });
  it("another value in its place does, and an unknown value alone proves nothing", () => {
    expectSilent(SQL, code("q.where = other;"));
    expectSilent(SQL, code("q.where = escapeAll(q.where);"));
    expectSilent(SQL, `app.post("/x", async (req, res) => { let where = "a = 0"; where += " AND c = " + other; res.json(await db.runQuery("SELECT * FROM o WHERE " + where)); });`);
  });
});
