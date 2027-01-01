import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { scanProject } from "../../src/core/scan.ts";
import { parsePrismaSchema } from "../../src/core/prisma-schema.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const roots: string[] = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

/** The lines a rule reports in a small project, as `file:line`. */
const scan = async (files: Record<string, string>, rule: string, sub = ""): Promise<string[]> => {
  const root = mkdtempSync(join(tmpdir(), "nd-p30-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const { findings } = await scanProject({ rootDirectory: join(root, sub) });
  return findings.filter((f) => f.diagnostic === rule).map((f) => `${f.filePath.split("/").pop()}:${f.line}`).sort();
};

const IN_PATH = "no-sync-io-in-request-path";
const REACHED = "no-sync-io-reachable-from-handler";
const handler = (body: string, head = ""): string => `import fs from "fs";\nimport path from "path";\n${head}\napp.post("/x", (req, res) => { ${body} res.end(); });`;

describe("sync I/O that is over before an awaited form would start", () => {
  test("silent: one line appended to a log; fires: one for each row", () => {
    expectSilent(IN_PATH, handler(`fs.appendFileSync("a.log", req.body.line);`));
    expectFires(IN_PATH, handler(`for (const r of req.body.rows) fs.appendFileSync("a.log", r);`));
  });
  test("silent: a text the code holds; fires: one that the request brings", () => {
    expectSilent(IN_PATH, handler(`fs.writeFileSync(req.body.to, "ready");`));
    expectSilent(IN_PATH, handler(`fs.writeFileSync(req.body.to, README_TEXT);`, `import { README_TEXT } from "./texts";`));
    expectFires(IN_PATH, handler(`fs.writeFileSync(req.body.to, req.body.text);`));
  });
  test("silent: a file of the module's own, written when it is missing; fires: when another is missing", () => {
    const head = `const LOG = path.join("a", "b.json");\nconst OTHER = path.join("a", "c.json");`;
    expectSilent(IN_PATH, handler(`if (!fs.existsSync(LOG)) { fs.writeFileSync(LOG, JSON.stringify(req.body)); }`, head));
    expectFires(IN_PATH, handler(`if (!fs.existsSync(OTHER)) { fs.writeFileSync(LOG, JSON.stringify(req.body)); }`, head));
    expectFires(IN_PATH, handler(`if (fs.existsSync(LOG)) { fs.writeFileSync(LOG, JSON.stringify(req.body)); }`, head));
  });
  test("a read that is the same each time is to be done once; one that is not, to be awaited", () => {
    const advice = (code: string): string => String(findingsFor(IN_PATH, code)[0]?.recommendation);
    assert.match(advice(handler(`res.send(fs.readFileSync(path.join(process.cwd(), "page.html"), "utf8"));`)), /Call `readFileSync` once/);
    assert.match(advice(handler(`res.send(fs.readFileSync(path.join("up", req.params.id), "utf8"));`)), /async form/);
  });
});

describe("sync I/O in a desktop app", () => {
  const files = (pkg: object): Record<string, string> => ({
    "package.json": JSON.stringify(pkg),
    "server/api.js": `const fs = require("fs");\nconst app = require("express")();\nconst { load } = require("./load");\napp.get("/a", (req, res) => {\n  res.json(fs.readFileSync(req.query.file, "utf8"));\n  load(req.query.file);\n});\napp.get("/b", (req, res) => {\n  for (const f of req.query.files) res.write(fs.readFileSync(f));\n});\n`,
    "server/load.js": `const fs = require("fs");\nexports.load = (file) => fs.readFileSync(file, "utf8");\n`,
  });
  const desktop = { name: "pos", main: "main.js", dependencies: { express: "4" }, devDependencies: { electron: "30" } };
  const server = { name: "api", main: "main.js", dependencies: { express: "4" } };

  test("one read is silent and a loop of them fires", async () => {
    assert.deepEqual(await scan(files(desktop), IN_PATH), ["api.js:9"]);
    assert.deepEqual(await scan(files(desktop), REACHED), []);
  });
  test("fires: the same code in a server", async () => {
    assert.deepEqual(await scan(files(server), IN_PATH), ["api.js:5", "api.js:9"]);
    assert.deepEqual(await scan(files(server), REACHED), ["load.js:2"]);
  });
  test("a server packed into the app above it is part of it; one that is not packed is a server", async () => {
    const nested = (packed: string[]): Record<string, string> => ({
      "package.json": JSON.stringify({ ...desktop, build: { files: packed } }),
      ...Object.fromEntries(Object.entries(files(server)).map(([name, text]) => [`backend/${name}`, text])),
    });
    assert.deepEqual(await scan(nested(["main.js", "backend/server/**/*"]), IN_PATH, "backend"), ["api.js:9"]);
    assert.deepEqual(await scan(nested(["main.js"]), IN_PATH, "backend"), ["api.js:5", "api.js:9"]);
  });
  test("a connection that is closed again is silent there, one that is kept open fires", async () => {
    const withConnection = (pkg: object, after: string): Record<string, string> => ({
      "package.json": JSON.stringify(pkg),
      "api.js": `const mysql = require("mysql2/promise");\nconst app = require("express")();\napp.get("/a", async (req, res) => {\n  const conn = await mysql.createConnection({ host: "localhost" });\n  await conn.query("SELECT 1");\n  ${after}\n  res.end();\n});\n`,
    });
    const rule = "no-db-connection-per-request";
    assert.deepEqual(await scan(withConnection(desktop, "await conn.end();"), rule), []);
    assert.deepEqual(await scan(withConnection(desktop, ""), rule), ["api.js:4"]);
    assert.deepEqual(await scan(withConnection(server, "await conn.end();"), rule), ["api.js:4"]);
  });
});

describe("require-pagination-limit", () => {
  const RULE = "require-pagination-limit";
  const SCHEMA = `model Ticket {
  id Int @id
  userId Int
  parentId Int?
  badge String @unique
  team String
  parent Ticket? @relation(fields: [parentId], references: [id])
  @@unique([team(sort: Desc, length: 10), badge2])
  @@unique([userId, parentId])
}`;
  const query = (where: string, before = ""): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "a", dependencies: { "@prisma/client": "5" } }),
    "prisma/schema.prisma": SCHEMA,
    "src/deep/q.ts": `import { prisma } from "./db";\nexport const q = async (ids: number[], a: string, day: string) => {\n${before}\nreturn prisma.ticket.findMany({ where: ${where} });\n};\n`,
  });

  test("the schema's unique keys are read", () => {
    assert.deepEqual(parsePrismaSchema([SCHEMA]).models[0]!.uniqueKeys, [["id"], ["badge"], ["team", "badge2"], ["userId", "parentId"]]);
  });
  test("silent: every column of a unique key has a value, or a list of them", async () => {
    assert.deepEqual(await scan(query(`{ badge: a }`), RULE), []);
    assert.deepEqual(await scan(query(`{ userId: { in: ids }, parent: { id: { in: ids } } }`), RULE), []);
    assert.deepEqual(await scan(query(`{ team: a, OR: [{ badge2: a }, { badge: { in: [a] } }] }`), RULE), []);
  });
  test("fires: one column is missing, is null, or is there in one branch only", async () => {
    assert.deepEqual(await scan(query(`{ team: a }`), RULE), ["q.ts:4"]);
    assert.deepEqual(await scan(query(`{ parentId: null, userId: { in: ids } }`), RULE), ["q.ts:4"]);
    assert.deepEqual(await scan(query(`{ team: a, OR: [{ badge2: a }, { day }] }`), RULE), ["q.ts:4"]);
  });
  test("silent: the code goes on with one row; fires: it only looks whether there are any", () => {
    const code = (check: string): string => `async function f(domain) { const rows = await prisma.org.findMany({ where: { domain } }); ${check} return rows[0]; }`;
    expectSilent(RULE, code(`if (rows.length > 1) { return null; }`));
    expectFires(RULE, code(`if (rows.length > 1) { console.log("many"); }`));
    expectFires(RULE, code(`if (rows.length === 0) { return null; }`));
  });
  test("silent: the holidays of one country; fires: the holidays people asked for", () => {
    expectSilent(RULE, `const f = (countryCode) => prisma.holidayCache.findMany({ where: { countryCode } });`);
    expectFires(RULE, `const f = (status) => prisma.holiday.findMany({ where: { status } });`);
  });
});

describe("no-unbounded-promise-all", () => {
  const RULE = "no-unbounded-promise-all";
  const project = (code: string): Record<string, string> => ({ "package.json": JSON.stringify({ name: "a", dependencies: { express: "4" } }), "a.ts": code });

  test("silent: batches, by a helper or by hand; fires: one for each, and small pieces", async () => {
    const route = (body: string): Record<string, string> => project(`const SIZE = 500;\napp.post("/x", async (req, res) => {\n${body}\n});`);
    assert.deepEqual(await scan(route(`await Promise.all(chunkArray(req.body.ids, SIZE).map((ids) => fetch(ids)));`), RULE), []);
    assert.equal((await scan(route(`await Promise.all(chunkArray(req.body.ids, 5).map((ids) => fetch(ids)));`), RULE)).length, 1);
    const pushed = (reset: string): string => `const groups = [];\nlet group = [];\nfor (const id of req.body.ids) { if (group.length >= SIZE) { groups.push(group); ${reset} } group.push(id); }\nawait Promise.all(groups.map((g) => fetch(g)));`;
    assert.deepEqual(await scan(route(pushed("group = [];")), RULE), []);
    assert.equal((await scan(route(`const jobs = [];\nfor (const id of req.body.ids) jobs.push(id);\nawait Promise.all(jobs.map((g) => fetch(g)));`), RULE)).length, 1);
  });
  test("silent: a helper is handed the transaction; fires: it opens its own connection", () => {
    const code = (arg: string): string => `app.post("/x", async (req) => { await db.transaction(async (tx) => { await Promise.all(req.body.users.map(async (u) => { const saved = await users.createWithProject(u${arg}); const row = Row.create(saved); return await tx.save(row); })); }); });`;
    expectSilent(RULE, code(", tx"));
    expectFires(RULE, code(""));
  });
  test("silent: one connection or channel; fires: the pool", () => {
    const code = (open: string): string => `app.post("/x", async (req) => { const conn = ${open}; await Promise.all(req.body.ids.map((id) => conn.query("SELECT ?", [id]))); });`;
    expectSilent(RULE, code("await pool.getConnection()"));
    expectFires(RULE, code("mysql.createPool(config)"));
    expectFires(RULE, `import { createConnection } from "typeorm";\n${code("await createConnection()")}`);
    expectSilent(RULE, `app.post("/x", async (req) => { await Promise.all(req.body.ids.map((id) => channel.sendToQueue("q", Buffer.from(id)))); });`);
    expectFires(RULE, `app.post("/x", async (req) => { await Promise.all(req.body.ids.map((id) => sns.publish({ id }))); });`);
  });
  test("what a helper is given decides whether it fetches", async () => {
    const code = (known: string): Record<string, string> =>
      project(`async function total(id: string, known?: { rows?: Map<string, number> }) {\n  let rows: Map<string, number>;\n  if (known?.rows) { rows = known.rows; } else { rows = await (await fetch("/rows/" + id)).json(); }\n  return rows.get(id);\n}\napp.post("/x", async (req, res) => {\n  const found = new Map();\n  res.json(await Promise.all(req.body.ids.map((id) => total(id${known}))));\n});`);
    assert.deepEqual(await scan(code(`, { rows: found.get(id) || new Map() }`), RULE), []);
    assert.deepEqual(await scan(code(`, { rows: found.get(id) }`), RULE), ["a.ts:8"]);
    assert.deepEqual(await scan(code(""), RULE), ["a.ts:8"]);
  });
});

describe("smaller causes", () => {
  test("no-query-in-loop: silent for the element's own statement, fires for a value in ours", () => {
    const code = (query: string): string => `async function f(segments) { for (const s of segments) { const text = ${query}; await clickhouseClient.query({ query: text, format: "JSONEachRow" }); } }`;
    expectSilent("no-query-in-loop", code("s.count ? `${s.query.trim()} LIMIT ${s.count}` : s.query"));
    expectFires("no-query-in-loop", code("`SELECT * FROM bills WHERE id = ${s.id}`"));
  });
  test("no-async-array-callback: silent when only a sync call is awaited", () => {
    expectSilent("no-async-array-callback", `files.forEach(async (f) => { await fs.unlinkSync(f); });`);
    expectFires("no-async-array-callback", `files.forEach(async (f) => { await fs.unlinkSync(f); await note(f); });`);
  });
  test("no-missing-await-on-query: silent for an own method that returns nothing, fires for one that returns the promise", async () => {
    const code = (body: string): Record<string, string> => ({
      "package.json": JSON.stringify({ name: "a" }),
      "a.ts": `class UsersRepository {\n  insert(u: object) { ${body} }\n}\nconst userRepo = new UsersRepository();\nexport function f(u: object) {\n  userRepo.insert(u);\n}\n`,
    });
    assert.deepEqual(await scan(code("this.db.prepare(SQL).run(u);"), "no-missing-await-on-query"), []);
    assert.deepEqual(await scan(code("return this.db.insert(u);"), "no-missing-await-on-query"), ["a.ts:6"]);
  });
});
