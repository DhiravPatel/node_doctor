/** Precision pairs measured on the corpus: each silent case was a real finding on correct code. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

describe("no-hardcoded-secret-literal: encryption and HMAC keys", () => {
  const R = "no-hardcoded-secret-literal";
  const C = `import crypto from "node:crypto"; `;
  test("fires on a key written in source, through the steps that only reshape it", () => {
    expectFires(R, `${C}const key = Buffer.from("not a real key, 32 bytes long....", "utf8"); crypto.createCipheriv("aes-256-cbc", key, iv);`);
    expectFires(R, `${C}crypto.createDecipheriv("aes-256-gcm", crypto.scryptSync("password", salt, 32), iv);`);
    expectFires(R, `${C}const key = crypto.createHash("sha256").update("my key").digest(); crypto.createCipheriv("aes-256-cbc", key, iv);`);
    expectFires(R, `${C}crypto.createHmac("sha256", "secret").update(body).digest("hex");`);
    expectFires(R, `${C}crypto.createHmac("sha256", process.env.WEBHOOK_SECRET || "secret").update(body).digest("hex");`);
  });
  test("reports a key shared by encrypt and decrypt once", () => {
    const code = `${C}const K = "0123"; export const e = (iv) => crypto.createCipheriv("aes", K, iv); export const d = (iv) => crypto.createDecipheriv("aes", K, iv);`;
    assert.equal(findingsFor(R, code).length, 1);
  });
  test("silent on a key from elsewhere, a protocol constant, and a spec", () => {
    expectSilent(R, `${C}const key = Buffer.from(process.env.KEY, "hex"); crypto.createCipheriv("aes-256-cbc", key, iv);`);
    expectSilent(R, `${C}crypto.createCipheriv("aes-256-gcm", crypto.scryptSync(process.env.APP_KEY, "salt", 32), iv);`);
    expectSilent(R, `${C}const key = crypto.randomBytes(32); crypto.createCipheriv("aes-256-cbc", key, iv);`);
    expectSilent(R, `${C}crypto.createHmac("sha256", "WebAppData").update(botToken).digest();`);
    expectSilent(R, `${C}crypto.createHmac("sha256", secret).update("fixed message").digest();`);
    expectSilent(R, `${C}crypto.createHmac("sha256", "secret").update(body).digest();`, { filePath: "tests/webhook.spec.ts" });
  });
});

describe("no-async-array-callback: nothing left pending", () => {
  const R = "no-async-array-callback";
  test("silent when the callback never awaits", () => {
    expectSilent(R, `routes.forEach(async ([method, path]) => { test(path, async () => { await call(method, path); }); });`);
    expectSilent(R, `items.forEach(async (n) => { if (!n) return; setTimeout(() => show(n), 5); });`);
  });
  test("fires when it awaits, returns a promise, or is a predicate", () => {
    expectFires(R, `items.forEach(async (n) => { await save(n); });`);
    expectFires(R, `items.forEach(async (n) => { for await (const x of n) use(x); });`);
    expectFires(R, `cleanups.forEach(async (fn) => fn());`);
    expectFires(R, `items.forEach(async (n) => { return save(n); });`);
    expectFires(R, `const a = items.filter(async (n) => { return true; });`);
  });
});

describe("require-fetch-timeout: a spread may bring the signal", () => {
  const R = "require-fetch-timeout";
  test("silent when the spread is opaque or shows a signal", () => {
    expectSilent(R, `export const go = (input, init) => fetch(input, { ...init, dispatcher });`);
    expectSilent(R, `fetch(url, { method: "POST", ...(ms && { signal: AbortSignal.timeout(ms) }) });`);
  });
  test("fires when every spread key is visible and none is a signal", () => {
    expectFires(R, `fetch(url, { method: "POST", ...(body && { body }) });`);
    expectFires(R, `fetch(url, { headers: { ...common } });`);
  });
  test("a wrapper is judged only when every caller is in the file", () => {
    const body = `(url, options) { return fetch(url, { ...options, headers }); }`;
    expectFires(R, `async function call${body} call("https://a.b", { method: "POST" });`);
    expectFires(R, `class A { private async call${body} go() { return this.call("https://a.b", {}); } }`);
    expectSilent(R, `export async function call${body} call("https://a.b", {});`);
    expectSilent(R, `async function call${body} module.exports = { call };`);
    expectSilent(R, `class A { async call${body} }`);
    expectSilent(R, `async function call${body} call("https://a.b", { signal });`);
  });
});

describe("express-missing-return-after-response: work after the response", () => {
  const R = "express-missing-return-after-response";
  test("silent when an open response is finished and then logged", () => {
    expectSilent(R, `async function h(req, res) { if (!res.headersSent) { res.json({ error: "x" }); } await log(req.url); }`);
  });
  test("fires when a second answer follows, or the guard is a refusal", () => {
    expectFires(R, `async function h(req, res) { if (!res.headersSent) { res.json({ error: "x" }); } await log(); res.end(); }`);
    expectFires(R, `async function h(req, res) { if (!req.body.id) { res.status(400).json({}); } await create(req.body); }`);
  });
});

describe("no-dirname-in-esm: zx", () => {
  const R = "no-dirname-in-esm";
  const at = { filePath: "scripts/run.mjs" };
  test("silent under a zx shebang, fires under node's", () => {
    expectSilent(R, `#!/usr/bin/env zx\nconst dir = path.join(__dirname, "x");`, at);
    expectFires(R, `#!/usr/bin/env node\nconst dir = path.join(__dirname, "x");`, at);
  });
});

describe("no-prototype-pollution: keys that cannot spell __proto__", () => {
  const R = "no-prototype-pollution";
  const h = (body: string): string => `app.post("/", (req, res) => { const d = req.body; ${body} });`;
  test("silent on a fixed prefix, suffix or upper-casing", () => {
    expectSilent(R, h(`let id = d.id + "i"; out[id].n = d.n;`));
    expectSilent(R, h(`out["order_" + d.id].n = d.n;`));
    expectSilent(R, h(`out[\`\${d.id}-row\`].n = d.n;`));
    expectSilent(R, h(`out[d.id.toUpperCase()].n = d.n;`));
  });
  test("fires when the pieces could still add up to it", () => {
    expectFires(R, h(`out[d.id].n = d.n;`));
    expectFires(R, h(`out["__" + d.id].n = d.n;`));
    expectFires(R, h(`out[d.id + "__"].n = d.n;`));
    expectFires(R, h(`out[d.a + d.b].n = d.n;`));
    expectFires(R, h(`let id = d.id + "i"; id = d.raw; out[id].n = d.n;`));
    expectFires(R, h(`out[d.id.toLowerCase()].n = d.n;`));
  });
});

describe("no-missing-catch-on-async-iife: a script's exit code", () => {
  const R = "no-missing-catch-on-async-iife";
  const at = { filePath: "scripts/build-schema.ts" };
  test("silent at the top of a script, fires inside a function and in a server", () => {
    expectSilent(R, `(async () => { await build(); })();`, at);
    expectFires(R, `export function onChange() { (async () => { await build(); })(); }`, at);
    expectFires(R, `(async () => { await connect(); })();`, { filePath: "src/db.ts" });
  });
});
