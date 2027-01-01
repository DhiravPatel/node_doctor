/** Causes found by judging every synchronous-I/O finding and a fresh sample of query loops on real projects. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, findingsFor } from "../helpers.ts";

const LOOP = "no-query-in-loop";
const SYNC = "no-sync-io-in-request-path";
const REACH = "no-sync-io-reachable-from-handler";

const scan = async (files: Record<string, string>, rule: string) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p29-"));
  try {
    for (const [name, code] of Object.entries({ "package.json": '{"name":"x","dependencies":{"express":"4"}}', ...files })) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === rule);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("synchronous calls: a list written out in the code", () => {
  const severities = (body: string) => findingsFor(SYNC, `import fs from "node:fs"; app.get("/x", (req, res) => { ${body} res.end(); });`).map((f) => f.severity);
  const ASK = "if (fs.existsSync(p)) found = p;";
  it("is a handful of questions, not one per element", () => {
    assert.deepEqual(severities(`for (const p of ["/opt/bin", "/usr/bin"]) { ${ASK} }`), []);
    assert.deepEqual(severities(`const dirs = ["/opt/bin", "/usr/bin"]; for (const p of dirs) { ${ASK} }`), []);
    assert.deepEqual(severities('const at = ["a", "b"].find((p) => fs.existsSync(p));'), []);
  });
  it("adds nothing beside a heavier call, and a child process in it is still one", () => {
    const found = findingsFor(SYNC, `import { execSync } from "node:child_process"; app.get("/x", (req, res) => { for (const c of ["which a", "which b"]) execSync(c); for (const p of ["/a", "/b"]) { ${ASK} } res.end(); });`);
    assert.deepEqual(found.map((f) => /`(\w+)`/.exec(f.message)![1]), ["execSync"]);
  });
  it("not when the list grows, or another loop is around it", () => {
    assert.deepEqual(severities(`const dirs = ["/a"]; dirs.push(...req.query.dirs); for (const p of dirs) { ${ASK} }`), ["error"]);
    assert.deepEqual(severities(`for (const p of ["/a", ...req.query.dirs]) { ${ASK} }`), ["error"]);
    assert.deepEqual(severities('for (const f of files) for (const ext of ["png", "jpg"]) { if (fs.existsSync(f + ext)) found = f; }'), ["error"]);
  });
});

describe("synchronous calls: read once and kept", () => {
  const reached = (code: string, call = "load(req.query.a)", names = "load") => ({
    "src/app.js": `import express from "express"; import { ${names} } from "./load.ts"; const app = express(); app.get("/x", async (req, res) => { res.json(await ${call}); });`,
    "src/load.ts": `import fs from "node:fs"; import { execSync } from "node:child_process"; ${code}`,
  });
  const count = async (...args: Parameters<typeof reached>) => (await scan(reached(...args), REACH)).length;

  it("in a map or a field that is asked first", async () => {
    assert.equal(await count("const kept = new Map(); export const load = (k) => { const hit = kept.get(k); if (hit) return hit; const text = fs.readFileSync(k); kept.set(k, text); return text; };"), 0);
    assert.equal(await count("const kept = {}; export const load = (k) => { let t = kept[k]; if (!t) { t = fs.readFileSync(k); kept[k] = t; } return t; };"), 0);
  });
  it("not when nothing is put there, or the check is a lock or a switch", async () => {
    assert.equal(await count("const kept = new Map(); export const load = (k) => { const hit = kept.get(k); if (hit) return hit; return fs.readFileSync(k); };"), 1);
    assert.equal(await count('let busy = ""; export const load = (k) => { if (busy) return null; busy = k; const t = fs.readFileSync(k); busy = ""; return t; };'), 1);
    assert.equal(await count("let closed = false; export const load = (k) => { if (closed) return null; closed = true; return fs.readFileSync(k); };"), 1);
    assert.equal(await count("export const load = (k) => { const seen = new Map(); const hit = seen.get(k); if (hit) return hit; const t = fs.readFileSync(k); seen.set(k, t); return t; };"), 1);
  });
  it("in a private check of an initialiser that returns early afterwards", async () => {
    const service = (access: string, extra = "") =>
      `class Git { git = null; ${access} check() { execSync("git --version"); } async init() { if (this.git !== null) return; this.check(); await this.open(); } async open() { this.git = connect(); } ${extra} } export const git = new Git();`;
    assert.equal(await count(service("private"), "git.init()", "git"), 0);
    assert.equal(await count(service(""), "git.init()", "git"), 1, "anybody can call a public one");
    assert.equal(await count(service("private", "status() { this.check(); }"), "git.init()", "git"), 1);
  });
});

describe("no-query-in-loop: after a failure", () => {
  const loop = (body: string) => `import { User } from "#models/user"; const f = async (rows) => { const done = []; for (const r of rows) { ${body} } };`;
  const GIVE_UP = "await User.updateOne({ _id: r.id }, { failed: true });";
  it("sends the same statement again, which is reported once", () => {
    assert.equal(findingsFor(LOOP, loop(`try { ${GIVE_UP} } catch (e) { log(e); ${GIVE_UP} }`)).length, 1);
    assert.equal(findingsFor(LOOP, loop(`try { ${GIVE_UP} } catch (e) { ${GIVE_UP.replace("failed", "retry")} }`)).length, 2);
    expectFires(LOOP, loop(`try { await send(r); } catch (e) { ${GIVE_UP} }`));
  });
  const undo = (before: string, after: string) => loop(`${before} if (r.bad) { for (const c of done) { await db.coupon.update({ where: { id: c }, data: { used: 0 } }); } ${after} } done.push(r.id);`);
  it("takes back what earlier passes wrote, and gives up", () => {
    const update = "await db.coupon.update({ where: { id: r.id }, data: { used: 1 } });";
    assert.equal(findingsFor(LOOP, undo(update, "return null;")).length, 1);
    assert.equal(findingsFor(LOOP, undo(update, "")).length, 2, "goes on, so it runs for more than one pass");
    assert.equal(findingsFor(LOOP, undo("await fetchPage(r);", "return null;")).length, 1, "saves what was only read");
  });
});

describe("no-query-in-loop: a wrapper that does more than the query", () => {
  const files = (method: string, call = "await plans.change({ id: r.id }, { done: true });") => ({
    "src/store.ts": `import { track } from "./track.ts"; export class Store { constructor(name) { this.collection = db.collection(name); } ${method} }`,
    "src/track.ts": "export const track = async (x) => { await fetch('https://t.example/' + x, { method: 'POST' }); };",
    "src/job.ts": `import { Store } from "./store.ts"; const plans = new Store("plans"); export const run = async (rows) => { for (const r of rows) { ${call} } };`,
  });
  const WRITE = "await this.collection.updateOne(filter, update);";
  const MORE = "const old = await this.collection.findOne(filter); const now = await this.collection.findOne({ a: 1 });";
  const count = async (...args: Parameters<typeof files>) => (await scan(files(...args), LOOP)).length;

  it("writes its caller's row on every path", async () => {
    assert.equal(await count(`async change(filter, update) { try { if (update.credits) { ${MORE} const r = ${WRITE} return r; } else { ${WRITE} } } catch (e) { return false; } }`), 1);
    assert.equal(await count(`async change(id, update) { ${MORE.replaceAll("filter", "{ id }")} ${WRITE.replace("filter", "{ _id: id }")} }`), 1);
  });
  it("not when a path writes nothing, the row is its own choice, or it only reads", async () => {
    assert.equal(await count(`async change(filter, update) { ${MORE} if (update.credits) { ${WRITE} } }`), 0);
    assert.equal(await count(`async change(filter, update) { ${MORE} if (!old) return false; ${WRITE} }`), 0);
    assert.equal(await count(`async change(filter, update) { ${MORE} ${WRITE.replace("filter", "{ _id: old._id }")} }`), 0);
    assert.equal(await count(`async change(filter, update) { ${MORE} return this.collection.countDocuments(filter); }`), 0);
  });
});

it("no-query-in-loop: the client of an outside service can come from a helper", async () => {
  const files = (source: string) => ({
    "src/sms.ts": `import Sms from "${source}"; function client() { if (!process.env.SID) throw new Error("no"); return Sms(process.env.SID); } export const send = async (to) => { const c = client(); return await c.messages.create({ to }); };`,
    "src/job.ts": 'import { send } from "./sms.ts"; export const run = async (rows) => { for (const r of rows) { const s = await send(r.to); await prisma.reminder.update({ where: { id: r.id }, data: { sid: s.sid } }); } };',
  });
  assert.equal((await scan(files("twilio"), LOOP)).length, 0);
  assert.equal((await scan(files("./local.ts"), LOOP)).length, 1);
});
