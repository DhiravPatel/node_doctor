import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";

const scan = async (files: Record<string, string>): Promise<string[]> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p31-"));
  try {
    for (const [name, text] of Object.entries({ "package.json": `{"name":"x","type":"module","dependencies":{"express":"4","mongodb":"6"}}`, ...files })) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), text);
    }
    const report = await scanProject({ rootDirectory: dir });
    return report.findings.filter((f) => f.diagnostic === "no-swallowed-write-failure").map((f) => `${f.normalizedFilePath}:${f.line}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const helper = (caught: string, name = "updateOne"): string => `export default class Store {
  constructor(name) { this.collection = db.collection(name); }
  async ${name}(filter, update) {
    try {
      const r = await this.collection.updateOne(filter, { $set: update });
      return r.modifiedCount > 0;
    } catch (error) {
      ${caught}
    }
  }
}
`;
const caller = (use: string, name = "updateOne"): string => `import Store from "./store.js";
export const save = async (req, res) => {
  const keys = new Store("keys");
  ${use.replaceAll("WRITE", `await keys.${name}({ id: req.params.id }, { secret: req.body.secret })`)}
  res.json({ message: "saved" });
};
`;

test("fires once, at the helper, when a caller ignores the answer", async () => {
  const both = { "src/a.js": caller("WRITE;"), "src/b.js": caller("WRITE; WRITE;") };
  assert.deepEqual(await scan({ "src/store.js": helper("console.error(error); return false;"), ...both }), ["src/store.js:7"]);
  assert.equal((await scan({ "src/store.js": helper("console.error(error);"), ...both })).length, 1);
});

test("fires for a statement helper whose rows nobody reads", async () => {
  const store = `export default class Store { async run(sql, values) { try { return await this.pool.query(sql, values); } catch (e) { console.error(e); return null; } } }`;
  assert.equal((await scan({ "src/store.js": store, "src/a.js": caller("WRITE;", "run") })).length, 1);
});

test("silent when the failure reaches the caller", async () => {
  const ignored = { "src/a.js": caller("WRITE;") };
  assert.deepEqual(await scan({ "src/store.js": helper("console.error(error); throw error;"), ...ignored }), []);
  assert.deepEqual(await scan({ "src/store.js": helper("return { ok: false, error };"), ...ignored }), []);
  assert.deepEqual(await scan({ "src/store.js": helper("console.error(error); return false;"), "src/a.js": caller("if (!(WRITE)) return res.status(500).end();") }), []);
});

test("silent where a lost write is the intention", async () => {
  const quiet = "return false;";
  assert.deepEqual(await scan({ "src/store.js": helper(quiet, "writeAuditLog"), "src/a.js": caller("WRITE;", "writeAuditLog") }), []);
  assert.deepEqual(await scan({ "src/store.js": helper(quiet, "markFailed"), "src/a.js": caller("WRITE;", "markFailed") }), []);
  assert.deepEqual(await scan({ "src/store.js": helper(quiet), "src/a.js": caller("try { work(); } catch (e) { WRITE; }") }), []);
  const own = `export default class Store { async touch(id) { try { await this.c.updateOne({ id }, { $inc: { hits: 1 } }); } catch { return false; } } }`;
  assert.deepEqual(await scan({ "src/store.js": own, "src/a.js": caller("WRITE;", "touch") }), []);
});
