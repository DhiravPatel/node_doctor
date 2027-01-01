/**
 * Phase 25, the parts that need the rest of the project: an axios limit set in another
 * file, a wrapper class that proves it queries, an outside call behind a helper, and key
 * types and lists declared elsewhere.
 */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ModuleFacts } from "../../src/core/graph.ts";
import { scanProject } from "../../src/core/scan.ts";
import type { ScanProjectOptions } from "../../src/core/scan.ts";

const made: string[] = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const project = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "phase25-perf-"));
  made.push(dir);
  for (const [name, text] of Object.entries({ "package.json": `{"name":"app","type":"module"}`, ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
};

/** Where `rule` reports, as `file:line`. */
const sites = async (rule: string, files: Record<string, string>, options: Partial<ScanProjectOptions> = {}): Promise<string[]> => {
  const rootDirectory = project(files);
  const only = options.only?.map((name) => join(rootDirectory, name));
  const { findings } = await scanProject({ ...options, rootDirectory, ...(only ? { only } : {}) });
  return findings.filter((f) => f.diagnostic === rule).map((f) => `${f.normalizedFilePath}:${f.line}`).sort();
};

describe("require-fetch-timeout: an axios limit set in another file", () => {
  const RULE = "require-fetch-timeout";
  const caller = `import axios from "axios";\nexport const load = (id) => axios.get(URL + id);\n`;
  const client = `import axios from "axios";\nexport const api = axios.create({ baseURL: BASE });\n`;

  it("is silent when any file sets the default", async () => {
    assert.deepEqual(await sites(RULE, { "src/load.js": caller }), ["src/load.js:2"]);
    assert.deepEqual(await sites(RULE, { "src/load.js": caller, "src/setup.js": `import axios from "axios";\naxios.defaults.timeout = 300000;\n` }), []);
    assert.deepEqual(await sites(RULE, { "src/load.js": caller, "src/setup.js": `import axios from "axios";\naxios.defaults.baseURL = BASE;\n` }), ["src/load.js:2"]);
  });

  it("is silent when an interceptor sets the limit", async () => {
    const intercept = (set: string) => `import axios from "axios";\naxios.interceptors.request.use((config) => { ${set} return config; });\n`;
    assert.deepEqual(await sites(RULE, { "src/load.js": caller, "src/setup.js": intercept("config.timeout ??= 5000;") }), []);
    assert.deepEqual(await sites(RULE, { "src/load.js": caller, "src/setup.js": intercept("config.headers.a = 1;") }), ["src/load.js:2"]);
  });

  it("is silent on a client that another file limits", async () => {
    assert.deepEqual(await sites(RULE, { "src/client.js": client }), ["src/client.js:2"]);
    assert.deepEqual(await sites(RULE, { "src/client.js": client, "src/setup.js": `import { api } from "./client.js";\napi.defaults.timeout = 5000;\n` }), []);
  });

  it("counts a default set in another member of the workspace, when it is told of it", async () => {
    let core: ModuleFacts[] = [];
    await scanProject({
      rootDirectory: project({ "src/request.js": `import axios from "axios";\naxios.defaults.timeout = 300000;\n` }),
      onModuleFacts: (facts) => void (core = facts),
    });
    assert.deepEqual(await sites(RULE, { "src/load.js": caller }, { externalModuleFacts: core }), []);
  });

  it("never drops a fetch for it", async () => {
    const files = { "src/load.js": "export const load = (id) => fetch(URL + id);\n", "src/setup.js": `import axios from "axios";\naxios.defaults.timeout = 5000;\n` };
    assert.deepEqual(await sites(RULE, files), ["src/load.js:1"]);
  });
});

describe("no-query-in-loop: a wrapper from another file", () => {
  const RULE = "no-query-in-loop";
  const helper = (body: string) => `export default class MongoHelper {
  constructor(name) { this.name = name; }
  async model() { return mongoose.connection.collection(this.name); }
  async findOne(filter) { ${body} }
}
`;
  const queries = "const collection = await this.model(); return await collection.findOne(filter);";
  const caller = `import MongoHelper from "./helper.js";
export async function rename(rows) {
  const outlets = new MongoHelper("outlets");
  for (const row of rows) {
    await outlets.findOne({ id: row.id });
  }
}
`;

  it("reports it when the class is found and queries", async () => {
    assert.deepEqual(await sites(RULE, { "src/helper.js": helper(queries), "src/rename.js": caller }), ["src/rename.js:5"]);
    assert.deepEqual(await sites(RULE, { "src/helper.js": helper("return this.rows.get(filter.id);"), "src/rename.js": caller }), []);
    assert.deepEqual(await sites(RULE, { "src/rename.js": caller }), []);
  });

  it("reads the class of an unchanged file when only the caller is scanned", async () => {
    assert.deepEqual(await sites(RULE, { "src/helper.js": helper(queries), "src/rename.js": caller }, { only: ["src/rename.js"] }), ["src/rename.js:5"]);
  });

  it("reports a static helper and one held in a field", async () => {
    const service = `export class Reports { static async load(sql) { const rows = await clickhouseClient.query({ query: sql }); return rows; } }
export class Links { async create(row) { await prisma.link.create({ data: row }); } async publish(row) { await prisma.link.create({ data: row }); await bus.send(row); } }
`;
    const code = `import { Reports, Links } from "./service.js";
export class Job {
  constructor() { this.links = new Links(); }
  async run(rows) {
    for (const row of rows) await Reports.load("SELECT 1 FROM t WHERE id = " + row.id);
    for (const row of rows) await this.links.create(row);
    for (const row of rows) await this.links.publish(row);
  }
}
`;
    assert.deepEqual(await sites(RULE, { "src/service.js": service, "src/job.js": code }), ["src/job.js:5", "src/job.js:6"]);
  });

  it("is silent when the write notes how an outside call went", async () => {
    const files = (gateway: string) => ({
      "src/store.js": `export class Store { async updateOne(q, set) { await db.sub.update({ where: q, data: set }); } }\n`,
      "src/gateway.js": `import axios from "axios";\nexport class Gateway { async charge(sub) { ${gateway} } }\n`,
      "src/bill.js": `import { Store } from "./store.js";
import { Gateway } from "./gateway.js";
export async function bill(subs) {
  const store = new Store();
  const gateway = new Gateway();
  for (const sub of subs) {
    await gateway.charge(sub);
    await store.updateOne({ id: sub.id }, { charged: true });
    await db.log.update({ where: { id: sub.id } });
  }
}
`,
    });
    assert.deepEqual(await sites(RULE, files("return axios.post(URL, sub);")), []);
    assert.deepEqual(await sites(RULE, files("return sub.id;")), ["src/bill.js:8", "src/bill.js:9"]);
  });
});

describe("no-unbounded-module-cache and no-unbounded-promise-all: names declared elsewhere", () => {
  const cache = `import type { Key } from "./keys.ts";
const cache = new Map<Key, string>();
export function read(key: Key) { if (!cache.has(key)) cache.set(key, load(key)); return cache.get(key); }
`;

  it("resolves the type of an imported key", async () => {
    const RULE = "no-unbounded-module-cache";
    assert.deepEqual(await sites(RULE, { "src/keys.ts": `export type Key = "a" | "b";\n`, "src/read.ts": cache }), []);
    assert.deepEqual(await sites(RULE, { "src/keys.ts": "export type Key = string;\n", "src/read.ts": cache }), ["src/read.ts:2"]);
    assert.deepEqual(await sites(RULE, { "src/all.ts": `export type Key = "a" | "b";\n`, "src/keys.ts": `export * from "./all.ts";\n`, "src/read.ts": cache }), []);
  });

  it("keeps a key type open when a file casts request input to it", async () => {
    const route = (value: string) => `import type { Key } from "./keys.ts";
import { read } from "./read.ts";
export function handler(req, res) { res.send(read(${value} as Key)); }
`;
    const files = (value: string) => ({ "src/keys.ts": `export type Key = "a" | "b";\n`, "src/read.ts": cache, "src/route.ts": route(value) });
    assert.deepEqual(await sites("no-unbounded-module-cache", files("req.query.key")), ["src/read.ts:2"]);
    assert.deepEqual(await sites("no-unbounded-module-cache", files("FIRST")), []);
  });

  it("knows the size of an imported constant list", async () => {
    const RULE = "no-unbounded-promise-all";
    const check = `import { UNITS } from "./units.ts";
export async function check(id: string) {
  const checks = UNITS.map((unit) => fetch(URL + unit + id));
  await Promise.all(checks);
}
`;
    assert.deepEqual(await sites(RULE, { "src/units.ts": `export const UNITS = ["day", "week", "month"];\n`, "src/check.ts": check }), []);
    assert.deepEqual(await sites(RULE, { "src/units.ts": "export const UNITS = await Unit.findAll();\n", "src/check.ts": check }), ["src/check.ts:4"]);
  });

  it("reads what a named mapper calls in another file", async () => {
    const code = `import { imageUrl } from "./images.js";
export async function list(rows) {
  const withImage = async (row) => ({ ...row, image: await imageUrl(row.key) });
  return Promise.all(rows.map(withImage));
}
`;
    const RULE = "no-unbounded-promise-all";
    assert.deepEqual(await sites(RULE, { "src/images.js": "export const imageUrl = async (key) => `https://cdn.example.com/${key}`;\n", "src/list.js": code }), []);
    assert.deepEqual(await sites(RULE, { "src/images.js": "export const imageUrl = async (key) => (await axios.get(URL + key)).data;\n", "src/list.js": code }), ["src/list.js:4"]);
  });
});
