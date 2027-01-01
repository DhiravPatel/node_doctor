/** Causes found by two auditors on a fresh sample. Each silent case was a real finding; the one beside it must stay. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const scan = async (files: Record<string, string>, rule: string) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p30-"));
  try {
    for (const [name, code] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === rule);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("migration-add-not-null-without-default: a table that is still empty", () => {
  const CREATE = `CREATE TABLE IF NOT EXISTS "hooks" ("id" serial PRIMARY KEY);`;
  const ADD = `ALTER TABLE "hooks" ADD COLUMN "owner" varchar(100) NOT NULL;`;
  const MINUTE = 60_000;
  /** Files of one Drizzle folder, each with the time its journal gives. */
  const drizzle = async (files: [sql: string, when: number][]) => {
    const tag = (i: number): string => `000${i}_step`;
    const entries = files.map(([, when], idx) => ({ idx, when: 1_783_000_000_000 + when, tag: tag(idx) }));
    const sql = Object.fromEntries(files.map(([text], i) => [`db/migrations/${tag(i)}.sql`, text]));
    return (await scan({ ...sql, "db/migrations/meta/_journal.json": JSON.stringify({ entries }) }, "migration-add-not-null-without-default")).length;
  };

  test("silent when the migration written just before creates it", async () => {
    assert.equal(await drizzle([["SELECT 1;", 0], [CREATE, 5 * MINUTE], [ADD, 25 * MINUTE]]), 0);
    assert.equal(await drizzle([[CREATE, 0], [ADD, 1]]), 0);
  });
  test("fires when the table is older, has rows, or was there already", async () => {
    assert.equal(await drizzle([[CREATE, 0], [ADD, 24 * 60 * MINUTE]]), 1);
    assert.equal(await drizzle([[CREATE, 0], [`INSERT INTO "hooks" DEFAULT VALUES;`, MINUTE], [ADD, 2 * MINUTE]]), 1);
    assert.equal(await drizzle([[CREATE, 0], [CREATE, 48 * 60 * MINUTE], [ADD, 48 * 60 * MINUTE + 5000]]), 1);
  });
  test("a journal counted up by one only speaks for the file before", async () => {
    assert.equal(await drizzle([[CREATE, 0], ["SELECT 1;", 1], [ADD, 2]]), 1);
  });
  test("Prisma folders carry their time in the name; without a time it fires", async () => {
    const prisma = async (then: string, now: string) =>
      (await scan({ [`prisma/migrations/${then}_a/migration.sql`]: CREATE, [`prisma/migrations/${now}_b/migration.sql`]: ADD }, "migration-add-not-null-without-default")).length;
    assert.equal(await prisma("20260412101500", "20260412103000"), 0);
    assert.equal(await prisma("20260412101500", "20260514103000"), 1);
    assert.equal((await scan({ "db/migrations/001_a.sql": CREATE, "db/migrations/002_b.sql": ADD }, "migration-add-not-null-without-default")).length, 1);
  });
  test("the same file may create it, unless it fills it first", async () => {
    assert.equal(await drizzle([["SELECT 1;", 0], [CREATE + ADD, MINUTE]]), 0);
    assert.equal(await drizzle([["SELECT 1;", 0], [`${CREATE} INSERT INTO hooks DEFAULT VALUES; ${ADD}`, MINUTE]]), 1);
  });
});

describe("no-query-in-loop: which loop grows", () => {
  const R = "no-query-in-loop";
  const inHandler = (body: string): string => `const { PrismaClient } = require("@prisma/client"); const db = new PrismaClient(); async function f(items) { ${body} }`;
  const count = (body: string): number => findingsFor(R, inHandler(body)).length;

  test("fires when a fixed list sits inside a growing one", () => {
    assert.equal(count(`for (const it of items) for (const kind of ["a", "b"]) await db.row.create({ data: { id: it.id, kind } });`), 1);
    assert.equal(count(`for (const it of items) { for (let i = 0; i < 3; i++) { await db.row.update({ where: { id: it.id }, data: { i } }); } }`), 1);
    // The inner `break` ends the inner loop only.
    assert.equal(count(`for (const it of items) { for (const m of [{ id: it.id }, { code: it.id }]) { const row = await db.row.update({ where: { id: m.id }, data: {} }); if (row) break; } }`), 1);
  });
  test("one report when the growing loop sends the same query itself", () => {
    assert.equal(count(`for (const it of items) { for (const m of [{ id: it.id }, { code: it.id }]) { await db.row.update({ where: m, data: {} }); } await db.row.update({ where: { key: it.id }, data: {} }); }`), 1);
  });
  test("silent when every loop is fixed, and when the first answer ends them all", () => {
    assert.equal(count(`for (const a of ["x", "y"]) for (const kind of ["a", "b"]) await db.row.create({ data: { a, kind } });`), 0);
    assert.equal(count(`for (const it of items) { for (const kind of ["a", "b"]) { await db.row.create({ data: { kind } }); } break; }`), 0);
  });

  test("silent in a loop that pauses in every pass, not where only a failure or a branch does", () => {
    const QUERY = "await db.row.update({ where: { id: it.id }, data: it });";
    expectSilent(R, inHandler(`for (const it of items) { ${QUERY} await sleep(200); }`));
    expectSilent(R, inHandler(`for (const it of items) { try { ${QUERY} } finally { await new Promise((done) => setTimeout(done, 500)); } }`));
    expectFires(R, inHandler(`for (const it of items) { ${QUERY} await sleep(0); }`));
    expectFires(R, inHandler(`for (const it of items) { ${QUERY} if (it.slow) await sleep(200); }`));
    expectFires(R, inHandler(`for (const it of items) { try { ${QUERY} } catch { await sleep(200); } }`));
  });

  const route = (body: string) => scan({ "package.json": `{"dependencies":{"express":"4","mongodb":"6"}}`, "src/app.js": `const express = require("express"); const app = express(); app.post("/ads", async (req, res) => { ${body} res.end(); }); module.exports = app;` }, R);
  test("silent over the cards of one ad, not over rows with that name or rows to insert", async () => {
    assert.equal((await route(`const cards = Array.isArray(req.body.cards) ? req.body.cards : []; for (const card of cards) { await db.collection("ads").updateOne({ key: card.key }, { $set: card }); }`)).length, 0);
    assert.equal((await route(`for (const [id, d] of Object.entries(req.body.discounts)) { await db.collection("lines").updateOne({ id }, { $set: { d } }); }`)).length, 0);
    assert.equal((await route(`const cards = await db.collection("cards").find({}).toArray(); for (const card of cards) { await db.collection("ads").updateOne({ key: card.key }, { $set: card }); }`)).length, 1);
    assert.equal((await route(`for (const card of req.body.cards) { await db.collection("ads").insertOne(card); }`)).length, 1);
    assert.equal((await route(`for (const order of req.body.orders) { await db.collection("orders").updateOne({ id: order.id }, { $set: order }); }`)).length, 1);
  });
});

describe("require-pagination-limit", () => {
  const R = "require-pagination-limit";
  const find = (options: string, rest = ""): string => `async function f(userIds, now, ids) { const rows = await prisma.hold.findMany(${options}); ${rest || "return rows;"} }`;

  test("silent for what listed people hold that has not run out", () => {
    expectSilent(R, find(`{ where: { userId: { in: userIds }, releaseAt: { gt: now } } }`));
    expectSilent(R, find(`{ where: { userId: { in: userIds }, expiresAt: { gte: new Date() } } }`));
  });
  test("fires without an owner, for what has run out, and for a date that is no expiry", () => {
    expectFires(R, find(`{ where: { expiresAt: { gt: new Date() } } }`));
    expectFires(R, find(`{ where: { userId: { in: userIds }, expiresAt: { lt: new Date() } } }`));
    expectFires(R, find(`{ where: { userId: { in: userIds }, createdAt: { gt: new Date() } } }`));
    expectFires(R, find(`{ where: { userId: { in: userIds }, expiresAt: { gt: new Date(0) } } }`));
  });
  test("silent for ids that only narrow another query", () => {
    expectSilent(R, find(`{ where: { userId: { in: userIds } }, select: { id: true } }`, `const own = rows.map((r) => r.id); return prisma.slot.findMany({ where: { holdId: { in: own } }, take: 50 });`));
    expectSilent(R, find(`{ where: { parent: { id: { in: ids } } }, select: { id: true } }`));
  });
  test("fires when the ids are given out, or come with more", () => {
    expectFires(R, find(`{ where: { userId: { in: userIds } }, select: { id: true } }`));
    expectFires(R, find(`{ where: { parent: { id: { in: ids } } }, select: { id: true, title: true } }`));
    expectFires(R, find(`{ where: { active: true }, select: { id: true } }`, `return prisma.slot.findMany({ where: { holdId: { in: rows.map((r) => r.id) } }, take: 5 });`));
  });
});

describe("no-unclamped-month-shift: the start of a window", () => {
  const R = "no-unclamped-month-shift";
  const shifted = (use: string, sign = "-"): string => `function f(rows, today = new Date()) { const d = new Date(today); d.setMonth(d.getMonth() ${sign} 3); ${use} }`;

  test("silent when months off today only say from here on", () => {
    expectSilent(R, shifted("return db.find({ at: { $gte: d } });"));
    expectSilent(R, shifted("return rows.filter((r) => r.at >= d);"));
    expectSilent(R, shifted("return `SELECT 1 FROM t WHERE at >= '${d.toISOString().split(\"T\")[0]}'`;"));
    expectSilent(R, shifted("return { from: iso(d), to: iso(today) };"));
    expectSilent(R, shifted("let from = d.toISOString().slice(0, 10); let until = new Date().toISOString(); if (rows.until) until = rows.until; return pool.execute(sql, [1, from, until]);"));
    expectSilent(R, `function f() { const t = partsOf(new Date()); const d = new Date(Date.UTC(t.year, t.month - 1, t.day)); d.setUTCMonth(d.getUTCMonth() - 3); return { startDate: ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()), endDate: ymd(t.year, t.month, t.day) }; }`);
    expectSilent(R, `const now = new Date(); db.find({ at: { gte: new Date(now.getFullYear(), now.getMonth() - 6, now.getDate()) } });`);
  });
  test("fires on a shift forward, a date that is kept, and a date that came from elsewhere", () => {
    expectFires(R, shifted("return db.find({ at: { $gte: d } });", "+"));
    expectFires(R, shifted("return db.sub.create({ startDate: d, endDate: today });"));
    expectFires(R, shifted("return { from: d };"));
    expectFires(R, shifted("return d;"));
    expectFires(R, shifted("return rows.filter((r) => r.at <= d);"));
    expectFires(R, `function f(sub) { const d = new Date(sub.paidAt); d.setMonth(d.getMonth() - 1); return db.find({ at: { $gte: d } }); }`);
  });
  test("fires where the month itself is used: a label or a key skips a month on the 31st", () => {
    expectFires(R, shifted("return d.toLocaleString('en', { month: 'long' });"));
    expectFires(R, shifted("return { from: d.toISOString().slice(0, 7), to: iso(today) };"));
    expectFires(R, shifted("return `?start_month=${d.getMonth() + 1}`;"));
  });
  test("the message does not claim every shift is wrong", () => {
    const [found] = expectFires(R, shifted("return d;"));
    assert.match(found!.message, /whenever the target month is shorter/);
  });
});

describe("no-unbounded-promise-all: a list of names from a namespace", () => {
  const files = (type: string) => ({
    "package.json": "{}",
    "src/types.ts": `export namespace Risk { export type Category = ${type}; }`,
    "src/audit.ts": `import type { Risk } from "./types"; export async function run(categories: Risk.Category[]) { return Promise.all(categories.map(async (c) => await fetch("https://x.test/" + c))); }`,
    "src/app.ts": `import { run } from "./audit"; export const handler = async (req: any, res: any) => { res.json(await run(req.body.categories.split(","))); };`,
  });
  test("silent for a union, fires for any string", async () => {
    assert.equal((await scan(files(`"nodes" | "files"`), "no-unbounded-promise-all")).length, 0);
    assert.equal((await scan(files("string"), "no-unbounded-promise-all")).length, 1);
  });
});
