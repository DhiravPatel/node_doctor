/** Findings that were true and that nobody would act on, and how serious a loop is. Each silent case has a neighbour that must keep firing. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const scan = async (files: Record<string, string>, rule: string) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p31-"));
  try {
    for (const [name, code] of Object.entries(files)) await writeFile(join(dir, name), code);
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === rule);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("no-query-in-loop: an error only for a list that grows", () => {
  const severities = (body: string) => findingsFor("no-query-in-loop", `import prisma from "./db"; ${body}`).map((f) => f.severity);
  const QUERY = "await prisma.item.update({ where: { id: x.id }, data: { seen: true } });";

  test("from the request, or from a query without a limit", () => {
    assert.deepEqual(severities(`export async function f(req, res) { for (const x of req.body.items) { ${QUERY} } }`), ["error"]);
    assert.deepEqual(severities(`export async function f() { const all = await prisma.item.findMany({ where: { seen: false } }); for (const x of all) { ${QUERY} } }`), ["error"]);
    assert.deepEqual(severities(`export async function f(req, res) { const xs = req.body.items; for (let i = 0; i < xs.length; i++) { const x = xs[i]; ${QUERY} } }`), ["error"]);
  });

  test("the parts of one thing, or one capped page, are a warning", () => {
    assert.deepEqual(severities(`export async function f(id) { const cart = await prisma.cart.findUnique({ where: { id } }); for (const x of cart.coupons) { ${QUERY} } }`), ["warn"]);
    assert.deepEqual(severities(`const BATCH = 100; export async function f() { const due = await prisma.item.findMany({ where: { seen: false }, take: BATCH }); for (const x of due) { ${QUERY} } }`), ["warn"]);
    assert.deepEqual(severities(`export async function f(contactId) { const own = await prisma.item.findMany({ where: { contactId } }); for (const x of own) { ${QUERY} } }`), ["warn"]);
  });

  test("a large page is not a few", () => {
    assert.deepEqual(severities(`export async function f() { const due = await prisma.item.findMany({ where: { seen: false }, take: 5000 }); for (const x of due) { ${QUERY} } }`), ["error"]);
  });

  test("the lines of one order, for every order of the request", () => {
    assert.deepEqual(severities(`export async function f(req, res) { for (const o of req.body.orders) { for (const x of o.parts) { ${QUERY} } } }`), ["error"]);
    assert.deepEqual(severities(`export async function f() { const all = await prisma.order.findMany(); await Promise.all(all.map(async (o) => { const own = lines(o); for (const x of own) { ${QUERY} } })); }`), ["error"]);
  });

  test("a loop that walks no list says nothing about its length", () => {
    assert.deepEqual(severities(`export async function f(from, to) { for (let d = from; d <= to; d++) { await prisma.day.update({ where: { d }, data: { seen: true } }); } }`), ["error"]);
  });
});

describe("no-unbounded-promise-all: the order of a list, as somebody dragged it", () => {
  const R = "no-unbounded-promise-all";
  const save = (list: string, data: string, before = "") => ({
    "package.json": `{ "name": "a", "type": "module", "dependencies": { "@prisma/client": "5", "express": "4" } }`,
    "a.ts": `import { PrismaClient } from "@prisma/client"; import express from "express"; const prisma = new PrismaClient(); const app = express();
      app.post("/order", async (req, res) => { ${before} await Promise.all(${list}.map((id, position) => prisma.plan.update({ where: { id }, data: ${data} }))); res.end(); });`,
  });

  test("only the place is written", async () => {
    assert.equal((await scan(save("req.body.ids", "{ position }"), R)).length, 0);
    assert.equal((await scan(save("req.body.ids", "{ sortOrder: position + 1 }"), R)).length, 0);
  });

  test("anything else written, or a whole table numbered anew, is a fan-out", async () => {
    assert.equal((await scan(save("req.body.ids", "{ position, seen: true }"), R)).length, 1);
    assert.equal((await scan(save("req.body.ids", "{ seen: true }"), R)).length, 1);
    assert.equal((await scan(save("all", "{ position }", "const all = await prisma.plan.findMany();"), R)).length, 1);
  });
});

describe("require-pagination-limit: rows read to be removed with their owner", () => {
  const R = "require-pagination-limit";
  const read = (where: string, after: string) => `import prisma from "./db"; export async function f(id) { const reminders = await prisma.reminder.findMany({ where: ${where}, select: { id: true, ref: true } }); ${after} }`;
  const OWNED = "{ step: { workflowId: id }, booking: { type: { ownerId: id } } }";

  test("every one has to go", () => {
    expectSilent(R, read(OWNED, "await Repo.deleteAllReminders(reminders);"));
    expectSilent(R, read(OWNED, "if (reminders.length) await cancelReminders(reminders);"));
  });

  test("also used for something else, or everybody's", () => {
    expectFires(R, read(OWNED, "await Repo.deleteAllReminders(reminders); return reminders;"));
    expectFires(R, read(OWNED, "return reminders;"));
    expectFires(R, read("{ at: { lt: new Date() } }", "await Repo.deleteAllReminders(reminders);"));
    expectFires(R, read("{ step: { workflowId: { not: id } } }", "await Repo.deleteAllReminders(reminders);"));
  });
});
