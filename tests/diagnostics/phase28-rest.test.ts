/** Causes found by judging a fresh sample of 300 findings. Each silent case was a real finding on correct code. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const scan = async (files: Record<string, string>, rule: string) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p28-"));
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

describe("no-circular-imports: a knot of files is one problem", () => {
  const cycles = async (files: Record<string, string>) => (await scan(files, "no-circular-imports")).map((f) => [f.normalizedFilePath, f.message] as const);
  /** A file that imports these and uses them inside a function. */
  const file = (name: string, ...from: string[]) =>
    `${from.map((f) => `import { ${f} } from "./${f}";`).join(" ")} export const ${name} = () => [${from.map((f) => `${f}()`).join(", ")}];`;

  test("a ring is reported once, and names the other files", async () => {
    const found = await cycles({ "a.ts": file("a", "b"), "b.ts": file("b", "c"), "c.ts": file("c", "a") });
    assert.equal(found.length, 1);
    assert.match(found[0]![1], /cycle of 3 files \(with b\.ts, c\.ts\)\. Remove this one import and the whole cycle is gone/);
  });

  test("the import that frees the most files is the one shown", async () => {
    // Two rings through `hub`; only `hub → x` opens both.
    const found = await cycles({ "hub.ts": file("hub", "x"), "x.ts": file("x", "y", "z"), "y.ts": file("y", "hub"), "z.ts": file("z", "hub") });
    assert.deepEqual(found.map(([f]) => f), ["hub.ts"]);
    assert.match(found[0]![1], /whole cycle is gone/);
  });

  test("it says how many files one import leaves behind", async () => {
    const found = await cycles({ "a.ts": file("a", "b"), "b.ts": file("b", "a", "c"), "c.ts": file("c", "b") });
    assert.equal(found.length, 1);
    assert.match(found[0]![1], /without it, 2 of the 3 are still in a cycle/);
  });

  test("two separate knots are two findings, and an import read at load time always has its own", async () => {
    const ring = (p: string) => ({ [`${p}1.ts`]: file(`${p}1`, `${p}2`), [`${p}2.ts`]: file(`${p}2`, `${p}3`), [`${p}3.ts`]: file(`${p}3`, `${p}1`) });
    assert.equal((await cycles({ ...ring("a"), ...ring("b") })).length, 2);
    const loaded = await cycles({ "a.ts": `import { B } from "./b"; export class A extends B {}`, "b.ts": `import { c } from "./c"; export class B { f() { return c(); } }`, "c.ts": `import { A } from "./a"; export const c = () => A;` });
    assert.ok(loaded.some(([f, m]) => f === "a.ts" && /is read while this module loads/.test(m)), JSON.stringify(loaded));
  });
});

describe("no-query-in-loop: a duplicate that is expected", () => {
  const R = "no-query-in-loop";
  const loop = (body: string) => `const { PrismaClient } = require("@prisma/client"); const db = new PrismaClient(); async function f(rows) { for (const r of rows) { ${body} } }`;
  const INSERT = "await db.cart.upsert({ where: { id: r.id }, create: r, update: r });";
  const CHANGE = "await db.cart.update({ where: { id: r.id }, data: r });";

  test("silent on the insert and on what its catch does for the one row that lost", () => {
    expectSilent(R, loop(`try { ${INSERT} } catch (e) { if (isUniqueConstraintError(e)) { ${CHANGE} } }`));
  });
  test("fires when the catch only logs, and on an update or a read", () => {
    expectFires(R, loop(`try { ${INSERT} } catch (e) { console.error(e); }`));
    expectFires(R, loop(`try { ${CHANGE} } catch (e) { if (isUniqueConstraintError(e)) skip(); }`));
    expectFires(R, loop(`try { await db.cart.findUnique({ where: { id: r.id } }); } catch (e) { if (isUniqueConstraintError(e)) skip(); }`));
  });
});

describe("no-missing-stream-error-handler: a request body that another function reads", () => {
  const R = "no-missing-stream-error-handler";
  const code = (body: string) => `const { createGunzip } = require("zlib"); const fs = require("fs"); async function read(req, res) { ${body} }`;
  test("silent when the unzipped request is handed on", () => {
    expectSilent(R, code("const body = req.pipe(createGunzip()); return getRawBody(body, { limit: 1 });"));
    expectSilent(R, code("let body = req; if (req.headers.zip) body = req.pipe(createGunzip()); return getRawBody(body);"));
  });
  test("fires when nobody reads it that way, or the source is a file", () => {
    expectFires(R, code("req.pipe(createGunzip()).pipe(fs.createWriteStream('x'));"));
    expectFires(R, code("const body = fs.createReadStream('x').pipe(createGunzip()); return getRawBody(body);"));
    expectFires(R, code("const body = req.pipe(createGunzip()); console.log(body);"));
  });
});

describe("no-hardcoded-secret-literal: text that is there to be shown or compared", () => {
  const R = "no-hardcoded-secret-literal";
  const VALUE = "hT7" + "kQ2mZ9xL4vB8nR1";
  const code = `export const form = { password: "${VALUE}" };`;
  test("a demo page and a story are silent, a page beside them is not", () => {
    for (const filePath of ["components/demos/form.tsx", "docs/form-demo.tsx", "ui/button.stories.ts"]) expectSilent(R, code, { filePath });
    for (const filePath of ["components/form.tsx", "scripts/seed-demo-tenant.ts", "demos/server.ts"]) expectFires(R, code, { filePath });
  });
  test("a JWT that a test expects is silent, one it uses is not", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiIsInR5cCI6", "eyJzdWIiOiI5OTgxMjM3NjU0In0", "q7Zk2LmX9vTbR4wNc8YhJd3SfGp6"].join(".");
    expectSilent(R, `test("x", () => { expect(call).toHaveBeenCalledWith({ token: "${jwt}" }); });`, { filePath: "a.test.ts" });
    expectFires(R, `test("x", () => { const token = "${jwt}"; send(token); });`, { filePath: "a.test.ts" });
  });
});

test("no-local-date-as-iso-datestring: a copied date is not called a date with 2–3 arguments", () => {
  const text = (code: string) => findingsFor("no-local-date-as-iso-datestring", code).map((f) => f.message).join("\n");
  const copied = text("const d = new Date(y, m, 15); export const k = new Date(d).toISOString().slice(0, 10);");
  assert.match(copied, /^This date, copied from one at local midnight,/);
  assert.match(text("export const k = new Date(y, m, 15).toISOString().slice(0, 10);"), /^`new Date\(…\)` with 2–3 arguments/);
});

describe("no-tainted-sink-via-helper: a caller that cannot get to the query is not named", () => {
  const R = "no-tainted-sink-via-helper";
  const flow = async (helper: string, ...calls: string[]) =>
    (await scan({ "package.json": `{"dependencies":{"express":"4"}}`, "app.js": `const app = require("express")(); const { Pool } = require("pg"); const pool = new Pool();
function save(type, id, db) { ${helper} }
${calls.map((c, i) => `async function h${i}(req, res) { await ${c}; res.end(); } app.post("/h${i}", h${i});`).join("\n")}` }, R)).map((f) => f.message);
  const SINK = "return pool.query(`SELECT * FROM t WHERE id = '${id}'`);";

  test("a fixed type that leads elsewhere", async () => {
    assert.equal((await flow(`if (type == 6) { ${SINK} }`, "save('9', req.body.id)")).length, 0);
    assert.equal((await flow(`if (type == 1) { return null; } else { ${SINK} }`, "save(1, req.body.id)")).length, 0);
    assert.equal((await flow(`if (type == 6) { ${SINK} }`, "save('6', req.body.id)")).length, 1);
    assert.equal((await flow(`if (type === 6) { ${SINK} }`, "save(req.body.type, req.body.id)")).length, 1);
    assert.equal((await flow(`if (type == 6 || type == 9) { ${SINK} }`, "save('9', req.body.id)")).length, 1);
    // The type is changed on the way: nothing is known about it.
    assert.equal((await flow(`type = next(type); if (type == 6) { ${SINK} }`, "save('9', req.body.id)")).length, 1);
  });
  test("another caller that does get there is named instead", async () => {
    const found = await flow(`if (type == 6) { ${SINK} }`, "save('9', req.body.id)", "save('6', req.body.id)");
    assert.equal(found.length, 1);
    assert.match(found[0]!, /h1/);
  });
});

describe("no-sql-template-interpolation: an id that MongoDB found", () => {
  const R = "no-sql-template-interpolation";
  const code = (find: string, after = "if (!project) return res.status(404).end();") =>
    `class C { async show(req, res) { const { project_id } = req.body; const projects = new MongoHelper("projects"); const project = ${find}; ${after} await pool.query(\`SELECT * FROM t WHERE p = '\${project_id}'\`); res.end(); } }`;
  test("silent when nothing found ends the request", () => {
    expectSilent(R, code("await projects.findOne({ project_id })"));
    expectSilent(R, code('await db.collection("projects").findOne({ project_id, user: req.user.id })', "if (!project || !(await owns(project))) return res.status(404).end();"));
  });
  test("fires when nothing depends on it, or the lookup proves little", () => {
    expectFires(R, code("await projects.findOne({ project_id })", ""));
    expectFires(R, code("projects.findOne({ project_id })"));
    expectFires(R, code("await projects.findOne({ name: project_id })"));
    expectFires(R, code("await projects.findOne({ other_id: req.body.other })"));
    // MySQL reads "1 OR 1=1" as 1 and finds row 1.
    expectFires(R, code("await Project.findOne({ where: { project_id } })"));
    expectFires(R, code("await Project.findOne({ project_id })"));
  });
});

describe("no-unbounded-promise-all: what the list was asked for", () => {
  const R = "no-unbounded-promise-all";
  const send = (list: string, extra = "") =>
    `${extra} async function run(user_id) { const list = await ${list}; return Promise.all(list.map(async (p) => axios.get("https://x.io/" + p.id))); }`;
  const HELPER = "class MongoHelper { async findAll(q) { return await db.collection('x').find(q).toArray(); } } const projects = new MongoHelper();";
  const count = async (code: string) => (await scan({ "a.js": `const axios = require("axios"); ${code}` }, R)).length;
  test("the filter handed to the project's own class counts", async () => {
    assert.equal(await count(send("projects.findAll({ user_id, type: 7 })", HELPER)), 0);
    assert.equal(await count(send("projects.findAll({})", HELPER)), 1);
    assert.equal(await count(send("projects.findAll({ status: 'active' })", HELPER)), 1);
  });
  test("all that one of them has is not all of them", async () => {
    assert.equal(await count(send("repo.findAllByUserId(user_id)")), 0);
    assert.equal(await count(send("repo.findAllForBooking(user_id)")), 0);
    assert.equal(await count(send("repo.findAll()")), 1);
    assert.equal(await count(send("repo.getAllUsers()")), 1);
  });
  test("an error log in a catch is not the work", async () => {
    const sign = (body: string) => `async function sign(k) { ${body} } async function h(req, res) { res.json(await Promise.all(req.body.keys.map((k) => sign(k)))); } require("express")().post("/", h);`;
    assert.equal(await count(sign("try { return await s3.generatePresignedGetUrl(k); } catch (e) { await logServiceError(e); return null; }")), 0);
    assert.equal(await count(sign("try { return await axios.get(k); } catch (e) { await logServiceError(e); return null; }")), 1);
    assert.equal(await count(sign("try { return JSON.parse(k); } catch (e) { return await axios.get(k); }")), 1);
  });
});

test("require-fetch-timeout: node-fetch does not get the five minutes of Node's own fetch", () => {
  const text = (code: string) => findingsFor("require-fetch-timeout", code).map((f) => f.message).join("\n");
  for (const from of ['import fetch from "node-fetch";', 'const fetch = require("node-fetch");']) assert.match(text(`${from} export const f = async () => fetch("https://x.io");`), /node-fetch sets no limit/);
  assert.match(text('export const f = async () => fetch("https://x.io");'), /five minutes/);
});

test("no-throw-literal: a test throws what it likes", () => {
  expectSilent("no-throw-literal", `import { test } from "node:test"; test("x", () => { throw "odd"; });`, { filePath: "a.test.ts" });
  expectFires("no-throw-literal", `export const f = () => { throw "odd"; };`, { filePath: "a.ts" });
});

test("no-timing-unsafe-secret-compare: the webhook handshake gives nothing away", () => {
  const R = "no-timing-unsafe-secret-compare";
  const code = (read: string) => `export function hook(request, response) { const token = ${read}; if (token === process.env.WEBHOOK_VERIFY_TOKEN) return response.send(request.input("hub.challenge")); }`;
  expectSilent(R, code('request.input("hub.verify_token")'));
  expectFires(R, code('request.input("api_token")'));
});
