/**
 * Phase 24, performance and reliability rules: findings that were wrong on real
 * projects, and N+1 queries, missing timeouts and unheard streams that were missed.
 * Every silent case is paired with one that differs only in the fact being judged.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-query-in-loop: queries that cannot be batched any further", () => {
  const RULE = "no-query-in-loop";

  it("is silent when the element is itself a list", () => {
    const code = (filter: string) => `for (const batch of chunks) { await db.user.findMany({ where: { id: ${filter} } }); }`;
    expectSilent(RULE, code("{ in: batch }"));
    expectSilent(RULE, code("{ in: batch.map((u) => u.id) }"));
    expectFires(RULE, code("batch"));
    expectFires(RULE, code("{ in: allIds }"));
    expectSilent(RULE, "for (const rows of batches) { await db.user.createMany({ data: rows }); }");
    expectFires(RULE, "for (const row of rows) { await db.user.create({ data: row }); }");
  });

  it("is silent on a tree walked one level at a time", () => {
    const walk = (current: string, filter: string) => `async function under(root) {
  let frontier = [root];
  while (frontier.length > 0) {
    const current = ${current};
    const rows = await db.user.find({ managerId: ${filter} });
    frontier = rows.map((r) => r.id);
  }
}`;
    expectSilent(RULE, walk("frontier", "{ $in: current }"));
    expectSilent(RULE, walk("[...new Set(frontier)]", "{ $in: current }"));
    expectSilent(RULE, walk("frontier.filter((id) => !seen.has(id))", "{ $in: current }"));
    expectFires(RULE, walk("frontier.shift()", "current"));
  });

  it("does not take a fixed list for a batch", () => {
    const code = (list: string) => `async function drain(queue) {
  while (queue.length > 0) {
    const id = queue.shift();
    await db.job.find({ ${list} });
  }
}`;
    expectFires(RULE, code("id, status: { $in: ACTIVE }"));
    expectSilent(RULE, code("id: { $in: queue.splice(0, 100) }"));
  });

  it("is silent when each step needs the last answer", () => {
    const code = (next: string) => `async function chain(id, queue) {
  while (id) {
    const user = await db.user.findUnique({ where: { id } });
    id = ${next};
  }
}`;
    expectSilent(RULE, code("user.managerId"));
    expectFires(RULE, code("queue.pop()"));
  });

  it("is silent on a value loaded once and kept", () => {
    const code = (test: string, where = "") => `async function price(items) {
  let rates = null;
  for (const item of items) {
    if (${test}) rates = await db.rate.findMany(${where});
    item.price = rates[item.currency];
  }
}`;
    expectSilent(RULE, code("!rates"));
    expectFires(RULE, code("item.currency"));
    expectFires(RULE, code("!rates", "{ where: { currency: item.currency } }"));
  });
});

describe("no-query-in-loop: models and collections", () => {
  const RULE = "no-query-in-loop";
  const loop = (body: string, source = "#models/user") => `import User from "${source}";
export async function run(ids, db, active) { for (const id of ids) { ${body} } }`;

  it("reports a model known by its import or by the factory that made it", () => {
    expectFires(RULE, loop("out.push(await User.findOne({ id }));"));
    expectSilent(RULE, loop("out.push(await User.findOne({ id }));", "./widgets"));
    const made = (init: string) => `const User = ${init}; async function run(ids) { for (const id of ids) await User.findById(id); }`;
    expectFires(RULE, made('mongoose.model("User", schema)'));
    expectSilent(RULE, made("new Registry()"));
  });

  it("reports `.find` with a filter, not with a function", () => {
    expectFires(RULE, loop("await User.find({ managerId: id });"));
    expectSilent(RULE, loop("User.find((u) => u.id === id);"));
  });

  it("reports a write only when nobody reads its result", () => {
    expectFires(RULE, loop('await db.collection("users").updateOne({ id }, { $set: { active } });'));
    expectSilent(RULE, loop('const res = await db.collection("users").updateOne({ id }, { $set: { active } }); if (!res.modifiedCount) return;'));
  });

  it("is silent when the loop names the collection", () => {
    expectSilent(RULE, loop('await db.collection(id).updateOne({ key: "v" }, { $set: { active } });'));
  });

  it("leaves one-off scripts alone", () => {
    const code = loop("await User.updateOne({ id }, { $set: { active } });");
    expectSilent(RULE, code, { filePath: "/app/api/scripts/backfill_users.ts" });
    expectFires(RULE, code, { filePath: "/app/api/services/backfill_users.ts" });
  });
});

describe("require-fetch-timeout", () => {
  const RULE = "require-fetch-timeout";

  it("is silent when `fetch` is another function of that name", () => {
    const param = (type: string) => `async function load(id: string, fetch: ${type}) { return await fetch(id); }`;
    expectSilent(RULE, param("(id: string) => Promise<Billing>"));
    expectFires(RULE, param("(url: string) => Promise<Response>"));
    expectFires(RULE, param("typeof globalThis.fetch"));
    expectSilent(RULE, "const fetch = async (id) => cache.get(id); await fetch(id);");
    expectSilent(RULE, "const fetch = useCallback(async () => { await load(); }, []); await fetch();");
    expectSilent(RULE, "async function fetch(id) { return cache.get(id); } await fetch(id);");
  });

  it("still reports node-fetch, imported or behind the usual shim", () => {
    expectFires(RULE, 'import fetch from "node-fetch"; await fetch(url);');
    expectFires(RULE, 'const fetch = require("node-fetch"); await fetch(url);');
    expectFires(RULE, 'const fetch = (...args) => import("node-fetch").then(({ default: f }) => f(...args)); await fetch(url);');
  });

  it("reads options held in a const", () => {
    const code = (extra: string, body = "") => `async function send(url, data, signal) {
  const options = { method: "POST"${extra} };
  options.body = JSON.stringify(data);
  ${body}
  return fetch(url, options);
}`;
    expectFires(RULE, code(""));
    expectSilent(RULE, code(", signal: AbortSignal.timeout(5000)"));
    expectSilent(RULE, code(", ...defaults"));
    expectSilent(RULE, code("", "options.signal = signal;"));
    expectSilent(RULE, code("", "withTimeout(options);"));
    expectSilent(RULE, code("", 'options["sig" + "nal"] = signal;'));
  });

  it("allows a dispatcher that may have its own limits", () => {
    const code = (agent: string) => `const agent = ${agent}; await fetch(url, { dispatcher: agent });`;
    expectSilent(RULE, code("new Agent({ headersTimeout: 5000 })"));
    expectSilent(RULE, code("sharedAgent()"));
    expectFires(RULE, code("new Agent({ connect: { ca } })"));
  });
});

describe("no-unbounded-promise-all: a list filled a fixed number of times", () => {
  const code = (loop: string, push = "codes.push(code())") => `const COUNT = 10;
async function backup(users) {
  const codes = [];
  ${loop} { ${push}; }
  return Promise.all(codes.map((c) => bcrypt.hash(c, 10)));
}`;

  it("is silent only when the code fixes the count", () => {
    const RULE = "no-unbounded-promise-all";
    expectSilent(RULE, code("for (let i = 0; i < COUNT; i++)"));
    expectFires(RULE, code("for (let i = 0; i < users.length; i++)"));
    expectFires(RULE, code("for (const user of users)"));
    expectFires(RULE, code("for (let i = 0; i < COUNT; i++)", "codes.push(...users)"));
    expectFires(RULE, code("for (const user of users) for (let i = 0; i < COUNT; i++)"));
  });
});

describe("require-pagination-limit: a short list of owners", () => {
  const RULE = "require-pagination-limit";
  const code = (value: string) => `await prisma.membership.findMany({ where: { teamId: ${value} } });`;

  it("is silent when the owners are written out", () => {
    expectSilent(RULE, code("{ in: [orgId, teamId] }"));
    expectSilent(RULE, code("{ in: [teamId, ...(org ? [org.id] : [])] }"));
    expectFires(RULE, code("{ in: teamIds }"));
    expectFires(RULE, code("{ in: [teamId, ...otherIds] }"));
    expectFires(RULE, code("{ notIn: [orgId, teamId] }"));
  });

  it("takes `a ?? b` for one value", () => {
    expectSilent(RULE, code("teamId ?? -1"));
    expectFires(RULE, code("teamId ?? undefined"));
  });
});

describe("no-unbounded-module-cache: a helper only given literal keys", () => {
  const RULE = "no-unbounded-module-cache";
  const code = (use: string, exported = "") => `const store = new Map();
${exported}async function cached(key, load) { const v = await load(); store.set(key, v); return v; }
export const plans = () => cached("plans", loadPlans);
${use}`;

  it("is silent when every caller is here and names its key", () => {
    expectSilent(RULE, code('export const users = () => cached("users", loadUsers);'));
    expectFires(RULE, code("export const user = (id) => cached(id, loadUser);"));
    expectFires(RULE, code("export { cached };"));
    expectFires(RULE, code("", "export "));
  });
});

describe("no-missing-stream-error-handler: a file stream nobody listens to", () => {
  const RULE = "no-missing-stream-error-handler";
  const code = (source: string) => `function read(path, resolve, reject) {
  ${source}.pipe(csv()).on("data", add).on("end", resolve).on("error", reject);
}`;

  it("reports it even when the next stream has a handler", () => {
    expectFires(RULE, code("fs.createReadStream(path)"));
    expectSilent(RULE, code('fs.createReadStream(path).on("error", reject)'));
    expectFires(RULE, code('const rs = fs.createReadStream(path); rs'));
    expectSilent(RULE, code('const rs = fs.createReadStream(path); rs.on("error", reject); rs'));
    expectSilent(RULE, code('const rs = fs.createReadStream(path); watch(rs); rs'));
  });
});

describe("no-sync-io-reachable-from-handler leaves the handler itself to the other rule", () => {
  let dir = "";
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "nd-p24-perf-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", dependencies: { express: "4" } }));
    writeFileSync(
      join(dir, "src/app.js"),
      `const express = require("express");
const fs = require("fs");
const app = express();
function helper() { return fs.readFileSync("helper"); }
app.get("/r", (req, res) => {
  (() => { res.write(fs.readFileSync("inline")); })();
  res.end(helper());
});
`,
    );
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("gives each line one finding", async () => {
    const { findings } = await scanProject({ rootDirectory: dir });
    const lines = (rule: string) => findings.filter((f) => f.diagnostic === rule).map((f) => f.line);
    assert.deepEqual(lines("no-sync-io-reachable-from-handler"), [4]);
    assert.deepEqual(lines("no-sync-io-in-request-path"), [6]);
  });
});
