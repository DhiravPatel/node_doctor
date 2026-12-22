/**
 * Corpus-measured false positives in four warning and secret rules, each paired
 * with the nearest real defect, which must keep firing.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-unbounded-promise-all: only elements that start async work", () => {
  const R = "no-unbounded-promise-all";
  test("silent when every element settles synchronously", () => {
    expectSilent(R, `async function f(rows, out) { await Promise.all(rows.map((r) => { if (out[r.id]) out[r.id].a = parse(r.a); })); }`);
    expectSilent(R, `async function f(users) { return Promise.all(users.map(async (u) => ({ id: u.id, name: format(u.name) }))); }`);
    expectSilent(R, `async function f(ps) { return Promise.all(ps.map(async (p) => { const s = svc.migrate(p); return { id: p.id, s }; })); }`);
  });
  test("fires when an element awaits, returns a call, or starts one", () => {
    expectFires(R, `async function f(ids) { return Promise.all(ids.map((id) => fetch("/u/" + id))); }`);
    expectFires(R, `async function f(ids) { return Promise.all(ids.map(async (id) => { const u = await db.find(id); return u; })); }`);
    expectFires(R, `async function f(subs) { await Promise.all(subs.map(async (s) => { sendWebhook(s.url); })); }`);
    expectFires(R, `async function f(ids) { return Promise.all(ids.map((id) => (cached[id] ? cached[id] : load(id)))); }`);
  });
});

describe("no-unbounded-module-cache: a closed key space cannot grow", () => {
  const R = "no-unbounded-module-cache";
  const writes = (decl: string, key = "k") => `${decl}\nexport function put(${key}, v) { cache.set(${key}, v); }`;
  test("silent for literal, enum, alias and constructor keys", () => {
    expectSilent(R, writes(`const cache = new Map<"a" | "b", string>();`));
    expectSilent(R, writes(`type Name = "welcome" | "reset";\nconst cache = new Map<Name, string>();`));
    expectSilent(R, writes(`enum Kind { A, B }\nconst cache = new Map<Kind, string>();`));
    expectSilent(R, writes(`const cache: Map<Class, object> = new Map();`));
    expectSilent(R, `const cache = new Map();\nexport function get() { if (!cache.has("cfg")) cache.set("cfg", load()); return cache.get("cfg"); }`);
  });
  test("fires for an open key space", () => {
    expectFires(R, writes(`const cache = new Map<string, string>();`));
    expectFires(R, writes(`import type { Name } from "./names";\nconst cache = new Map<Name, string>();`));
    expectFires(R, writes(`type Name = string | "reset";\nconst cache = new Map<Name, string>();`));
    expectFires(R, `const cache = new Map();\nexport function put(id, v) { cache.set("u:" + id, v); }`);
  });
});

describe("no-hardcoded-secret-literal: placeholders and names", () => {
  const R = "no-hardcoded-secret-literal";
  const realPem = `-----BEGIN PRIVATE KEY-----\\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7".repeat(4)}\\n-----END PRIVATE KEY-----\\n`;
  test("silent on elided keys, sentinels, suffixes and type names", () => {
    expectSilent(R, `const c = { private_key: "-----BEGIN PRIVATE KEY-----\\nMIIE....\\n-----END PRIVATE KEY-----\\n" };`);
    expectSilent(R, `const c = { private_key: "-----BEGIN PRIVATE KEY-----\\nXIYEvQIBADANBg<...>0IhA7TMoGYPQc=\\n-----END PRIVATE KEY-----\\n" };`);
    expectSilent(R, `const c = { clientSecret: "__n8n_EMPTY_VALUE_7b1af746-3729-4c60-9b9b-e08eb29e58da" };`);
    expectSilent(R, `const PREVIEW_TOKEN = "-preview";`);
    expectSilent(R, `const c = { API_KEY_SCOPES: "feat:apiKeyScopes" };`);
    expectSilent(R, `export const AZURE_SEARCH_CREDENTIALS = "azureAiSearchApi";`);
  });
  test("fires on real key material and word passwords", () => {
    expectFires(R, `const c = { private_key: "${realPem}" };`);
    expectFires(R, `const c = { clientSecret: "__n8n_7b1af746-3729-4c60-9b9b-e08eb29e58da" };`);
    expectFires(R, `const ADMIN_PASSWORD = "mySecretWord";`);
    expectFires(R, `const API_KEY = "a0231fed5fe9495d49c780717006aa8422f15d49";`);
  });
});

describe("no-query-in-loop: a list fixed by the code", () => {
  const R = "no-query-in-loop";
  const loop = (head: string) => `async function f(o) { for (${head}) { await db.order.update({ where: { id: o.id }, data: {} }); } }`;
  test("silent for literal lists, constant keys and small counts", () => {
    expectSilent(R, loop(`const field of ["extra", "start", "end"]`));
    expectSilent(R, `const INTERVALS = [15, 60, 1440];\n` + loop(`const m of INTERVALS`));
    expectSilent(R, `const ROLES = { admin: 1, owner: 2 };\n` + loop(`const r of Object.keys(ROLES)`));
    expectSilent(R, `const ROLES = { admin: 1, owner: 2 };\n` + loop(`const r in ROLES`));
    expectSilent(R, loop(`let i = 0; i < 2; i++`).replace("o.id", "i"));
  });
  test("fires when the list comes from data, or can grow", () => {
    expectFires(R, loop(`const item of o.items`));
    expectFires(R, `const IDS = [1, 2];\nexport const add = (x) => IDS.push(x);\n` + loop(`const id of IDS`));
    expectFires(R, loop(`const field of ["a", ...o.extra]`));
    expectFires(R, `const ROLES = { admin: 1, ...extra };\n` + loop(`const r of Object.keys(ROLES)`));
    expectFires(R, loop(`let i = 0; i < 500; i++`).replace("o.id", "i"));
    expectFires(R, loop(`let i = 0; i < o.items.length; i++`).replace("o.id", "o.items[i].id"));
  });
});

describe("no-dead-async: hosts that read the async keyword", () => {
  const R = "no-dead-async";
  test("silent for a Fastify plugin and a VS Code activate", () => {
    expectSilent(R, `export async function routes(fastify) { fastify.get("/", handler); }`);
    expectSilent(R, `export async function routes(app: FastifyInstance) { app.get("/", handler); }`);
    expectSilent(R, `export async function activate(context: vscode.ExtensionContext): Promise<void> { context.subscriptions.push(x); }`);
  });
  test("fires for an ordinary function with the same body", () => {
    expectFires(R, `export async function routes(app) { app.get("/", handler); }`);
    expectFires(R, `export async function activate(context: Options) { context.subscriptions.push(x); }`);
  });
});

describe("text secret rules: key IDs, names and test fixtures", async () => {
  const { runTextScan } = await import("../../src/core/text-scan.ts");
  const { ALL_TEXT_DIAGNOSTICS } = await import("../../src/diagnostics/text-diagnostics.ts");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");

  /** Commit the files (the env rule reads tracked files only) and scan. */
  const scan = async (files: Record<string, string>): Promise<string[]> => {
    const root = await mkdtemp(join(tmpdir(), "nd-text-"));
    try {
      for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["add", "-A"], { cwd: root });
      const found = await runTextScan(root, { textDiagnostics: ALL_TEXT_DIAGNOSTICS });
      return found.map((f) => `${f.diagnostic}:${f.line}`).sort();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  const KEY = "AKIAR4X3VE4ZALQYFEMT";

  test("a presigned URL's key ID is silent; a bare key on the same line still fires", async () => {
    const url = `https://b.s3.amazonaws.com/o?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${KEY}%2F20250916%2Fus-east-1`;
    assert.deepEqual(await scan({ "seed.json": `{\n  "u": "${url}"\n}\n` }), []);
    assert.deepEqual(await scan({ "seed.json": `{\n  "u": "${url}", "k": "${KEY}"\n}\n` }), ["no-secret-in-config-file:2"]);
  });

  test("env files: header names and .env.test fixtures are silent, real values fire", async () => {
    const env = "SYNC_HEADER_NAME=calcom-credential-sync-secret\nMETA_ACCESS_TOKEN=test-meta-token\nCRON_API_KEY=0cc0e6c35519bba620c9360cfe3e68d0\n";
    assert.deepEqual(await scan({ ".env.test": env }), ["no-committed-env-secret:3"]);
    assert.deepEqual(await scan({ ".env": env }), ["no-committed-env-secret:2", "no-committed-env-secret:3"]);
  });
});
