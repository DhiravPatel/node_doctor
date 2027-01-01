import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-query-in-loop: rows read with a small limit of their own", () => {
  const RULE = "no-query-in-loop";
  const loop = (query: string, more = ""): string =>
    `class S { static readonly MAX = 20; static MOVES = 20; async run(req: any, size: number) { const rows = await Lead.${query}; for (const r of rows) { const c = await prisma.call.findFirst({ where: { leadId: r.id } }); use(c); } ${more} } }`;

  test("are a fixed few", () => {
    expectSilent(RULE, loop("find({ x: 1 }).sort({ a: 1 }).limit(20).lean().exec()"));
    expectSilent(RULE, loop("find({ x: 1 }).limit(S.MAX).lean()"));
    expectSilent(RULE, loop("findMany({ where: { x: 1 }, take: 10 })"));
  });

  test("unless the limit is large, unknown, or can change", () => {
    expectFires(RULE, loop("find({ x: 1 }).limit(500).lean()"));
    expectFires(RULE, loop("find({ x: 1 }).limit(size).lean()"));
    expectFires(RULE, loop("find({ x: 1 }).limit(S.MOVES).lean()"));
    expectFires(RULE, loop("findMany({ where: { x: 1 }, take: Number(req.query.take) })"));
  });

  test("or they are read again for each of many", () => {
    expectFires(
      RULE,
      "async function f() { const users = await prisma.user.findMany(); for (const u of users) { const rows = await Lead.find({ u: u.id }).limit(5); for (const r of rows) { const c = await prisma.call.findFirst({ where: { leadId: r.id } }); use(c); } } }",
    );
  });
});

describe("require-fetch-timeout: a request nobody waits for", () => {
  const RULE = "require-fetch-timeout";
  test("whose failure is dropped as well", () => {
    expectSilent(RULE, "export function notify(url, body) { fetch(url, { method: 'POST', body }).catch(() => {}); }");
    expectSilent(RULE, "export function notify(url) { void fetch(url).catch(() => {}); }");
  });
  test("is not one that is awaited, returned, or does something afterwards", () => {
    expectFires(RULE, "export async function load(url) { await fetch(url, { method: 'POST' }).catch(() => {}); }");
    expectFires(RULE, "export const load = (url) => fetch(url, { method: 'POST' }).catch(() => {});");
    expectFires(RULE, "export function load(url) { fetch(url, { method: 'POST' }).then(done).catch(() => {}); }");
    expectFires(RULE, "export function load(url) { fetch(url, { method: 'POST' }).catch((e) => { report(e); }); }");
  });
});

describe("a secret in code that nothing calls", () => {
  test("is not logged by it, but stands in the source all the same", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-p30-"));
    try {
      const files: Record<string, string> = {
        "package.json": JSON.stringify({ name: "app", private: true, dependencies: { express: "4" } }),
        "src/app.js": `const express = require("express"); const { live } = require("./mail"); const app = express(); app.get("/a", (req, res) => { live(req.body.password); res.json({}); });`,
        "src/mail.js": `exports.live = (password) => { console.log("live", password); };\nexports.forgottenReport = (password) => {\n  console.log("old", password);\n  const apiSecret = "${"q7Zt0Vb3Lk9Xw2Rf6Ny1" + "Hc8Md5Pg4Sj0"}";\n  return apiSecret;\n};`,
      };
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), text);
      }
      const { findings } = await scanProject({ rootDirectory: dir });
      const label = (rule: string): (string | undefined)[] => findings.filter((f) => f.diagnostic === rule).map((f) => f.uncalled);
      assert.deepEqual(label("no-sensitive-data-in-logs"), [undefined, "forgottenReport"]);
      assert.deepEqual(label("no-hardcoded-secret-literal"), [undefined]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
