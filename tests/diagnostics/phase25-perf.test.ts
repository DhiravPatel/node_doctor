/**
 * Phase 25: axios calls without a timeout, clients built per call, N+1 queries behind a
 * transaction, a tag or a project's own wrapper, stored fan-outs, closed cache keys and
 * downloads that are cut off. Every firing case is paired with silent ones that differ
 * only in the fact being judged.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { expectFires, expectSilent } from "../helpers.ts";

const messageOf = (rule: string, source: string): string => expectFires(rule, source)[0]!.message;

describe("require-fetch-timeout: axios", () => {
  const RULE = "require-fetch-timeout";
  const load = (call: string, before = "") => `import axios from "axios";
${before}
export async function load(id) { return ${call}; }`;

  it("reports a call without a limit, whichever way it is written", () => {
    for (const call of [
      "axios.get(`https://api.example.com/${id}`)",
      "axios.post(URL, { id }, { headers: { a: 1 } })",
      "axios({ url: URL, method: 'post' })",
      "axios(`https://api.example.com/${id}`)",
      "axios.request({ url: URL })",
    ]) {
      expectFires(RULE, load(call));
    }
    expectFires(RULE, `const axios = require("axios"); module.exports = (id) => axios.get(URL + id);`);
    expectFires(RULE, `module.exports = (id) => require("axios").get(URL + id);`);
  });

  it("is silent when the call has a limit, or says there is none", () => {
    for (const option of ["timeout: 5000", "timeout: 0", "signal: controller.signal", "cancelToken: source.token", "...defaults"]) {
      expectSilent(RULE, load(`axios.get(URL, { ${option} })`));
      expectSilent(RULE, load(`axios.post(URL, { id }, { ${option} })`));
    }
    expectFires(RULE, load("axios.post(URL, { timeout: 5000 })")); // the body, not the options
    expectFires(RULE, load("axios.get(URL, { httpAgent: new http.Agent({ timeout: 5000 }) })")); // only emits an event
  });

  it("reads options held in a variable, with what is written to them later", () => {
    const stored = (kind: string, later: string) => `import axios from "axios";
export async function load(id) {
  ${kind} options = { url: URL, method: "get" };
  ${later}
  return axios(options);
}`;
    expectFires(RULE, stored("const", ""));
    expectFires(RULE, stored("const", "options.data = { id };"));
    expectSilent(RULE, stored("const", "options.timeout = 5000;"));
    expectSilent(RULE, stored("let", "options = withDefaults(options);"));
    expectSilent(RULE, load("axios.get(URL, optionsFor(id))"));
    expectSilent(RULE, load("axios.get(URL, id.options)"));
  });

  it("reports the first call of a file and counts the rest", () => {
    const calls = (n: number) => `import axios from "axios";\n${Array.from({ length: n }, (_, i) => `export const f${i} = () => axios.get(URL + ${i});`).join("\n")}`;
    const [only, ...none] = expectFires(RULE, calls(1));
    assert.equal(none.length, 0);
    assert.doesNotMatch(only!.message, /more axios/);
    const found = expectFires(RULE, calls(4));
    assert.equal(found.length, 1);
    assert.equal(found[0]!.line, 2);
    assert.match(found[0]!.message, /3 more axios calls in this file have none either/);
    assert.match(messageOf(RULE, calls(2)), /1 more axios call in this file has none either/);
  });

  it("keeps one finding per fetch", () => {
    assert.equal(expectFires(RULE, "export const a = (u) => fetch(u); export const b = (u) => fetch(u);").length, 2);
  });

  it("reports a client made without a limit once, and not the calls through it", () => {
    const client = (options: string, later = "") => `import axios from "axios";
const api = axios.create(${options});
${later}
export const load = (id) => api.get("/users/" + id);`;
    assert.equal(expectFires(RULE, client("{ baseURL: BASE }")).length, 1);
    expectSilent(RULE, client("{ baseURL: BASE, timeout: 5000 }"));
    expectSilent(RULE, client("{ baseURL: BASE }", "api.defaults.timeout = 5000;"));
    expectSilent(RULE, client("{ baseURL: BASE }", "api.interceptors.request.use((config) => { config.timeout = 5000; return config; });"));
    expectFires(RULE, client("{ baseURL: BASE }", "api.interceptors.request.use((config) => { config.headers.a = 1; return config; });"));
  });

  it("is silent when the file sets a limit for all of axios", () => {
    expectSilent(RULE, load("axios.get(URL)", "axios.defaults.timeout = 5000;"));
    expectFires(RULE, load("axios.get(URL)", "axios.defaults.baseURL = BASE;"));
    expectSilent(RULE, load("axios.get(URL)", "axios.interceptors.request.use((config) => ({ ...config, timeout: 5000 }));"));
  });

  it("is silent when the caller stops waiting, and for a script", () => {
    expectSilent(RULE, load("Promise.race([axios.get(URL), expired(5000)])"));
    expectFires(RULE, load("Promise.all([axios.get(URL), axios.get(OTHER)])"));
    expectSilent(RULE, load("axios.get('')")); // fails at once
    const source = load("axios.get(URL)");
    expectSilent(RULE, source, { filePath: "scripts/backfill.ts" });
    expectFires(RULE, source, { filePath: "services/backfill.ts" });
  });

  it("does not take another object called axios for the package", () => {
    expectSilent(RULE, "export const load = (axios) => axios.get(URL);");
    expectSilent(RULE, `import axios from "./http.js"; export const load = () => axios.get(URL);`);
  });
});

describe("no-db-connection-per-request: a client per call", () => {
  const RULE = "no-db-connection-per-request";
  const clickhouse = (body: string) => `import { createClient } from "@clickhouse/client";
export async function query(sql) { ${body} }`;
  const redis = (body: string) => `import { createClient } from "redis";
export async function read(key) { ${body} }`;

  it("reports a ClickHouse client that is used once and forgotten", () => {
    const source = clickhouse("const ch = createClient({ host: HOST }); const rows = await ch.query({ query: sql }); return rows.json();");
    assert.match(messageOf(RULE, source), /new ClickHouse client every time this function runs/);
  });

  it("reports a Redis client with its own message", () => {
    const source = redis("const client = createClient({ url: URL }); await client.connect(); return client.get(key);");
    assert.match(messageOf(RULE, source), /new Redis client every time this function runs/);
  });

  it("is silent when the client is closed, kept or handed on", () => {
    expectSilent(RULE, clickhouse("const ch = createClient({ host: HOST }); try { return await ch.query({ query: sql }); } finally { await ch.close(); }"));
    expectSilent(RULE, redis("const client = createClient({ url: URL }); await client.connect(); const v = await client.get(key); await client.quit(); return v;"));
    expectSilent(RULE, clickhouse("cached ??= createClient({ host: HOST }); return cached.query({ query: sql });"));
    expectSilent(RULE, clickhouse("const ch = createClient({ host: HOST }); return ch;"));
    expectSilent(RULE, clickhouse("const ch = createClient({ host: HOST }); register(ch); return ch.query({ query: sql });"));
    expectSilent(RULE, redis("const client = createClient({ url: URL }); await client.subscribe(key, onMessage);"));
    // A singleton behind a promise: made once, tested, then handed to everybody.
    expectSilent(RULE, clickhouse("opening ??= (async () => { const ch = createClient({ host: HOST }); await ch.ping(); return ch; })(); return (await opening).query({ query: sql });"));
  });

  it("is silent at module scope, and when the caller picks the server", () => {
    expectSilent(RULE, `import { createClient } from "@clickhouse/client"; const ch = createClient({ host: HOST }); export const query = (sql) => ch.query({ query: sql });`);
    expectSilent(RULE, `import { createClient } from "@clickhouse/client"; export async function query(tenant, sql) { const ch = createClient({ host: tenant.host }); return ch.query({ query: sql }); }`);
  });

  it("is silent for a createClient of another package", () => {
    expectSilent(RULE, `import { createClient } from "./client.js"; export async function query(sql) { const ch = createClient(); return ch.query({ query: sql }); }`);
  });
});

describe("no-query-in-loop: transactions and tagged statements", () => {
  const RULE = "no-query-in-loop";
  const inTransaction = (loop: string, open = "db.$transaction(async (tx) =>") => `export async function save(rows) { await ${open} { ${loop} }); }`;
  const update = "await tx.material.update({ where: { id: row.id }, data: row });";

  it("follows the connection a transaction hands out, whatever its name", () => {
    expectFires(RULE, inTransaction(`for (const row of rows) { ${update} }`));
    expectFires(RULE, inTransaction("for (const row of rows) { await t.insert(items).values(row); }", "db.transaction(async (t) =>"));
    expectFires(RULE, "export async function save(tx: Prisma.TransactionClient, rows) { for (const row of rows) { await tx.material.update({ where: { id: row.id } }); } }");
    // Firestore sends a transaction's writes together, at the end.
    expectSilent(RULE, inTransaction("for (const row of rows) { await tx.update(row.ref, row); }", "runTransaction(store, async (tx) =>"));
    expectSilent(RULE, "export async function save(tx, rows) { for (const row of rows) { await tx.material.update({ where: { id: row.id } }); } }");
  });

  it("is silent on batches, on the keys of one object and on a page at a time", () => {
    expectSilent(RULE, inTransaction("for (const batch of chunk(rows, 500)) { await tx.insert(items).values(batch); }"));
    expectSilent(RULE, inTransaction("for (let i = 0; i < rows.length; i += 500) { await tx.material.createMany({ data: rows.slice(i, i + 500) }); }"));
    expectSilent(RULE, inTransaction(`for (const [id, row] of Object.entries(rows)) { ${update} }`));
    expectSilent(RULE, inTransaction("for (const [key, group] of byKey) { await tx.material.updateMany({ where: { id: { in: group.map((g) => g.id) } } }); }"));
  });

  it("reports an awaited statement in a tag, and not a fragment", () => {
    const loop = (body: string) => `export async function save(rows) { for (const row of rows) { ${body} } }`;
    expectFires(RULE, loop("await sql`UPDATE items SET name = ${row.name} WHERE id = ${row.id}`;"));
    expectFires(RULE, loop("await tx`\n  INSERT INTO items (id) VALUES (${row.id})`;"));
    expectSilent(RULE, loop("parts.push(sql`UPDATE items SET name = ${row.name}`);"));
    expectSilent(RULE, loop("await sql`(${row.id}, ${row.name})`;"));
    expectSilent(RULE, loop("await html`<li>${row.name}</li>`;"));
    expectSilent(RULE, loop("await sql`DELETE FROM ${sql(row)}`;")); // a table per pass
  });

  it("is silent when each pass asks another database", () => {
    const code = (open: string) => `export async function revoke(tenants) { for (const tenant of tenants) { const db = ${open}; await db.login.updateMany({ data: { on: false } }); } }`;
    expectSilent(RULE, code("await tenantDb(tenant.id)"));
    expectFires(RULE, code("await openDb()"));
  });

  it("reads the whole chain for the batch it is given", () => {
    const code = (id: string) => `export async function load(ids) { for (const batch of chunks(ids)) { await db.query(users).whereIn("id", ${id}).select(); } }`;
    expectSilent(RULE, code("batch"));
    expectFires(RULE, code("batch[0].ids"));
  });
});

describe("no-query-in-loop: a wrapper in the same file", () => {
  const RULE = "no-query-in-loop";
  const withStore = (loop: string, method = `async findOne(q) { return prisma.plan.findFirst({ where: q }); }`) => `class PlanStore { ${method} }
export async function run(rows) { const plans = new PlanStore("plans"); ${loop} }`;

  it("reports a wrapper whose class queries", () => {
    const message = messageOf(RULE, withStore("for (const row of rows) { await plans.findOne({ id: row.id }); }"));
    assert.match(message, /`findOne\(\)` runs a database query/);
    expectFires(RULE, withStore("for (const row of rows) { await new PlanStore('x').findOne({ id: row.id }); }"));
    expectFires(RULE, withStore("for (const row of rows) { await PlanStore.load(row.id); }", "static async load(id) { return prisma.plan.findUnique({ where: { id } }); }"));
    expectFires(RULE, `class Links { constructor(repo) { this.store = new Store(); } async all(rows) { for (const row of rows) { await this.store.save(row); } } }
class Store { async save(row) { await db.link.create({ data: row }); } }`);
  });

  it("is silent when the class does not query, does more, or is not known", () => {
    const loop = "for (const row of rows) { await plans.findOne({ id: row.id }); }";
    expectSilent(RULE, withStore(loop, "async findOne(q) { return this.rows.find((r) => r.id === q.id); }"));
    expectSilent(RULE, withStore("for (const row of rows) { await plans.sync(row); }", "async sync(row) { const page = await axios.post(URL, row); await db.plan.create({ data: page }); }"));
    expectSilent(RULE, `export async function run(rows) { const plans = new Unknown("plans"); ${loop} }`);
    expectSilent(RULE, withStore("for (const row of rows) { plans.findOne({ id: row.id }).catch(noop); }"));
  });

  it("is silent on attempts, searches and ready-made filters", () => {
    expectSilent(RULE, withStore("for (let i = 0; i < 5; i++) { await plans.findOne({ code: makeCode() }); }"));
    expectSilent(RULE, withStore("while (true) { await plans.findOne({ id: next() }); }"));
    expectSilent(RULE, withStore("for (const row of rows) { const open = await plans.findOne({ id: row.id }); if (open) return open; }"));
    expectFires(RULE, withStore("for (const row of rows) { const open = await plans.findOne({ id: row.id }); if (!open) throw new Error(row.id); }"));
    expectSilent(RULE, withStore("for (const match of matchers) { await plans.findOne(match); }"));
    expectSilent(RULE, withStore("for (const key of Object.keys(rows)) { await plans.findOne({ id: rows[key] }); }"));
  });
});

describe("no-query-in-loop: state written around an outside call", () => {
  const RULE = "no-query-in-loop";
  const loop = (body: string) => `import axios from "axios";
export async function charge(subs) { for (const sub of subs) { ${body} } }`;
  const write = `await db.sub.update({ where: { id: sub.id }, data: { charged: true } });`;

  it("is silent on a write beside a call that changes something elsewhere", () => {
    expectSilent(RULE, loop(`await axios.post(GATEWAY, sub); ${write}`));
    expectSilent(RULE, loop(`${write} await fetch(GATEWAY, { method: "POST" });`));
    expectSilent(RULE, loop(`await notify(sub); ${write}`) + ` async function notify(sub) { await axios.post(MAIL, sub); }`);
    expectFires(RULE, loop(write));
  });

  it("still reports a read, and a write beside a call that only reads", () => {
    expectFires(RULE, loop(`await axios.post(GATEWAY, sub); const plan = await db.plan.findUnique({ where: { id: sub.plan } });`));
    expectFires(RULE, loop(`const page = await axios.get(PAGE + sub.id); ${write}`));
    expectFires(RULE, loop(`const page = await fetch(PAGE + sub.id, { headers }); ${write}`));
  });

  it("counts only a call of the same pass that is waited for", () => {
    expectFires(RULE, loop(`void axios.post(HOOK, sub); ${write}`));
    expectFires(RULE, loop(`if (!sub.plan) { ${write} continue; } await axios.post(GATEWAY, sub);`));
    expectFires(RULE, loop(`try { ${write} } catch (err) { await axios.post(ALERTS, { err }); }`));
    expectFires(RULE, loop(`if (sub.manual) { await axios.post(GATEWAY, sub); } else { ${write} }`));
  });

  it("says nothing about a wrapper's write beside a call nobody can explain", () => {
    const code = (call: string) => `class Subs { async updateOne(q, set) { await db.sub.update({ where: q, data: set }); } }
export async function charge(rows) { const subs = new Subs(); for (const row of rows) { ${call} await subs.updateOne({ id: row.id }, { charged: true }); } }`;
    expectSilent(RULE, code("await gateway.charge(row);"));
    expectFires(RULE, code(""));
  });
});

describe("no-query-in-loop: one row per insert", () => {
  const RULE = "no-query-in-loop";
  const loop = (body: string) => `import Contact from "#models/contact";
export async function load(rows) { for (const row of rows) { ${body} } }`;

  it("reports create and save on a model, and warns about save hooks", () => {
    assert.match(messageOf(RULE, loop("await Contact.create({ name: row.name });")), /save hooks.*id from a counter/);
    expectFires(RULE, loop("const doc = await new Contact({ name: row.name }).save();"));
    expectSilent(RULE, loop("await new Tracker({ name: row.name }).save();"));
  });

  it("is silent on a retry", () => {
    const code = (exit: string) => `import City from "#models/city";
export async function add(names) { for (const name of names) { try { ${exit} await City.create({ name }); } catch (err) { await wait(100); } } }`;
    expectSilent(RULE, code("return"));
    expectFires(RULE, code(""));
  });

  it("is silent when nothing is sent, when rows go together, and when a duplicate is expected", () => {
    expectSilent(RULE, loop("docs.push(Contact.create({ name: row.name }));"));
    expectSilent(RULE, loop("await Contact.create([{ name: row.name }, { name: row.other }]);"));
    expectSilent(RULE, loop("try { await Contact.create({ key: row.key }); } catch (err) { if (err.code !== 11000) throw err; }"));
    expectFires(RULE, loop("try { await Contact.create({ key: row.key }); } catch (err) { failed.push(row); }"));
  });
});

describe("no-missing-await-on-query: transactions", () => {
  const RULE = "no-missing-await-on-query";

  it("reports a query on the transaction that nobody awaits", () => {
    const code = (query: string, open = "db.$transaction(async (tx) =>") => `export async function save(id) { await ${open} { ${query} }); }`;
    expectFires(RULE, code("tx.user.update({ where: { id } });"));
    expectSilent(RULE, code("await tx.user.update({ where: { id } });"));
    expectSilent(RULE, code("return tx.user.update({ where: { id } });"));
    expectSilent(RULE, code("tx.update(ref, { on: true });", "runTransaction(async (tx) =>"));
    expectSilent(RULE, code("tx.update(users);", "db.transaction((tx) =>")); // a synchronous driver
  });
});

describe("no-unbounded-promise-all: stored lists and named mappers", () => {
  const RULE = "no-unbounded-promise-all";

  it("reports a list of requests stored first", () => {
    const code = (before: string, list = "requests") => `export async function push(ids) { ${before} return Promise.all(${list}); }`;
    expectFires(RULE, code("const requests = ids.map((id) => axios.post(URL + id));"));
    expectSilent(RULE, code("const requests = ids.map((id) => URL + id);"));
    expectSilent(RULE, code("const requests = ids.slice(0, 10).map((id) => axios.post(URL + id));"));
    expectSilent(RULE, code("const requests = ids.map((id) => limit(() => axios.post(URL + id)));"));
    expectSilent(RULE, code("const requests = ['a', 'b'].map((id) => axios.post(URL + id));"));
  });

  it("reads a named mapper of this file", () => {
    const code = (body: string) => `const loadOne = async (id) => ${body};
export const load = (ids) => Promise.all(ids.map(loadOne));`;
    expectFires(RULE, code("(await axios.get(URL + id)).data"));
    expectSilent(RULE, code("URL + id"));
    expectSilent(RULE, "export const load = (ids, loadOne) => Promise.all(ids.map(loadOne));");
  });

  it("is silent on batches", () => {
    expectSilent(RULE, "export async function load(ids) { for (const batch of chunk(ids, 50)) { const jobs = batch.map((id) => axios.get(URL + id)); await Promise.all(jobs); } }");
    expectSilent(RULE, "export async function load(ids) { for (let i = 0; i < ids.length; i += 50) { const jobs = ids.slice(i, i + 50).map((id) => axios.get(URL + id)); await Promise.all(jobs); } }");
  });

  it("is silent on a stored list of queries on one transaction", () => {
    const code = (handle: string) => `export async function save(ids) { await db.$transaction(async (tx) => {
  const jobs = ids.map((id) => ${handle}.user.update({ where: { id }, data: { slug: slugOf(id) } }));
  await Promise.all(jobs);
}); }`;
    expectSilent(RULE, code("tx"));
    expectFires(RULE, code("db"));
    // One of the two leaves the transaction, and all of those run at once.
    expectFires(RULE, `export async function save(ids) { await db.$transaction(async (tx) => {
  const jobs = ids.map(async (id) => { const page = await axios.get(URL + id); await tx.user.update({ where: { id }, data: page.data }); });
  await Promise.all(jobs);
}); }`);
  });

  it("does not take a value for work", () => {
    const code = (body: string) => `export async function urls(rows) { const out = []; const queue = makeQueue(); await Promise.all(rows.map(async (k) => { ${body} })); }`;
    expectSilent(RULE, "const url = (key) => HOST + key; export const urls = (rows) => Promise.all(rows.map((k) => (k ? url(k) : Promise.resolve(null))));");
    expectSilent(RULE, code("out.push(HOST + k);"));
    expectSilent(RULE, code("out.push({ k, at: new Date() });"));
    // The argument is work, and a queue may start it.
    expectFires(RULE, code("out.push(await axios.get(HOST + k));"));
    expectFires(RULE, code("await queue.push(k);"));
    expectFires(RULE, "export const all = (rows) => Promise.all(rows.map((k) => Promise.resolve(axios.get(HOST + k))));");
  });

  it("is silent on a list of a closed set of names", () => {
    const code = (type: string) => `type Interval = "day" | "week" | "month";
export async function check(rows: ${type}) { await Promise.all(rows.map((unit) => axios.get(URL + unit))); }`;
    expectSilent(RULE, code("Interval[]"));
    expectSilent(RULE, code("readonly Interval[]"));
    expectSilent(RULE, code("Array<Interval>"));
    expectFires(RULE, code("string[]"));
    expectFires(RULE, code("Other[]"));
  });
});

describe("no-unbounded-module-cache: closed keys", () => {
  const RULE = "no-unbounded-module-cache";
  const cache = (types: string, key: string, write = "cache.set(key, load(key));") => `${types}
const cache = new Map<${key}, string>();
export function read(key: ${key}) { if (!cache.has(key)) { ${write} } return cache.get(key); }`;

  it("is silent when the type of the key has a fixed set of values", () => {
    expectSilent(RULE, cache(`type Key = "a" | "b";`, "Key"));
    expectSilent(RULE, cache("enum Key { A, B }", "Key"));
    expectSilent(RULE, cache(`const KEYS = ["a", "b"] as const;\ntype Key = (typeof KEYS)[number];`, "Key"));
    expectSilent(RULE, cache(`type Key = Exclude<"a" | "b" | "c", "c">;`, "Key"));
    expectSilent(RULE, cache(`type Key = \`\${"a" | "b"}:\${"x" | "y"}\`;`, "Key"));
    expectFires(RULE, cache("type Key = string;", "Key"));
    expectFires(RULE, cache(`type Key = string & { readonly brand: "Key" };`, "Key"));
    expectFires(RULE, cache(`type Key = \`user:\${string}\`;`, "Key"));
    expectFires(RULE, cache(`const KEYS = ["a", "b"];\ntype Key = (typeof KEYS)[number];`, "Key"));
  });

  it("does not trust a type that request input is cast to", () => {
    const code = (value: string) => `type Key = "a" | "b";
const cache = new Map<Key, string>();
export function handler(req, res) { const key = ${value} as Key; if (!cache.has(key)) cache.set(key, load(key)); res.send(cache.get(key)); }`;
    expectFires(RULE, code("req.query.key"));
  });
});

describe("no-missing-stream-error-handler: a download that is cut off", () => {
  const RULE = "no-missing-stream-error-handler";
  const download = (onResponse: string, options = "url", after = "") => `import https from "node:https";
import fs from "node:fs";
export const save = (url, path) => new Promise((resolve, reject) => {
  https.get(${options}, (response) => {
    const file = fs.createWriteStream(path);
    ${onResponse}
    response.pipe(file);
    file.on("finish", resolve);
    file.on("error", reject);
  })${after};
});`;

  it("reports a response nobody listens to", () => {
    assert.match(messageOf(RULE, download("")), /download broke off.*never settles/);
    expectFires(RULE, download("", "url", `.on("error", reject)`)); // the request, not its answer
  });

  it("reports a download through axios the same way", () => {
    const code = (options: string, listen = "") => `import axios from "axios"; import fs from "node:fs";
export async function save(url, path) {
  const answer = await axios.get(url, { ${options} });
  const file = fs.createWriteStream(path);
  ${listen}
  answer.data.pipe(file);
  await new Promise((resolve, reject) => { file.on("finish", resolve); file.on("error", reject); });
}`;
    expectFires(RULE, code(`responseType: "stream"`));
    expectSilent(RULE, code(`responseType: "stream", timeout: 5000`));
    expectSilent(RULE, code(`responseType: "stream"`, `answer.data.on("error", (err) => file.destroy(err));`));
  });

  it("is silent when something notices the end", () => {
    expectSilent(RULE, download(`response.on("error", reject);`));
    expectSilent(RULE, download(`response.on("aborted", reject);`));
    expectSilent(RULE, download("watch(response);"));
    expectSilent(RULE, download("", "{ host: url, timeout: 5000 }"));
    expectSilent(RULE, download("", "url", `.on("timeout", reject)`));
  });

  it("is silent on a proxy, where no promise waits for the end", () => {
    expectSilent(RULE, `import http from "node:http";
export const proxy = (req, res) => http.get(UPSTREAM, (upstream) => { upstream.pipe(res); res.on("error", log); });`);
  });
});

describe("workers, run-once functions and long loops", () => {
  it("a list as long as the number of workers is the limit itself", () => {
    const pool = (list: string) => `const CONCURRENCY = 5; export async function run(queue, rows) { const workers = ${list}.map(async () => { while (queue.length) await axios.get(queue.pop()); }); await Promise.all(workers); }`;
    for (const list of ["Array.from({ length: CONCURRENCY })", "new Array(5).fill(null)", "Array(CONCURRENCY).fill(0)", "Array.from({ length: Math.min(CONCURRENCY, rows.length) })"]) {
      expectSilent("no-unbounded-promise-all", pool(list));
    }
    expectFires("no-unbounded-promise-all", pool("Array.from({ length: rows.length })"));
    expectFires("no-unbounded-promise-all", pool("Array.from({ length: Math.ceil(rows.length / 50) })"));
  });

  it("a client in a function that one line at the top calls is made once", () => {
    const code = (end: string) => `import { createClient } from "redis"; async function worker() { const client = createClient({ url: URL }); await client.connect(); while (true) await handle(await client.brPop("jobs", 0)); } ${end}`;
    expectSilent("no-db-connection-per-request", code("worker();"));
    expectSilent("no-db-connection-per-request", code("worker().catch(console.error);"));
    expectFires("no-db-connection-per-request", code("export const start = () => worker();"));
    expectFires("no-db-connection-per-request", code("export { worker };"));
  });

  it("a name that leads back to itself does not stop the rule", () => {
    const code = (https: string) => `${https} export const get = (url, path) => new Promise((resolve, reject) => { const file = fs.createWriteStream(path); file.on("error", reject); file.on("finish", resolve); https.get(url, (response) => { response.pipe(file); }); });`;
    expectFires("no-missing-stream-error-handler", code('const https = require("https");'));
    expectFires("no-missing-stream-error-handler", code('var https = typeof https !== "undefined" ? https : require("https");'));
  });

  it("a loop of 400 awaited lines is read in a moment", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `const v${i} = await this.page.click(step.a${i}); if (v${i}) log(v${i});`).join("\n");
    const started = process.cpuUsage().user;
    expectSilent("no-query-in-loop", `class A { async run(steps) { for (const step of steps) { ${lines} } } }`);
    assert.ok(process.cpuUsage().user - started < 3_000_000, "quadratic in the length of the loop");
  });
});
