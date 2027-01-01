/** Findings in functions that nothing calls: kept, labelled, and never an error. */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";

const made: string[] = [];
after(() => Promise.all(made.map((d) => rm(d, { recursive: true, force: true }))));

const SQL = "no-sql-template-interpolation";
const scan = async (files: Record<string, string>, options: { only?: string[]; shared?: boolean } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-uncalled-"));
  made.push(dir);
  for (const [name, text] of Object.entries({ "package.json": '{ "name": "a", "dependencies": { "express": "4", "pg": "8" } }', ...files })) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  const report = await scanProject({
    rootDirectory: dir,
    ...(options.only ? { only: options.only.map((f) => join(dir, f)) } : {}),
    ...(options.shared ? { workspacePackages: new Map([["a", dir], ["b", join(dir, "b")]]) } : {}),
  });
  return report.findings.filter((f) => f.diagnostic === SQL).map((f) => [f.severity, f.uncalled ?? null]);
};

const QUERY = "await pool.query(`SELECT * FROM users WHERE id = '${req.query.id}'`); res.end();";
const service = (head = "exports.listUsers = async (req, res) =>") => `const { Pool } = require("pg"); const pool = new Pool();\n${head} { ${QUERY} };\n`;
const LIVE = [["error", null]];
const IDLE = [["warn", "listUsers"]];

describe("a function that nothing calls", () => {
  it("is found when its route is commented out, and not when it is used", async () => {
    const routes = (line: string) => `const s = require("./service"); ${line}\nmodule.exports = s;`;
    assert.deepEqual(await scan({ "service.js": service(), "routes.js": routes('app.get("/u", s.listUsers);') }), LIVE);
    assert.deepEqual(await scan({ "service.js": service(), "routes.js": routes('// app.get("/u", s.listUsers);') }), IDLE);
    assert.deepEqual(await scan({ "service.js": service(), "routes.js": routes('if (false) { app.get("/u", s.listUsers); }') }), IDLE);
    assert.deepEqual(await scan({ "service.js": service(), "routes.js": routes('if (false) { a(); } else { app.get("/u", s.listUsers); }') }), LIVE);
  });

  it("is known by every way to define it", async () => {
    const heads = ["async function listUsers(req, res)", "const listUsers = async (req, res) =>", "export class Users { async listUsers(req, res)", "module.exports = { listUsers: async (req, res) =>"];
    for (const head of heads) {
      const code = service(head).replace(/\};\n$/, /class|= \{ /.test(head) ? "} };\n" : "}\n");
      assert.deepEqual(await scan({ "service.js": code }), IDLE, head);
      assert.deepEqual(await scan({ "service.js": code, "b.js": "run(x.listUsers);" }), LIVE, head);
    }
    // Handing the name on is not calling it, and neither is calling itself.
    assert.deepEqual(await scan({ "service.js": `${service("async function listUsers(req, res)")} module.exports = { listUsers };` }), IDLE);
    assert.deepEqual(await scan({ "service.js": service().replace("res.end();", "return exports.listUsers(req, res);") }), IDLE);
  });

  it("is called by a route in a string, a template or a workflow", async () => {
    assert.deepEqual(await scan({ "service.js": service(), "routes.js": 'router.get("/u", "UsersController.listUsers");' }), LIVE);
    assert.deepEqual(await scan({ "service.js": service(), "serverless.yml": "functions:\n  u:\n    handler: service.listUsers\n" }), LIVE);
  });

  it("is not called by the address of a route, which names its handler, nor by an assistant's notes", async () => {
    assert.deepEqual(await scan({ "service.js": service(), "routes.js": 'router.get("/listUsers", [Users, "listAll"]);' }), IDLE);
    assert.deepEqual(await scan({ "service.js": service(), "routes.js": 'router.get("/x", [Users, "listUsers"]);' }), LIVE);
    assert.deepEqual(await scan({ "service.js": service(), "routes.js": 'bus.emit("listUsers", [Users, "listAll"]);' }), LIVE);
    assert.deepEqual(await scan({ "service.js": service(), ".claude/map.json": '{ "service.js": ["listUsers"] }' }), IDLE);
  });

  it("is not claimed for what somebody else may call", async () => {
    assert.deepEqual(await scan({ "service.js": service("exports.handler = async (req, res) =>") }), LIVE);
    const inClass = (head: string) => service(head).replace(/\};\n$/, "} };\n");
    assert.deepEqual(await scan({ "service.js": inClass("export class Users extends Base { async listUsers(req, res)") }), LIVE);
    // A base class written in the project could only call it by its name, which would be seen.
    const child = (from: string) => `import Base from "${from}";\n${inClass("export class Users extends Base { async listUsers(req, res)")}`;
    const base = (body = "", parent = "") => `export default class Base ${parent} { ${body} }`;
    assert.deepEqual(await scan({ "service.js": child("./Base"), "Base.js": base() }), IDLE);
    assert.deepEqual(await scan({ "service.js": child("./Base"), "Base.js": base("run() { return this.listUsers(); }") }), LIVE);
    assert.deepEqual(await scan({ "service.js": child("./Base"), "Base.js": base("run(name) { return this[name](); }") }), LIVE);
    assert.deepEqual(await scan({ "service.js": child("./Base"), "Base.js": base("", "extends Controller") }), LIVE);
    assert.deepEqual(await scan({ "service.js": child("some-framework"), "Base.js": base() }), LIVE);
    assert.deepEqual(await scan({ "service.ts": inClass("export class Users { @Get() async listUsers(req, res)") }), LIVE);
    // Another package of the workspace may call an export, but not a private function.
    assert.deepEqual(await scan({ "service.js": service() }, { shared: true }), LIVE);
    assert.deepEqual(await scan({ "service.js": service("async function listUsers(req, res)") }, { shared: true }), IDLE);
  });

  it("is judged the same when only changed files are scanned", async () => {
    const files = { "service.js": service(), "routes.js": 'const s = require("./service"); app.get("/u", s.listUsers);' };
    assert.deepEqual(await scan(files, { only: ["service.js"] }), LIVE);
    assert.deepEqual(await scan({ "service.js": service() }, { only: ["service.js"] }), IDLE);
  });

  it("keeps a severity the project chose, and a secret is out either way", async () => {
    assert.deepEqual(await scan({ "service.js": service(), "node-doctor.config.json": `{ "diagnostics": { "${SQL}": "error" } }` }), [["error", "listUsers"]]);
  });
});

describe("one package of a monorepo, scanned by itself", () => {
  it("says nothing about what it exports: the other packages were not read", async () => {
    const scanPart = async (manifest: string) => {
      const dir = await mkdtemp(join(tmpdir(), "nd-uncalled-"));
      made.push(dir);
      const part = join(dir, "packages/a");
      await mkdir(part, { recursive: true });
      await writeFile(join(dir, "package.json"), manifest);
      await writeFile(join(part, "package.json"), '{ "name": "a", "dependencies": { "express": "4", "pg": "8" } }');
      await writeFile(join(part, "service.js"), service());
      const report = await scanProject({ rootDirectory: part });
      return report.findings.filter((f) => f.diagnostic === SQL).map((f) => [f.severity, f.uncalled ?? null]);
    };
    assert.deepEqual(await scanPart('{ "name": "all", "workspaces": ["packages/*"] }'), LIVE);
    assert.deepEqual(await scanPart('{ "name": "all" }'), IDLE);
  });
});
