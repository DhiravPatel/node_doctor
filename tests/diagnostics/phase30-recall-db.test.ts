/** Bugs an auditor found by reading whole files, which no rule had reported. Each has a near case that is fine. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { lintSource, scanProject } from "../../src/core/scan.ts";
import { DIAGNOSTICS_BY_ID } from "../../src/core/registry.ts";

const scan = async (files: Record<string, string>, rule: string, dependencies: Record<string, string> = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p30-db-"));
  try {
    for (const [name, code] of Object.entries({ "package.json": JSON.stringify({ name: "x", dependencies }), ...files })) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === rule);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const lint = (rule: string, sourceText: string, capabilities: string[], filePath = "/repo/src/a.ts") =>
  lintSource({ filePath, sourceText, diagnostics: [DIAGNOSTICS_BY_ID.get(rule)!], capabilities: new Set(["node", "typescript", ...capabilities]) }).findings.filter((f) => f.diagnostic === rule);

describe("a handler whose catch answers nothing", () => {
  const R = "no-error-response-with-success-status";
  const adonis = (body: string, name = "show") =>
    lint(R, `export default class UsersController { async ${name}({ request, response }: HttpContext) { ${body} } }`, ["adonis"], "/repo/app/controllers/users_controller.ts");
  const WORK = "const row = await Users.load(request.input('id')); return response.ok({ row });";

  test("AdonisJS sends an empty 200, and the message says so", () => {
    for (const body of ["", "console.error(e);"]) {
      const found = adonis(`try { ${WORK} } catch (e) { ${body} }`);
      assert.equal(found.length, 1, body);
      assert.match(found[0]!.message, /AdonisJS sends HTTP 200 with an empty body/);
    }
    assert.match(adonis(`try { ${WORK} } catch {}`)[0]!.message, /no log says otherwise/);
    assert.doesNotMatch(adonis(`try { ${WORK} } catch (e) { console.error(e); }`)[0]!.message, /no log says otherwise/);
  });

  test("Express leaves the client waiting, Fastify sends an empty 200", () => {
    const express = lint(R, `app.get("/u", async (req, res) => { try { res.json(await load(req.query.id)); } catch (e) { console.log(e); } });`, ["express"]);
    assert.equal(express.length, 1);
    assert.match(express[0]!.message, /no answer is ever sent/);
    assert.doesNotMatch(express[0]!.message, /200/);
    const fastify = lint(R, `app.get("/u", async (request, reply) => { try { const u = await load(request.query.id); return reply.send(u); } catch (e) {} });`, ["fastify"]);
    assert.match(fastify[0]!.message, /Fastify sends HTTP 200/);
  });

  test("is silent when somebody answers, explains it, or nothing in the try can fail", () => {
    const silent = [
      `try { ${WORK} } catch (e) { throw e; }`,
      `try { ${WORK} } catch (e) { return response.internalServerError({ message: "x" }); }`,
      `try { ${WORK} } catch (e) { /* the page polls again */ }`,
      `try { ${WORK} } catch (e) {} finally { response.status(500); }`,
      `try { ${WORK} } catch (e) {} return response.notFound({ message: "x" });`,
      `try { return response.ok({ up: true }); } catch (e) {}`,
      `try { await warmCache(); } catch (e) {}`,
    ];
    for (const body of silent) assert.equal(adonis(body).length, 0, body);
    assert.equal(adonis(`try { ${WORK} } catch (e) {}`, "webhook").length, 0);
  });

  test("a helper without a handler's parameters is not a handler", () => {
    assert.equal(lint(R, `async function load(id, res) { try { res.json(await get(id)); } catch (e) {} }`, ["express"]).length, 0);
  });
});

describe("no-untransacted-dependent-writes: rows deleted and written again", () => {
  const R = "no-untransacted-dependent-writes";
  const drizzle = (body: string, head = `import { db } from "./db";`) =>
    lint(R, `import { eq, and, lt } from "drizzle-orm"; import { roleRights, audits } from "./schema"; ${head} export async function save(roleId: number, ids: number[]) { ${body} }`, ["drizzle"]);
  const REMOVE = "await db.delete(roleRights).where(eq(roleRights.roleId, roleId));";
  const INSERT = "await db.insert(roleRights).values(ids.map((rightId) => ({ roleId, rightId })));";

  test("Drizzle, also with the insert in an `if` or the rows in a variable", () => {
    for (const insert of [INSERT, `if (ids.length > 0) { ${INSERT} }`, "const rows = ids.map((rightId) => ({ roleId, rightId })); await db.insert(roleRights).values(rows).returning();", "const rows = []; for (const rightId of ids) rows.push({ roleId, rightId }); await db.insert(roleRights).values(rows);"]) {
      const found = drizzle(`${REMOVE} ${insert}`);
      assert.equal(found.length, 1, insert);
      assert.match(found[0]!.message, /rows with this `roleId`.*db\.transaction/);
    }
  });

  test("Drizzle stays silent when it is one step, or not a replacement", () => {
    const silent = [
      `await db.transaction(async (tx) => { ${`${REMOVE} ${INSERT}`.replaceAll("db.", "tx.")} });`,
      `${REMOVE} await db.insert(audits).values({ roleId });`,
      `await db.delete(roleRights).where(and(eq(roleRights.roleId, roleId), lt(roleRights.until, new Date()))); ${INSERT}`,
      `${INSERT} ${REMOVE}`,
      `if (ids.length === 0) { ${REMOVE} return; } ${INSERT}`,
      `try { ${REMOVE} ${INSERT} } catch (e) { await db.insert(roleRights).values(old); throw e; }`,
    ];
    for (const body of silent) assert.equal(drizzle(body).length, 0, body);
    // The caller may have opened a transaction on the connection it passes.
    assert.equal(lint(R, `import { eq } from "drizzle-orm"; async function save(db, roleId, ids) { ${REMOVE} ${INSERT} }`, ["drizzle"]).length, 0);
    assert.equal(lint(R, `import { eq } from "drizzle-orm"; import { db } from "./db"; async function seed(roleId, ids) { ${REMOVE} ${INSERT} }`, ["drizzle"], "/repo/src/seeds/roles.ts").length, 0);
  });

  test("Prisma", () => {
    const pair = (on: string) => `await ${on}.rule.deleteMany({ where: { planId } }); await ${on}.rule.createMany({ data: rules.map((r) => ({ planId, name: r.name })) });`;
    assert.equal(lint(R, `async function save(planId, rules) { ${pair("prisma")} }`, ["prisma"]).length, 1);
    assert.equal(lint(R, `async function save(planId, rules) { await prisma.$transaction(async (tx) => { ${pair("tx")} }); }`, ["prisma"]).length, 0);
    assert.equal(lint(R, `async function save(planId, rules) { await prisma.$transaction([prisma.rule.deleteMany({ where: { planId } }), prisma.rule.createMany({ data: rules.map((r) => ({ planId })) })]); }`, ["prisma"]).length, 0);
    assert.equal(lint(R, `async function issue(userId, now) { await prisma.token.deleteMany({ where: { userId, until: { lt: now } } }); await prisma.token.create({ data: { userId } }); }`, ["prisma"]).length, 0);
  });

  test("Mongoose, with insertMany and with save() in a loop", () => {
    const model = (body: string) => lint(R, `import Rule from "#models/rule"; async function save(planId, rules, session) { ${body} }`, ["mongoose"]);
    const REMOVE_RULES = "await Rule.deleteMany({ planId }).exec();";
    assert.equal(model(`${REMOVE_RULES} await Rule.insertMany(rules.map((r) => ({ planId, name: r.name })));`).length, 1);
    assert.equal(model(`${REMOVE_RULES} for (const r of rules) { await new Rule({ planId, name: r.name }).save(); }`).length, 1);
    assert.equal(model(`await Rule.deleteMany({ planId }, { session }); await Rule.insertMany(rules.map((r) => ({ planId })), { session });`).length, 0);
    assert.equal(model(`await Rule.deleteMany({ planId }).session(session); await Rule.insertMany(rules.map((r) => ({ planId })));`).length, 0);
    assert.equal(model(`await Rule.deleteMany({ planId, kind: { $in: gone } }); await Rule.insertMany(rules.map((r) => ({ planId })));`).length, 0);
  });

  test("the project's own helper, once its class is seen to write to a database", async () => {
    const use = `import { Store } from "./store"; export async function save(planId, rules) { const h = new Store("rules"); await h.deleteMany({ planId }); await h.insertMany(rules.map((r) => ({ planId, name: r.name }))); }`;
    const store = (body: string) => `export class Store { constructor(name) { this.collection = connect(name); } ${body} }`;
    const mongo = store("async deleteMany(q) { return await this.collection.deleteMany(q); } async insertMany(rows) { return await this.collection.insertMany(rows); }");
    const memory = store("async deleteMany(q) { this.rows = this.rows.filter((r) => r.planId !== q.planId); } async insertMany(rows) { this.rows.push(...rows); }");
    assert.equal((await scan({ "use.ts": use, "store.ts": mongo }, R, { mongoose: "8" })).length, 1);
    assert.equal((await scan({ "use.ts": use, "store.ts": memory }, R, { mongoose: "8" })).length, 0);
  });
});

describe("no-missing-await-on-query: behind the project's own class", () => {
  const R = "no-missing-await-on-query";
  const STORE = `export class Store { constructor(name) { this.collection = connect(name); }
    async updateOne(q, u) { try { return await this.collection.updateOne(q, { $set: u }); } catch (e) { return null; } }
    async byToken(t) { return await this.collection.findOne({ t }); }
    touch(q) { this.seen.add(q); }
    find(q) { return this.db.query(q); } }`;
  const found = async (body: string, head = "") => scan({ "store.ts": STORE, "use.ts": `import { Store } from "./store"; ${head} export async function save(id, row) { let h = new Store("users"); ${body} }` }, R);

  test("reports a write nobody waits for, and a query whose variable is never read", async () => {
    const write = await found("h.updateOne({ id }, row); return true;");
    assert.equal(write.length, 1);
    assert.match(write[0]!.message, /`updateOne\(\)` runs a database query, and nothing waits for it/);
    const unread = await found("const old = h.byToken(id); return true;");
    assert.match(unread[0]!.message, /`old`, which holds its promise, is never read/);
  });

  test("follows a variable that is given another object of the same class, and no other", async () => {
    assert.equal((await found(`await h.updateOne({ id }, row); h = new Store("tokens"); h.updateOne({ id }, row);`)).length, 1);
    assert.equal((await found(`await h.updateOne({ id }, row); h = make("tokens"); h.updateOne({ id }, row);`)).length, 0);
  });

  test("is silent when it is waited for, handed on, or meant to run by itself", async () => {
    const silent = [
      "await h.updateOne({ id }, row);",
      "return h.updateOne({ id }, row);",
      "void h.updateOne({ id }, row);",
      "h.updateOne({ id }, row).catch(report);",
      "const a = h.byToken(id); const b = h.byToken(row); await Promise.all([a, b]);",
      "// fire and forget: the counter may lag\n h.updateOne({ id }, row);",
      "// fire and forget\n const gone = h.updateOne({ id }, row);",
      "h.updateOne({ id }, row); // don't block the response",
      "setImmediate(async () => { h.updateOne({ id }, row); });",
      "h.touch(id);",
      "h.find(id);",
    ];
    for (const body of silent) assert.equal((await found(body)).length, 0, body);
  });

  test("is silent in a function described as background work", async () => {
    const use = (comment: string) => `import { Store } from "./store"; ${comment}\nexport async function refresh(id) { const h = new Store("x"); h.updateOne({ id }, {}); }`;
    assert.equal((await scan({ "store.ts": STORE, "use.ts": use("/** Runs in the background. */") }, R)).length, 0);
    assert.equal((await scan({ "store.ts": STORE, "use.ts": use("/** Renews the row. */") }, R)).length, 1);
  });

  test("a named client whose promise ends in a variable nothing reads", () => {
    assert.equal(lint(R, `async function f(id) { const u = prisma.user.update({ where: { id }, data: {} }); return 1; }`, []).length, 1);
    assert.equal(lint(R, `async function f(id) { const u = prisma.user.update({ where: { id }, data: {} }); return u; }`, []).length, 0);
    assert.equal(lint(R, `async function f(dto) { const u = this.userRepository.create(dto); return 1; }`, []).length, 0);
  });
});

describe("the callback handle of a transaction opened on a getter", () => {
  const fanOut = (opener: string) => lint("no-missing-await-on-query", `class S { async f(rows) { await ${opener}(async (h) => { h.update(rows); }); } }`, []);
  test("`this.getManager().transaction(…)` hands over a connection; `this.getQueue().transaction(…)` may not", () => {
    assert.equal(fanOut("this.getManager().transaction").length, 1);
    assert.equal(fanOut("getConnection().transaction").length, 1);
    assert.equal(fanOut("this.getQueue().transaction").length, 0);
    assert.equal(fanOut("this.manager.transaction").length, 1);
  });
});
