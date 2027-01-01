/** Dead code that hides behind a common name, a dead caller or another package, and small minified files. */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";
import { looksVendoredLibrary } from "../../src/core/config.ts";

const made: string[] = [];
after(() => Promise.all(made.map((d) => rm(d, { recursive: true, force: true }))));

const SQL = "no-sql-template-interpolation";
const APP = '{ "name": "a", "private": true, "dependencies": { "express": "4", "pg": "8" } }';
/** The name each finding in `of` is labelled with, or null. */
const labels = async (files: Record<string, string>, options: { root?: string; only?: string[]; shared?: boolean } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-uncalled30-"));
  made.push(dir);
  for (const [name, text] of Object.entries({ "package.json": APP, ...files })) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  const root = join(dir, options.root ?? ".");
  const report = await scanProject({ rootDirectory: root, ...(options.only ? { only: options.only.map((f) => join(root, f)) } : {}) });
  return report.findings.filter((f) => f.diagnostic === SQL).map((f) => f.uncalled ?? null);
};

const QUERY = "await pool.query(`SELECT * FROM users WHERE id = '${req.query.id}'`); res.end();";
const POOL = 'import { Pool } from "pg"; const pool = new Pool();\n';
const method = (name: string, body = "") => `async ${name}(req, res) { ${QUERY} ${body} }`;
const service = (body: string, end = "export default new PaymentService();") => `${POOL}class PaymentService { ${body} }\n${end}\n`;

describe("a method with a common name, in a class nobody uses for it", () => {
  const files = (user: string, body = method("insert")) => ({ "services/payment_service.ts": service(body), "controllers/orders.ts": user });
  const LABEL = ["PaymentService.insert"];

  it("is labelled when the import is commented out, unused, or used for another method", async () => {
    assert.deepEqual(await labels(files('// import payments from "../services/payment_service";\ndb.insert(1);')), LABEL);
    assert.deepEqual(await labels(files('import payments from "../services/payment_service";\ndb.insert(1);')), LABEL);
    assert.deepEqual(await labels(files('import payments from "../services/payment_service";\npayments.refund(1); db.insert(1);', `${method("insert")} refund() {}`)), LABEL);
  });

  it("is called by whoever may have the class in hand", async () => {
    const uses = [
      "payments.insert(req, res);",
      "payments[action](req, res);",
      "register(payments);",
      "const { insert } = payments; insert();",
      "export const all = { payments };",
    ];
    for (const use of uses) assert.deepEqual(await labels(files(`import payments from "../services/payment_service";\n${use} db.insert(1);`)), [null], use);
    const loads = [
      'const load = () => import("#services/payment_service"); db.insert(1);',
      'container.make("PaymentService"); db.insert(1);',
      'export * from "../services/payment_service"; db.insert(1);',
      'import * as all from "../services/payment_service"; db.insert(1);',
      'for (const f of readdirSync(join(__dirname, "../services"))) require(f); db.insert(1);',
      'const s = await import(`../services/${name}.ts`); db.insert(1);',
      'load({ files: ["services/**/*.ts"] }); db.insert(1);',
    ];
    for (const load of loads) assert.deepEqual(await labels(files(load)), [null], load);
  });

  it("is called from its own class, or by a name put together while the program runs", async () => {
    const other = "db.insert(1);";
    assert.deepEqual(await labels(files(other, `${method("insert")} refund() { return this.insert(); }`)), [null]);
    assert.deepEqual(await labels(files(other, `${method("insert")} refund(name) { return this[name](); }`)), [null]);
    assert.deepEqual(await labels(files(other, `${method("insert")} start() { register(this); }`)), [null]);
  });

  it("is not claimed where a framework finds the class by its folder, decorator or base", async () => {
    const other = { "b.ts": "db.update(1);" };
    assert.deepEqual(await labels({ ...other, "jobs/payment_job.ts": service(method("update")) }), [null]);
    assert.deepEqual(await labels({ ...other, "services/payment.ts": service(method("update")).replace("class", "@Injectable() class") }), [null]);
    assert.deepEqual(await labels({ ...other, "services/payment.ts": service(method("update")).replace("PaymentService {", "PaymentService extends Service {") }), [null]);
  });
});

describe("a function whose callers are dead too", () => {
  const head = `${POOL}export const listUsers = ${method("").replace("async (", "async (").replace(") {", ") => {")};\n`;

  it("is labelled with the function at the start of the chain", async () => {
    const chain = (route: string) => ({ "service.ts": head, "jobs.ts": 'import { listUsers } from "./service"; export function cleanUsers(req, res) { return listUsers(req, res); }', "app.ts": route });
    assert.deepEqual(await labels(chain("// run(cleanUsers);")), ["cleanUsers"]);
    assert.deepEqual(await labels(chain("run(cleanUsers);")), [null]);
    assert.deepEqual(await labels({ ...chain("// run(cleanUsers);"), "b.ts": "listUsers(1, 2);" }), [null]);
  });

  it("counts two functions that only call each other as dead", async () => {
    const pair = { "service.ts": head.replace("res.end();", "pingUsers();"), "b.ts": "export function pingUsers() { return listUsers(); }" };
    assert.equal((await labels(pair)).includes(null), false);
    assert.deepEqual(await labels({ ...pair, "c.ts": "pingUsers();" }), [null]);
  });

  it("looks at a private method too", async () => {
    const both = (b: string) => ({ "services/payment_service.ts": service(`${method("_fetchRows")} ${b}`) });
    assert.deepEqual(await labels(both("loadRows() { return this._fetchRows(); }")), ["loadRows"]);
    assert.deepEqual(await labels({ ...both("loadRows() { return this._fetchRows(); }"), "b.ts": "payments.loadRows();" }), [null]);
  });
});

describe("a name that something else has", () => {
  const head = `${POOL}export async function syncOrders(req, res) { ${QUERY} }\n`;

  it("is not a call when it is a variable, another function, a type or a counter", async () => {
    const others = [
      "export const f = () => { const syncOrders = useSyncOrders(); return syncOrders.data; };",
      "export class Other { syncOrders() {} }",
      "export interface Api { syncOrders(): void }",
      "export const running = { syncOrders: 0 };",
      "export const f = () => { function syncOrders() {} syncOrders(); };",
    ];
    for (const other of others) assert.deepEqual(await labels({ "service.ts": head, "b.ts": other }), ["syncOrders"], other);
  });

  it("is a call when it may be this function", async () => {
    const calls = [
      'const syncOrders = require("./service").syncOrders; syncOrders();',
      'import { syncOrders } from "./service"; syncOrders();',
      "export const jobs = { syncOrders };",
      'queue.add("syncOrders");',
      "export const policy = { syncOrders: 'isAdmin' };",
      'import * as tasks from "./service"; for (const run of Object.values(tasks)) run();',
      'import * as tasks from "./service"; tasks[name]();',
    ];
    for (const call of calls) assert.deepEqual(await labels({ "service.ts": head, "b.ts": call }), [null], call);
    assert.deepEqual(await labels({ "service.ts": `${head.replace("export ", "")} export { syncOrders as sync };`, "b.ts": "sync();" }), [null]);
  });

  it("is seen by every other script of a page, even one that also uses require", async () => {
    const page = `const { Pool } = require("pg"); const pool = new Pool();\nasync function syncOrders(req, res) { ${QUERY} }\n`;
    assert.deepEqual(await labels({ "public/a.js": page, "public/b.js": "syncOrders();" }), [null]);
    assert.deepEqual(await labels({ "public/a.js": page, "public/b.js": "" }), ["syncOrders"]);
  });

  it("is not claimed for what a published package exports", async () => {
    const library = '{ "name": "lib", "exports": "./service.ts", "dependencies": { "pg": "8" } }';
    assert.deepEqual(await labels({ "package.json": library, "service.ts": head }), [null]);
  });
});

describe("several packages", () => {
  const api = { "api/package.json": APP.replace('"a"', '"api"'), "api/service.ts": `${POOL}export async function deleteForm(req, res) { ${QUERY} }\n` };
  const web = (code: string, manifest = '{ "name": "web", "private": true }') => ({ "web/package.json": manifest, "web/client.ts": code });
  const call = "client.deleteForm(1);";

  it("a name in an unrelated one is another name", async () => {
    assert.deepEqual(await labels({ ...api, ...web(call) }), ["deleteForm"]);
    assert.deepEqual(await labels({ ...api, ...web(`import * as client from "../api/service"; ${call}`) }), [null]);
    assert.deepEqual(await labels({ ...api, ...web(call, '{ "name": "web", "dependencies": { "api": "*" } }') }), [null]);
    assert.deepEqual(await labels({ ...api, "api/b.ts": call, ...web("") }), [null]);
  });

  it("an application of a workspace has no callers outside, unless something leads into it", async () => {
    const workspace = { "package.json": '{ "name": "all", "private": true, "workspaces": ["api", "web"] }', ...api };
    assert.deepEqual(await labels({ ...workspace, ...web(call) }, { root: "api" }), ["deleteForm"]);
    assert.deepEqual(await labels({ ...workspace, ...web('import { x } from "../api/other";') , "api/other.ts": "export const x = 1;" }, { root: "api" }), ["deleteForm"]);
    assert.deepEqual(await labels({ ...workspace, ...web('import { x } from "../api/other";') , "api/other.ts": 'export * from "./service";' }, { root: "api" }), [null]);
    assert.deepEqual(await labels({ ...workspace, ...web('import * as client from "../api/service";') }, { root: "api" }), [null]);
    assert.deepEqual(await labels({ ...workspace, ...web(call, '{ "name": "web", "dependencies": { "api": "*" } }') }, { root: "api" }), [null]);
  });
});

describe("a file whose only export is a function", () => {
  const files = (app: string) => ({ "middleware/checkUser.js": `const { Pool } = require("pg"); const pool = new Pool();\nasync function checkUser(req, res) { ${QUERY} }\nmodule.exports = checkUser;\n`, "app.js": app });

  it("is dead in an Express application when nothing loads the file", async () => {
    assert.deepEqual(await labels(files("// app.use(require('./middleware/checkUser'));")), ["checkUser"]);
    assert.deepEqual(await labels(files("app.use(require('./middleware/checkUser'));")), [null]);
    assert.deepEqual(await labels(files("const guard = require('./middleware/checkUser'); app.use(guard);")), [null]);
    assert.deepEqual(await labels({ ...files(""), "package.json": APP.replace('"express": "4"', '"egg": "3"') }), [null]);
  });
});

describe("a scan of changed files", () => {
  it("gives the labels of a full scan", async () => {
    const all = {
      "services/payment_service.ts": service(`${method("insert")} ${method("listRows")}`),
      "a.ts": 'import payments from "./services/payment_service"; export function rowsOf() { return payments.listRows(); }',
    };
    for (const files of [all, { ...all, "b.ts": "rowsOf();" }, { ...all, "b.ts": 'import p from "./services/payment_service"; p.insert();' }]) {
      assert.deepEqual(await labels(files, { only: ["services/payment_service.ts"] }), await labels(files));
    }
  });
});

describe("a small minified library without a banner", () => {
  const FUNCTION = 'function y(b){return b.replace(L,"&amp;").replace(M,"&lt;")}function H(b,f){for(var r=[],j=f;--j>=0;)r[j]=b[j];r.sort(function(q,m){return q<m?-1:q>m?1:0});return r}';
  const wrapped = (length: number) => FUNCTION.repeat(40).replace(new RegExp(`(.{${length}})`, "g"), "$1\n");

  it("is known by long lines with hardly a space, also when they are wrapped", () => {
    assert.equal(looksVendoredLibrary(wrapped(500), "doc/prettify.js"), true);
    assert.equal(looksVendoredLibrary(FUNCTION.repeat(8), "plugins/link/editor_plugin.js"), true);
  });

  it("is not code with ordinary lines, dense code with spaces, data, or TypeScript", () => {
    assert.equal(looksVendoredLibrary(wrapped(120), "a.js"), false);
    const spaced = "const pick = (a, b) => { const c = a + b; return c > 1 ? a : b; }; function run(x, y) { return pick(x, y) * 2; } ";
    assert.equal(looksVendoredLibrary(spaced.repeat(60), "a.js"), false);
    const icons = `export const icons = { a: () => "${"M1.2 3.4L5.6 7.8".repeat(300)}", b: () => 1, c: () => 2, d: [${"1,".repeat(200)}] };`;
    assert.equal(looksVendoredLibrary(icons, "icons.js"), false);
    assert.equal(looksVendoredLibrary(wrapped(500), "a.ts"), false);
  });
});
