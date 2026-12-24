/** Calls followed between files, in both module systems, and request text followed through them. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { attachParents, walk } from "../../src/core/walk.ts";
import { buildImpactGraph, computeImpact } from "../../src/core/impact.ts";
import { parseSource } from "../../src/core/parse.ts";
import { scanProject } from "../../src/core/scan.ts";
import type { AstNode } from "../../src/core/types.ts";

const inProject = async <T>(files: Record<string, string>, run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p17-"));
  try {
    for (const [name, code] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const found = (rule: string, files: Record<string, string>): Promise<string[]> =>
  inProject(files, async (dir) => (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === rule).map((f) => `${f.normalizedFilePath}: ${f.message}`));

const SQL = "no-tainted-sink-via-helper";
const RUN = `return db.execQuery("SELECT * FROM t WHERE id = '" + id + "'");`;
const app = (load: string, call: string): string => `const express = require("express"); const app = express(); ${load}\napp.post("/x", async (req, res) => { res.json(await ${call}); });`;
const esm = (load: string, call: string): string => `import express from "express"; ${load}\nconst app = express(); app.post("/x", async (req, res) => { res.json(await ${call}); });`;

describe("a call is followed to its function", () => {
  const cases: Record<string, Record<string, string>> = {
    "exports.x =": { "app.js": app(`const s = require("./s");`, "s.find(req.body.id)"), "s.js": `exports.find = async function (id) { ${RUN} };` },
    "module.exports = { x }": { "app.js": app(`const { find } = require("./s");`, "find(req.body.id)"), "s.js": `async function find(id) { ${RUN} } module.exports = { find };` },
    "a renamed property": { "app.js": app(`const { find: f } = require("./s");`, "f(req.body.id)"), "s.js": `const go = async (id) => { ${RUN} }; module.exports = { find: go };` },
    "module.exports = function": { "app.js": app(`const find = require("./s");`, "find(req.body.id)"), "s.js": `module.exports = async (id) => { ${RUN} };` },
    "require inside the handler": { "app.js": app("", `require("./s").find(req.body.id)`), "s.js": `module.exports.find = async (id) => { ${RUN} };` },
    "members added to an object": { "app.js": app(`const S = require("./s");`, "S.find(req.body.id)"), "s.js": `const S = {}; S.find = async (id) => { ${RUN} }; module.exports = S;` },
    "a static method": { "app.js": app(`const S = require("./s");`, "S.find(req.body.id)"), "s.js": `class S { static async find(id) { ${RUN} } } module.exports = S;` },
    "an ES class instance": { "app.js": esm(`import { S } from "./s.js"; const s = new S();`, "s.find(req.body.id)"), "s.js": `export class S { async find(id) { ${RUN} } }` },
    "an exported singleton": { "app.js": esm(`import s from "./s.js";`, "s.find(req.body.id)"), "s.js": `class S { async find(id) { ${RUN} } } export default new S();` },
    "an inherited method": { "app.js": esm(`import { S } from "./s.js";`, "new S().find(req.body.id)"), "s.js": `import { Base } from "./base.js"; export class S extends Base {}`, "base.js": `export class Base { async find(id) { ${RUN} } }` },
    "a barrel file": { "app.js": esm(`import { find } from "./index.js";`, "find(req.body.id)"), "index.js": `export * from "./s.js";`, "s.js": `export const find = async (id) => { ${RUN} };` },
    "two hops, through this": { "app.js": app(`const S = require("./s");`, "new S().get(req.body.id)"), "s.js": `module.exports = class { get(key) { return this.find(key); } async find(id) { ${RUN} } };` },
    "a field of the body": { "app.js": app(`const s = require("./s");`, "s.save(req.body)"), "s.js": `exports.save = async (data) => { const id = data.order.id; ${RUN} };` },
    "an object passed field by field": { "app.js": app(`const s = require("./s");`, "s.save({ id: req.body.id, n: 1 })"), "s.js": `exports.save = async ({ id, n }) => { ${RUN} };` },
  };
  for (const [name, files] of Object.entries(cases)) {
    test(name, async () => {
      const messages = await found(SQL, files);
      assert.equal(messages.length, 1, messages.join("\n"));
      assert.match(messages[0]!, /`id` is request text passed in by a caller.*SQL injection \(app\.js:/);
    });
  }
});

describe("a value that is not request text stops at the call", () => {
  const S = `exports.find = async function (id) { ${RUN} };`;
  const cases: Record<string, Record<string, string>> = {
    "converted by the caller": { "app.js": app(`const s = require("./s");`, "s.find(Number(req.body.id))"), "s.js": S },
    "looked up by the caller": { "app.js": app(`const s = require("./s");`, "s.find((await load(req.body.id)).id)"), "s.js": S },
    "checked in the helper": { "app.js": app(`const s = require("./s");`, "s.find(req.body.id)"), "s.js": `exports.find = async function (id) { if (!/^\\d+$/.test(id)) return null; ${RUN} };` },
    "replaced in the helper": { "app.js": app(`const s = require("./s");`, "s.find(req.body.id)"), "s.js": `exports.find = async function (id) { id = parseInt(id, 10); ${RUN} };` },
    "another field of the object": { "app.js": app(`const s = require("./s");`, "s.save({ id: 1, n: req.body.n })"), "s.js": `exports.save = async ({ id, n }) => { ${RUN} };` },
    "another argument": { "app.js": app(`const s = require("./s");`, "s.find(1, req.body.note)"), "s.js": `exports.find = async (id, note) => { ${RUN} };` },
    "a static method is not an instance method": { "app.js": app(`const S = require("./s");`, "new S().find(req.body.id)"), "s.js": `class S { static async find(id) { ${RUN} } } module.exports = S;` },
    "a variable given two modules": { "app.js": app(`let s = require("./s"); if (process.env.MOCK) s = require("./mock");`, "s.find(req.body.id)"), "s.js": S, "mock.js": "exports.find = async () => null;" },
    "a hash update, which only shares a name": { "app.js": app(`const s = require("./s");`, "s.sign(req.body.id)"), "s.js": `exports.sign = (p) => crypto.createHash("sha256").update(p + "|" + salt).digest("hex");` },
  };
  for (const [name, files] of Object.entries(cases)) test(name, async () => assert.deepEqual(await found(SQL, files), []));

  test("SQL the file rule already reports is not reported again", async () => {
    assert.deepEqual(await found(SQL, { "app.js": app("", `db.execQuery("SELECT * FROM t WHERE id = '" + req.body.id + "'")`) }), []);
  });
});

describe("no-sync-io-reachable-from-handler", () => {
  const R = "no-sync-io-reachable-from-handler";
  const uses = (s: string): Record<string, string> => ({ "app.js": app(`const s = require("./s");`, "s.key()"), "s.js": `const fs = require("fs"); let key; ${s}` });
  test("fires through require", async () => assert.equal((await found(R, uses(`exports.key = () => fs.readFileSync("k");`))).length, 1));
  test("silent on work done once and kept", async () => {
    assert.deepEqual(await found(R, uses(`exports.key = () => { if (!key) key = fs.readFileSync("k"); return key; };`)), []);
    assert.deepEqual(await found(R, uses(`exports.key = () => (key ??= fs.readFileSync("k"));`)), []);
  });
  test("fires when the kept value is local, or not checked first", async () => {
    assert.equal((await found(R, uses(`exports.key = () => { let k; if (!k) k = fs.readFileSync("k"); return k; };`))).length, 1);
    assert.equal((await found(R, uses(`exports.key = () => { key = fs.readFileSync("k"); return key; };`))).length, 1);
  });
});

test("impact follows require, at any depth", async () => {
  const files = { "a.js": `exports.f = () => require("./b").g();`, "b.js": `const c = require("./c"); exports.g = () => c.h();`, "c.js": "exports.h = () => 1;" };
  const affected = await inProject(files, async (dir) => JSON.stringify(computeImpact(await buildImpactGraph(dir), [join(dir, "c.js")])));
  assert.match(affected, /a\.js/);
});

test("walking a subtree leaves it attached to its parent", () => {
  const { program } = parseSource("a.js", "function f() { return 1; }");
  attachParents(program);
  const fn = (program.body as AstNode[])[0]!;
  walk(fn.body as AstNode, {});
  assert.equal((fn.body as AstNode).parent, fn);
});
