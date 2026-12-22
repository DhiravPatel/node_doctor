/** Precision pairs measured on the corpus: each silent case was a real finding on correct code. */
import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-unbounded-promise-all: one page of rows", () => {
  const R = "no-unbounded-promise-all";
  test("silent when the query that filled the list was limited", () => {
    expectSilent(R, `const rows = await db.order.findMany({ where, take: 50 }); await Promise.all(rows.map((r) => load(r.id)));`);
    expectSilent(R, `const rows = await Order.find(q).sort({ a: 1 }).limit(20).lean(); await Promise.all(rows.map((r) => load(r.id)));`);
    expectSilent(R, `const [total, rows] = await Promise.all([col.countDocuments(q), col.find(q).skip(o).limit(n).toArray()]); await Promise.all(rows.map((r) => load(r)));`);
    expectSilent(R, `const rows = await col.aggregate([{ $match: q }, { $limit: 10 }]).toArray(); await Promise.all((rows ?? []).map((r) => load(r)));`);
  });
  test("fires when nothing limits it, or the limited list is a different one", () => {
    expectFires(R, `const rows = await db.order.findMany({ where }); await Promise.all(rows.map((r) => load(r.id)));`);
    expectFires(R, `const rows = await db.order.findMany({ where, take: undefined }); await Promise.all(rows.map((r) => load(r.id)));`);
    expectFires(R, `const [rows, top] = await Promise.all([col.find(q).toArray(), col.find(q).limit(1).toArray()]); await Promise.all(rows.map((r) => load(r)));`);
    expectFires(R, `await Promise.all((req.body.ids ?? []).map((r) => load(r)));`);
  });
});

describe("no-unbounded-promise-all: cipher work opens nothing", () => {
  const R = "no-unbounded-promise-all";
  test("silent on in-process encrypt/decrypt", () => {
    expectSilent(R, `await Promise.all(ids.map((id) => auth.decrypt_refresh_token(id)));`);
    expectSilent(R, `await Promise.all(ids.map(async (id) => ({ id: await encryptId(id) })));`);
  });
  test("fires when a request is made too, or the cipher is remote", () => {
    expectFires(R, `await Promise.all(ids.map(async (id) => { const x = await decrypt(id); return await fetch(x); }));`);
    expectFires(R, `await Promise.all(ids.map((id) => kms.decrypt(id)));`);
    expectFires(R, `await Promise.all(ids.map((id) => decryptWithKms(id)));`);
  });
});

describe("no-unbounded-module-cache: eviction that is not a method call", () => {
  const R = "no-unbounded-module-cache";
  test("silent when a helper prunes it or it is replaced", () => {
    expectSilent(R, `const c = new Map(); function get(k) { pruneCache(c, 100, Date.now()); c.set(k, 1); }`);
    expectSilent(R, `let c = new Map(); function get(k) { c.set(k, 1); } export function reset() { c = new Map(); }`);
  });
  test("fires when the helper does something else, or prunes another map", () => {
    expectFires(R, `const c = new Map(); function get(k) { logCache(c); c.set(k, 1); }`);
    expectFires(R, `const c = new Map(); const d = new Map(); function get(k) { pruneCache(d); c.set(k, 1); }`);
  });
});

describe("no-hardcoded-secret-literal: a prefix or a label is not a key", () => {
  const R = "no-hardcoded-secret-literal";
  test("silent", () => {
    expectSilent(R, `const PREFIX_LEGACY_API_KEY = "n8n_api_";`);
    expectSilent(R, `const FLAGS = { DYNAMIC_CREDENTIALS: "feat:dynamicCredentials" };`);
  });
  test("fires on key material, and on any password", () => {
    expectFires(R, `const API_KEY = "n8n_api_9f3a1e72b84c2d56";`);
    expectFires(R, `const DB_PASSWORD = "admin:hunterTwo";`);
  });
});

describe("no-path-traversal: a path pasted together", () => {
  const R = "no-path-traversal";
  const handler = (body: string): string => `app.get("/x/:name", (req, res) => { ${body} });`;
  test("fires on fs calls and sendFile", () => {
    expectFires(R, handler(`fs.createReadStream("/data/" + req.query.name).pipe(res);`));
    expectFires(R, handler("const file = `/srv/reports/${req.params.name}`; res.sendFile(file);"));
    expectFires(R, handler("const { name } = req.params; fs.promises.unlink(`./up/${name}.txt`);"));
  });
  test("silent when confined, checked, or not the caller's text", () => {
    expectSilent(R, handler(`res.sendFile(req.params.name, { root: "/srv/public" });`));
    expectSilent(R, handler("const file = `/srv/${req.params.name}`; if (!path.resolve(file).startsWith('/srv/')) return; res.sendFile(file);"));
    expectSilent(R, handler("const row = findReport(req.params.name); res.sendFile(`/srv/${row.file}`);"));
    expectSilent(R, handler("fs.readFile(`/srv/${Number(req.params.name)}.txt`, cb);"));
    expectSilent(R, handler("res.sendFile(`${ROOT}/index.html`);"));
  });
});
