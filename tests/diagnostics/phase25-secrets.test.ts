/**
 * Phase 25: secrets, tokens and raw errors. Every silent case is paired with one that
 * differs only in the fact the rule is supposed to judge. No value here is real, and the
 * ones that look like a provider's are joined at run time, so a secret scanner has
 * nothing to find in this file.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectionUrlWithPassword } from "../../src/core/secret-patterns.ts";
import { scanProject } from "../../src/core/scan.ts";
import type { TextDiagnostic, TextScanContext } from "../../src/core/text-scan.ts";
import { noCommittedPrivateKey } from "../../src/diagnostics/secrets/no-committed-private-key.ts";
import { noSecretInConfigFile } from "../../src/diagnostics/secrets/no-secret-in-config-file.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

/** Made up. Letters and digits in no order, so it looks generated. */
const RANDOM_24 = ["IRry4kLm9Qw", "ZxVb2Ns8Tc5eH"].join("");
const PASSWORD = ["Xk29vLm", "Q7rTz"].join("");
const META = "E" + "AA" + "Gm0PX4ZCpsBAKr7".repeat(8);
const jwt = (claims: object): string =>
  [{ alg: "HS256", typ: "JWT" }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".") + "." + "k3Jx9_Qw".repeat(5);
const atlas = (scheme: string, host: string, password = PASSWORD): string => `${scheme}://appuser:${password}@${host}/prod`;

describe("no-error-leak-to-client: the raw error as one field of the reply", () => {
  const RULE = "no-error-leak-to-client";
  const handler = (tryBody: string, reply: string, param = "e", top = "") =>
    `import axios from "axios";\n${top}\nexport const h = async (req, res) => { try { ${tryBody} } catch (${param}) { ${reply} } };`;

  it("is an error when the try sends a request with axios, whose error holds that request", () => {
    for (const call of [
      "const r = await axios.get(url, { headers: { Authorization: key } }); res.json(r.data);",
      "await axios(url);",
      "await axios.request({ url });",
      "await Promise.all(ids.map(async (id) => { await axios.get(url + id); }));",
      "await Promise.all(ids.map((id) => axios.get(url + id)));",
      "const pending = axios.get(url); await pending;",
    ]) {
      const [found] = expectFires(RULE, handler(call, `res.status(500).json({ message: "failed", error: e });`));
      assert.equal(found!.severity, "error", call);
      assert.match(found!.message, /`axios`/);
    }
  });

  it("is a warning when no HTTP client is called, with a message about driver fields", () => {
    const [found] = expectFires(RULE, handler("await User.find();", "res.status(500).json({ error: e });"));
    assert.equal(found!.severity, "warn");
    assert.match(found!.message, /keyValue/);
    assert.doesNotMatch(found!.message, /path/);
  });

  it("follows a client made from axios, a field that holds one, and other libraries", () => {
    const reply = "return res.json({ error: e });";
    const severity = (code: string): string => expectFires(RULE, code)[0]!.severity;
    assert.equal(severity(handler("await api.post(url, body);", reply, "e", `const api = axios.create({ baseURL });`)), "error");
    assert.equal(severity(handler("await api.post(url, body);", reply, "e", `const api = createClient({ baseURL });`)), "warn");
    assert.equal(severity(handler("await superagent.post(url).send(body);", reply, "e", `import superagent from "superagent";`)), "error");
    assert.equal(severity(handler("await got(url).json();", reply, "e", `import got from "got";`)), "error");
    const service = (init: string) => `import axios from "axios"; class C { http = ${init}; async h(req, res) { try { await this.http.get(url); } catch (e) { res.json({ e }); } } }`;
    assert.equal(severity(service("axios.create()")), "error");
    assert.equal(severity(service("new Cache()")), "warn");
    assert.equal(severity(`const axios = require("axios"); async function h(req, res) { try { await axios.post(url); } catch (e) { res.json({ e }); } }`), "error");
  });

  it("asks whether the client's error can arrive in this catch", () => {
    const reply = "res.json({ error: e });";
    const severity = (body: string): string => expectFires(RULE, handler(body, reply))[0]!.severity;
    assert.equal(severity("try { await axios.get(url); } catch (inner) { if (inner.code === 1) return; throw inner; }"), "error");
    assert.equal(severity(`try { await axios.get(url); } catch (inner) { throw new Error("upstream"); }`), "warn");
    assert.equal(severity("try { await axios.get(url); } catch (inner) { log(inner); }"), "warn");
    assert.equal(severity("await axios.get(url).catch(() => null);"), "warn");
    assert.equal(severity("axios.post(url, event);"), "warn");
    assert.equal(severity("return axios.get(url);"), "warn");
    assert.equal(severity("return await axios.get(url);"), "error");
    assert.equal(severity("await Promise.allSettled([axios.get(url)]);"), "warn");
    assert.equal(severity("await save(); if (axios.isAxiosError(x)) return;"), "warn");
    assert.equal(severity("queue.onDrain(async () => { await axios.get(url); });"), "warn");
  });

  it("knows the AdonisJS reply methods, for the field, the whole error and the stack", () => {
    const adonis = (reply: string) => `export default class C { async x({ response }) { try { await work(); } catch (error) { ${reply} } } }`;
    expectFires(RULE, adonis(`return response.internalServerError({ message: "failed", error });`));
    expectFires(RULE, adonis("return response.badRequest({ status: 'error', error: error });"));
    expectFires(RULE, adonis("return response.internalServerError(error);"));
    assert.equal(expectFires(RULE, adonis("return response.badRequest({ error: error.stack });"))[0]!.severity, "error");
    expectSilent(RULE, adonis("return response.badRequest({ error: error.message });"));
    expectFires(RULE, `class C { async x(ctx) { try { await work(); } catch (error) { ctx.response.status(500).json({ error }); } } }`);
    // `ok` and `created` are ordinary names: they count on `response` only.
    expectSilent(RULE, adonis("return reply.created({ error });"));
  });

  it("reports the line of the field, once for each reply", () => {
    const found = findingsFor(RULE, handler("await work();", `if (a) return res.status(400).json({\n ok: false,\n error: e });\n res.status(500).json({ error: e });`));
    assert.deepEqual(found.map((f) => f.line), [5, 6]);
  });

  it("sees through a cast and JSON.stringify", () => {
    expectFires(RULE, handler("await work();", "res.end(JSON.stringify({ error: e }));"));
    expectFires(RULE, handler("await work();", "res.json({ error: e as any });"));
    expectFires(RULE, handler("await work();", "res.json({ stack: (e as Error).stack });"));
    expectSilent(RULE, handler("await work();", "res.end(JSON.stringify({ error: String(e) }));"));
  });

  it("is silent when only part of the error is sent", () => {
    for (const reply of [
      "res.json({ error: e.message });",
      "res.json({ error: e.message ?? e });",
      "res.json({ error: e instanceof Error ? e.message : e });",
      "res.json({ error: e.response?.data });",
      "res.json({ error: format(e) });",
      "log({ error: e });",
    ]) expectSilent(RULE, handler("await axios.get(url);", reply));
  });

  it("is silent on a field taken out of the error", () => {
    expectSilent(RULE, handler("await work();", "res.status(httpStatusCode).json({ message });", "{ message, httpStatusCode }"));
    expectFires(RULE, handler("await work();", "res.status(500).json({ message });", "message"));
  });

  it("asks which variable this is, not what it is called", () => {
    expectSilent(RULE, `function a() { try { work(); } catch (error) { log(error); } }\nfunction b(req, res) { const error = check(req.body); if (error) return res.json({ error }); }`);
    expectSilent(RULE, `function a() { try { work(); } catch (error) { log(error); } }\nfunction b(req, res) { const error = check(req.body); if (error) return res.json(error); }`);
  });

  it("is silent when the caught value is an object written to be sent", () => {
    const helper = (rejected: string) => `function ask(x) { return new Promise((resolve, reject) => { if (x) resolve(1); else reject(${rejected}); }); }`;
    const own = "{ status: false, message: 'No response' }";
    expectSilent(RULE, handler("await ask(1);", "res.send({ status: false, message: e });", "e", helper(own)));
    expectFires(RULE, handler("await ask(1);", "res.send({ status: false, message: e });", "e", helper("new Error('No response')")));
    expectSilent(RULE, handler(`if (!x) throw ${own}; await work();`, "res.status(400).json({ error: e });"));
    expectFires(RULE, handler(`if (!x) throw new Error("x"); await work();`, "res.status(400).json({ error: e });"));
    expectSilent(RULE, `class C { async ask() { throw ${own}; } async h(req, res) { try { await this.ask(); } catch (e) { res.json({ e }); } } }`);
    // The request of the axios call beside it is still sent.
    assert.equal(expectFires(RULE, handler("await ask(1); await axios.get(url);", "res.send({ message: e });", "e", helper(own)))[0]!.severity, "error");
  });
});

describe("no-hardcoded-secret-literal: the secret inside the check", () => {
  const RULE = "no-hardcoded-secret-literal";
  const cron = (read: string, test: string) => `export default class C { async cron({ request, response }: any) { ${read} ${test} } }`;

  it("reports a request token compared with generated text", () => {
    const [found] = expectFires(RULE, cron(`const token = request.header("x-cron-token");`, `if (!token || token !== "${RANDOM_24}") return response.unauthorized();`));
    assert.match(found!.message, /`token`/);
    assert.doesNotMatch(found!.message, new RegExp(RANDOM_24));
    expectFires(RULE, `app.post("/x", (req, res) => { if (req.query.token !== "${RANDOM_24}") return res.sendStatus(401); });`);
    expectFires(RULE, `app.post("/x", (req, res) => { if ("${RANDOM_24}" === req.headers["x-api-key"]) run(); });`);
    expectFires(RULE, cron("", `if (request.input("cronToken") !== "${RANDOM_24}") throw new Error("no");`));
  });

  it("is silent when the other side is configuration or a stored row", () => {
    expectSilent(RULE, `if (env.IS_PRODUCTION && env.JWT_SECRET === "${RANDOM_24}") throw new Error("change the default");`);
    expectSilent(RULE, `if (process.env.JWT_SECRET === "${RANDOM_24}") warn("default secret");`);
    expectSilent(RULE, cron("const user = await User.find(request.input('id'));", `if (user.token === "${RANDOM_24}") return response.ok();`));
    expectSilent(RULE, `function f(credentialType) { return credentialType === "discordOAuth2Api"; }`);
  });

  it("is silent on ordinary words and on a name that is no secret", () => {
    for (const text of ["undefined", "accessToken", "verification_token_expired", "your-token-goes-here-123"]) {
      expectSilent(RULE, `app.get("/x", (req, res) => { if (req.query.token === "${text}") res.end(); });`);
    }
    expectSilent(RULE, `app.get("/x", (req, res) => { if (req.query.id === "65f1c0a9d2b34e7788990011") res.end(); });`);
    expectSilent(RULE, `app.get("/x", (req, res) => { if (req.query.tokenId === "${RANDOM_24}") res.end(); });`);
  });

  it("is silent when a known value is banned, and in a test", () => {
    const check = (op: string) => `app.post("/x", (req, res) => { if (req.body.token ${op} "${RANDOM_24}") throw new Error("no"); });`;
    expectSilent(RULE, check("==="));
    expectFires(RULE, check("!=="));
    expectSilent(RULE, check("!=="), { filePath: "tests/cron.test.ts" });
  });

  it("reads a camelCase name that ends in the secret word", () => {
    const [found] = expectFires(RULE, `const expectedToken = "${RANDOM_24}";`);
    assert.match(found!.message, /expectedToken/);
    expectFires(RULE, `const cfg = { smtpPassword: "${RANDOM_24}" };`);
    expectSilent(RULE, `const expectedToken = "someWordsOnlyWithoutDigits";`);
    expectSilent(RULE, `const expectedTokenPath = "${RANDOM_24}";`);
    expectSilent(RULE, `const nextPageToken = "${RANDOM_24}";`);
    expectSilent(RULE, `const expectedToken = "${jwt({ sub: "u1" })}";`);
    expectSilent(RULE, `const expectedToken = "${RANDOM_24}";`, { filePath: "tests/cron.test.ts" });
  });

  it("reports a quoted Meta token under any name", () => {
    expectFires(RULE, `send({ to: phone, auth: "${META}" });`);
    expectSilent(RULE, `send({ to: phone, auth: "${META.slice(0, 40)}" });`);
  });
});

describe("no-hardcoded-secret-literal: a connection URL with its password", () => {
  const RULE = "no-hardcoded-secret-literal";
  const real = atlas("mongodb+srv", "cluster0.ab1cd.mongodb.net");

  it("reports the URL wherever it is written", () => {
    const [found] = expectFires(RULE, `await mongoose.connect("${real}");`);
    assert.doesNotMatch(found!.message, new RegExp(PASSWORD));
    expectFires(RULE, `const MONGO_URI = process.env.MONGO_URI || "${real}";`);
    expectFires(RULE, `const pool = new Pool({ connectionString: "${atlas("postgres", "db.acme.io:5432")}" });`);
    expectFires(RULE, "const url = `" + atlas("postgres", "db.acme.io") + "/${name}`;");
  });

  it("is silent when the password or the host is filled in later", () => {
    expectSilent(RULE, "const url = `mongodb+srv://app:${password}@cluster0.ab1cd.mongodb.net/prod`;");
    expectSilent(RULE, "const url = `postgres://app:" + PASSWORD + "@db.${region}.acme.io/prod`;");
  });

  it("is silent on a sample shown to people and in a test", () => {
    expectSilent(RULE, `const el = <input placeholder="${real}" />;`, { filePath: "Form.tsx" });
    expectSilent(RULE, `const EXAMPLES = ["${real}"];`);
    expectSilent(RULE, `connect("${real}");`, { filePath: "tests/db.test.ts" });
  });

  it("asks for a password that looks real and a host others can reach", () => {
    assert.equal(connectionUrlWithPassword(real), 0);
    assert.equal(connectionUrlWithPassword(`url: ${real}`), 5);
    for (const password of ["password1", "Password123", "secret12345", "<PASSWORD1>", "${DB_PASS1}", "changeme1", "lettersonly", "short1"]) {
      assert.equal(connectionUrlWithPassword(atlas("mysql", "db.acme.io", password)), -1, password);
    }
    for (const host of [
      "localhost", "localhost:5432", "db", "postgres:5432", "db.example.com", "db.internal", "host.docker.internal", "db.svc.cluster.local",
      "db.test", "db.invalid", "10.0.0.5", "127.0.0.1", "192.168.1.4", "172.20.0.2", "your-host.com", "cluster0.xxxxx.mongodb.net",
    ]) assert.equal(connectionUrlWithPassword(atlas("postgresql", host)), -1, host);
    assert.equal(connectionUrlWithPassword(atlas("https", "acme.io")), -1);
    assert.equal(connectionUrlWithPassword(atlas("amqps", "mq.acme.io")), 0);
    assert.equal(connectionUrlWithPassword(atlas("mysql", "172.40.0.2")), 0);
  });
});

/** Run one text diagnostic on made-up content. */
const scanText = (diag: TextDiagnostic, normalizedFilePath: string, content: string): number[] => {
  const lines: number[] = [];
  diag.scan({ filePath: `/x/${normalizedFilePath}`, normalizedFilePath, content, committed: true, report: (f) => lines.push(f.line) } as TextScanContext);
  return lines;
};

describe("no-secret-in-config-file: tokens in data files", () => {
  const scan = (path: string, content: string) => scanText(noSecretInConfigFile, path, content);
  const rows = (key: string, value: string, times = 1) => `[\n${Array.from({ length: times }, () => `  { "${key}": "${value}" }`).join(",\n")}\n]`;

  it("reports a quoted Meta token once per file", () => {
    assert.deepEqual(scan("seeders/pages.json", rows("page_access_token", META, 7)), [2]);
    assert.deepEqual(scan("config.yml", `token: '${META}'\n`), [1]);
  });

  it("is silent on the same letters inside base64, in a test and in a short value", () => {
    assert.deepEqual(scan("icons.json", `{ "svg": "data:image/png;base64,${META}" }`), []);
    assert.deepEqual(scan("icons.json", `{ "svg": "${META}+/abc=" }`), []);
    assert.deepEqual(scan("tests/fixtures/pages.json", rows("page_access_token", META)), []);
    assert.deepEqual(scan("pages.json", rows("page_access_token", META.slice(0, 60))), []);
  });

  it("reports a JWT under a token's name", () => {
    const token = jwt({ userId: "42", iat: 1 });
    assert.deepEqual(scan("seeders/projects.json", rows("token", token, 3)), [2]);
    assert.deepEqual(scan("seeders/projects.json", rows("wa_access_token", token)), [2]);
    assert.deepEqual(scan("seeders/projects.json", rows("user_id", token)), []);
    assert.deepEqual(scan("seeders/projects.json", rows("token", "eyJhbGciOiJI.eyJzdWIiOiIx....abc")), []);
  });

  it("is silent on a JWT that is public or a sample", () => {
    assert.deepEqual(scan("supabase.json", rows("token", jwt({ iss: "supabase", role: "anon" }))), []);
    assert.deepEqual(scan("supabase.json", rows("token", jwt({ iss: "supabase", role: "service_role" }))), [2]);
    assert.deepEqual(scan("supabase.json", rows("anon_token", jwt({ iss: "x" }))), []);
    assert.deepEqual(scan("docs.json", rows("access_token", jwt({ sub: "1234567890", name: "John Doe" }))), []);
    const token = rows("access_token", jwt({ sub: "u_1" }));
    assert.deepEqual(scan("api.json", token), [2]);
    assert.deepEqual(scan("api.json", `{ "openapi": "3.0.0", "examples":\n${token} }`), []);
    assert.deepEqual(scan("openapi.json", token), []);
    assert.deepEqual(scan("test/fixtures/api.json", token), []);
  });

  it("reports a connection URL with its password, and not the one for a container next door", () => {
    assert.deepEqual(scan("values.yaml", `db:\n  url: ${atlas("postgres", "db.acme.io")}\n`), [2]);
    assert.deepEqual(scan("docker-compose.yml", `db:\n  url: ${atlas("postgres", "db:5432")}\n`), []);
    assert.deepEqual(scan("values.yaml", `db:\n  # url: ${atlas("postgres", "db.acme.io")}\n`), []);
    assert.deepEqual(scan("chart/templates/db.yaml", `db:\n  url: ${atlas("postgres", "db.acme.io")}\n`), [2]);
    assert.deepEqual(scan("config.example.yml", `db:\n  url: ${atlas("postgres", "db.acme.io")}\n`), []);
  });

  it("reads a JSON export up to a megabyte, and nothing else that long", () => {
    const pad = `"pad": "${"x ".repeat(150_000)}",\n`;
    const token = `"token": "${jwt({ userId: "42" })}"`;
    assert.deepEqual(scan("logs.json", `{ ${pad} ${token} }`), [2]);
    assert.deepEqual(scan("logs.yml", `{ ${pad} ${token} }`), []);
    assert.equal(noSecretInConfigFile.maxBytes, 1024 * 1024);
  });
});

describe("no-committed-private-key: a key saved as .txt", () => {
  const pem = `-----BEGIN RSA ${"PRIVATE"} KEY-----\n${"MIIEpAIBAAKCAQEAx7Qw\n".repeat(20)}-----END RSA ${"PRIVATE"} KEY-----\n`;
  const scan = (path: string, content: string) => scanText(noCommittedPrivateKey, path, content);

  it("reports a file that is a key and nothing else", () => {
    assert.deepEqual(scan("sftp.txt", pem), [1]);
    assert.deepEqual(scan("sftp.txt", `\n\n${pem}`), [3]);
  });

  it("is silent on notes about keys, an elided key, a certificate and a fixture", () => {
    assert.deepEqual(scan("notes.txt", `Paste the key like this:\n${pem}`), []);
    assert.deepEqual(scan("notes.txt", `-----BEGIN ${"PRIVATE"} KEY-----\nMIIE...\n-----END ${"PRIVATE"} KEY-----\n`), []);
    assert.deepEqual(scan("ca.txt", pem.replaceAll(`RSA ${"PRIVATE"} KEY`, "CERTIFICATE")), []);
    assert.deepEqual(scan("test/fixtures/key.txt", pem), []);
    // A `.pem` is judged as before, wherever the block starts.
    assert.deepEqual(scan("bundle.pem", `Bag Attributes\n${pem}`), [2]);
  });
});

describe("no-static-cipher-iv: an IV from the environment", () => {
  const RULE = "no-static-cipher-iv";
  const encrypt = (iv: string, before = "", call = "createCipheriv") =>
    `import crypto from "node:crypto"; import env from "#start/env";\nexport function seal(data, key) { ${before} return crypto.${call}("aes-256-cbc", key, ${iv}); }`;

  it("is a warning, directly, through Buffer.from and through a const", () => {
    for (const code of [
      encrypt("process.env.ENCRYPTION_IV"),
      encrypt(`process.env["IV"]!`),
      encrypt(`Buffer.from(env.get("IV"), "utf-8")`),
      encrypt("ivBuffer", `const iv = env.get("IV"); const ivBuffer = Buffer.from(iv, "utf-8");`),
    ]) {
      const [found] = expectFires(RULE, code);
      assert.equal(found!.severity, "warn");
      assert.match(found!.recommendation, /lookup key/);
      assert.match(found!.recommendation, /another company/);
    }
    assert.equal(expectFires(RULE, encrypt(`"1234567812345678"`))[0]!.severity, "error");
    assert.equal(expectFires(RULE, encrypt("Buffer.from(IV)", `const IV = "1234567812345678";`))[0]!.severity, "error");
  });

  it("is silent when a partner fixes the IV, or the name says nothing about one", () => {
    for (const name of ["PARTNER_IV", "HDFC_IV", "CCAVENUE_ENCRYPTION_IV", "CIPHER_SETTING"]) {
      expectSilent(RULE, encrypt(`Buffer.from(env.get("${name}"))`));
    }
    expectSilent(RULE, encrypt("Buffer.from(config.billing.encIv)"));
    expectSilent(RULE, encrypt("Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])"));
  });

  it("is silent on the decrypt side and on a random IV", () => {
    expectSilent(RULE, encrypt(`env.get("IV")`, "", "createDecipheriv"));
    expectSilent(RULE, encrypt("iv", "const iv = crypto.randomBytes(16);"));
    expectSilent(RULE, encrypt("iv", `let iv = env.get("IV"); iv = crypto.randomBytes(16);`));
  });
});

describe("a session name on something that is not a login", () => {
  const RANDOM = "no-math-random-for-token";
  const CLOCK = "no-predictable-security-token";
  const upload = (payload: string) =>
    `export async function upload(ids, url) { const sessionId = Math.floor(Math.random() * 1e9); for (let i = 0; i < ids.length; i++) await fetch(url, { method: "POST", body: JSON.stringify({ session: ${payload}, payload: ids[i] }) }); }`;

  it("is silent when the value numbers the parts of an upload or labels a chat", () => {
    expectSilent(RANDOM, upload("{ session_id: sessionId, batch_seq: i + 1 }"));
    expectFires(RANDOM, upload("{ session_id: sessionId, user: ids[i] }"));
    expectSilent(CLOCK, "const data = (input) => ({ action: 'sendMessage', sessionId: `test-session-${Date.now()}`, chatInput: input });");
    expectFires(CLOCK, "const data = (user) => ({ action: 'login', sessionId: `test-session-${Date.now()}`, user });");
  });

  it("follows the value into a function of the same file that only passes it on", () => {
    const code = (use: string, params = "params", take = "const { rows, sessionId } = params;") =>
      `async function sendAll(${params}) { ${take} for (const row of rows) { ${use} } }
export const handler = async (event) => { const sessionId = Math.floor(Math.random() * 1e7); await sendAll({ rows: event.rows, sessionId }); };`;
    const forward = "await sendToQueue({ session_id: sessionId, batch_seq: 1, row });";
    expectSilent(RANDOM, code(forward));
    expectSilent(RANDOM, code(forward, "{ rows, sessionId }", ""));
    expectSilent(RANDOM, code(forward.replace("sessionId,", "params.sessionId,"), "params", "const rows = params.rows;"));
    expectFires(RANDOM, code(`${forward} await store.set(sessionId, row);`));
    expectFires(RANDOM, code(forward, "params", "const { rows, sessionId } = params; audit(params);"));
    expectFires(RANDOM, code("await sendToQueue({ session_id: sessionId, row });"));
  });

  it("keeps reporting a session id that is stored, sent back or returned", () => {
    expectFires(RANDOM, "export function newSessionId() { return Math.random().toString(36).slice(2); }");
    expectFires(RANDOM, "app.post('/login', (req, res) => { const sessionId = Math.random().toString(36); store.set(sessionId, req.user); res.json({ sessionId }); });");
    expectFires(RANDOM, "app.post('/chat', (req, res) => { const sessionId = Math.random().toString(36); res.json({ sessionId, chatInput: req.body.text }); });");
    expectFires(RANDOM, "async function begin(db, chatInput) { const sessionId = Math.random().toString(36); await db.collection('chats').insertOne({ sessionId, chatInput }); }");
    expectFires(RANDOM, "function begin(res, chatInput) { const sessionId = Math.random().toString(36); res.cookie('sid', sessionId); post({ sessionId, chatInput }); }");
    expectFires(RANDOM, "function begin(chatInput) { const sessionId = Math.random().toString(36); post({ sessionId, chatInput }); return sessionId; }");
    expectFires(RANDOM, "function openSession(chatInput) { const sessionId = Math.random().toString(36); post({ sessionId, chatInput }); }");
    expectFires(RANDOM, "export const sessionId = Math.random().toString(36); post({ sessionId, chatInput: 'x' });");
  });

  it("keeps reporting every other secret name beside the same keys", () => {
    expectFires(RANDOM, upload("{ session_id: sessionId, batch_seq: i + 1 }").replaceAll("sessionId", "sessionToken"));
    expectFires(RANDOM, "const f = (chatInput) => post({ otp: Math.random(), chatInput });");
  });
});

describe("no-timing-unsafe-secret-compare: a value this run made up itself", () => {
  const RULE = "no-timing-unsafe-secret-compare";
  const enroll = (make: string, test: string, rows = "await Runs.find({ id: { $in: ids } }).lean()") =>
    `import { randomUUID, randomBytes } from "node:crypto"; export async function enroll(ids, given) { const token = ${make}; await Runs.updateMany({ id: { $in: ids } }, { $set: { claim_token: token } }); const landed = ${rows}; ${test} }`;
  const filter = "return landed.filter((r) => r.status === 'running' && r.claim_token === token);";

  it("is silent on rows this run claimed", () => {
    expectSilent(RULE, enroll("randomUUID()", filter));
    expectSilent(RULE, enroll(`randomBytes(16).toString("hex")`, filter));
    expectSilent(RULE, enroll("randomUUID()", "const [row] = landed; return row.claim_token === token;"));
  });

  it("fires when either value comes from outside", () => {
    expectFires(RULE, enroll("given.token", filter));
    expectFires(RULE, enroll("randomUUID()", filter, "req.body.runs"));
    expectFires(RULE, `import { randomUUID } from "node:crypto"; function h(req) { const token = randomUUID(); return req.headers["x-token"] === token; }`);
  });

  it("fires on a server that makes one value and compares it with every caller's", () => {
    const server = (read: string) =>
      `import { randomUUID } from "node:crypto"; function start() { const token = randomUUID(); http.createServer((req, res) => { ${read} if (providedToken !== token) res.end(); }); }`;
    expectFires(RULE, server(`const providedToken = req.headers["x-token"];`));
    expectFires(RULE, `import { randomUUID } from "node:crypto"; function start(peers) { const token = randomUUID(); bus.on("join", (peer) => { if (peer.token === token) admit(peer); }); }`);
  });
});

describe("no-sensitive-data-in-logs: codes, fetched tokens and stringified objects", () => {
  const RULE = "no-sensitive-data-in-logs";

  it("reports a one-time code", () => {
    const [found] = expectFires(RULE, "async function verify({ request }) { const { admin_id, otp } = request.body(); console.log(admin_id, otp); }");
    assert.match(found!.message, /`otp`/);
    expectSilent(RULE, "console.log('sent', otpSent, otp.length, !!otp, mask(otp));");
  });

  it("is silent on a code shown only to a developer", () => {
    expectSilent(RULE, "function send(otp) { if (isDevMode()) { console.log('OTP', otp); } }");
    expectSilent(RULE, "function send(otp) { if (process.env.NODE_ENV !== 'production') console.log('OTP', otp); }");
    expectSilent(RULE, "function send(otp) { if (!isDev) return; console.log('OTP', otp); }");
    expectFires(RULE, "function send(otp) { if (isResend()) { console.log('OTP', otp); } }");
    // Only the code is what such a branch is for.
    expectFires(RULE, "function send(password) { if (isDevMode()) { console.log(password); } }");
  });

  it("reports a bare token that was awaited from a call that fetches one", () => {
    expectFires(RULE, `async function f(db, id) { const token = await getToken(db, id); console.log("token", token); }`);
    expectFires(RULE, `class S { async f() { let token = await this.ensureToken(); console.log("token", token); } }`);
    expectSilent(RULE, `for (const token of tokenize(css)) logger.debug("token", token);`);
    expectSilent(RULE, `async function f(raw) { const token = await verifyToken(raw); console.log("token", token); }`);
    expectSilent(RULE, `async function f(raw) { const token = await getNextPageToken(raw); console.log("token", token); }`);
    expectSilent(RULE, `async function f() { const { token } = await getToken(); console.log("token", token); }`);
  });

  it("is silent on next-auth's getToken, which returns the decoded session", () => {
    const code = (from: string) => `import { getToken } from "${from}"; async function f(req) { const token = await getToken({ req }); log.debug("session", token); }`;
    expectSilent(RULE, code("next-auth/jwt"));
    expectFires(RULE, code("./meta-auth"));
    expectSilent(RULE, `${code("./meta-auth").replace(`"session", token`, `"session", safeStringify({ token })`)}`);
  });

  it("looks inside JSON.stringify and safeStringify", () => {
    expectFires(RULE, `logger.error("x", JSON.stringify({ password }));`);
    expectFires(RULE, `logger.error("x", safeStringify({ user, accessToken }));`);
    expectFires(RULE, "logger.error(`x ${JSON.stringify({ password }, null, 2)}`);");
    expectSilent(RULE, `logger.error("x", JSON.stringify({ password: mask(password) }));`);
    expectSilent(RULE, `logger.error("x", JSON.stringify({ password }, hideSecrets));`);
    expectSilent(RULE, `logger.error("x", describe({ password }));`);
  });

  it("still leaves credential references alone", () => {
    expectSilent(RULE, `log.debug("x", { nodeCredentials: node.credentials, credentialId, credentialType });`);
    expectSilent(RULE, `log.debug("x", safeStringify({ credentials }));`);
  });
});

describe("no-prompt-injection: a prompt built in a const first", () => {
  const RULE = "no-prompt-injection";
  const blog = (prompt: string, call = "await model.generateContent(prompt)") =>
    `import { GoogleGenerativeAI } from "@google/generative-ai"; const model = new GoogleGenerativeAI(k).getGenerativeModel({ model: "m" }); export const blog = async (req, res) => { const { question } = req.body; const prompt = ${prompt}; res.json(${call}); };`;

  it("reads the const for the positional argument and the prompt option", () => {
    expectFires(RULE, blog('`Write a post. Question: "${question}"`'));
    expectFires(RULE, blog('"Write a post about " + question'));
    expectFires(RULE, blog("`Write a post. Question: ${question}`", "await generateText({ model, prompt })"));
    expectFires(RULE, blog("`Write a post. Question: ${question}`", "await generateText({ model, prompt: prompt })"));
  });

  it("is silent on the raw value, fixed text, and a labelled user message", () => {
    expectSilent(RULE, blog("question"));
    expectSilent(RULE, blog("req.body.question"));
    expectSilent(RULE, blog("`Write a post about ${TOPIC}`"));
    expectSilent(RULE, blog("`Title: ${question}`", `await client.messages.create({ system: RULES, messages: [{ role: "user", content: prompt }] })`));
  });
});

describe("answers that need the rest of the project", () => {
  let dir = "";
  const put = async (path: string, text: string): Promise<void> => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  };
  const scan = async (): Promise<string[]> => {
    const { findings } = await scanProject({ rootDirectory: dir });
    return findings.filter((f) => ["no-error-leak-to-client", "no-static-cipher-iv", "no-committed-private-key"].includes(f.diagnostic)).map((f) => `${f.diagnostic} ${f.normalizedFilePath}`).sort();
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-p25-secrets-"));
    await put("package.json", `{ "name": "p25", "version": "1.0.0", "dependencies": { "express": "^4.0.0" } }`);
    await put("src/ask.js", `const ask = (x) => new Promise((resolve, reject) => { x ? resolve(x) : reject({ status: false, message: "No response" }); });\nconst load = (x) => new Promise((resolve, reject) => { x ? resolve(x) : reject(new Error("no")); });\nmodule.exports = { ask, load };\n`);
    const route = (call: string) => `const common = require("./ask");\nmodule.exports = async (req, res) => { try { res.json(await common.${call}(1)); } catch (ex) { res.send({ status: false, message: ex }); } };\n`;
    await put("src/own-object.js", route("ask"));
    await put("src/raw-error.js", route("load"));
    const seal = (name: string) => `import crypto from "node:crypto";\nexport const ${name} = (data, key) => crypto.createCipheriv("aes-256-cbc", key, process.env.IV).update(data);\n`;
    await put("src/used.mjs", seal("sealUsed"));
    await put("src/unused.mjs", seal("sealUnused"));
    await put("src/caller.mjs", `import { sealUsed } from "./used.mjs";\nexport const go = (id, key) => sealUsed(id, key);\n`);
  });
  after(() => rm(dir, { recursive: true, force: true }));

  it("follows the awaited helper into its file, and drops an encrypt helper nobody mentions", async () => {
    assert.deepEqual(await scan(), ["no-error-leak-to-client src/raw-error.js", "no-static-cipher-iv src/used.mjs"]);
  });

  it("asks git whether a .txt key is committed", async (t) => {
    const key = `-----BEGIN RSA ${"PRIVATE"} KEY-----\n${"MIIEpAIBAAKCAQEAx7Qw\n".repeat(20)}-----END RSA ${"PRIVATE"} KEY-----\n`;
    await put("sftp.txt", key);
    await put("local.txt", key);
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["add", "sftp.txt"], { cwd: dir });
    } catch {
      t.skip("git is not available");
      return;
    }
    assert.deepEqual((await scan()).filter((f) => f.startsWith("no-committed")), ["no-committed-private-key sftp.txt"]);
  });
});

describe("errors that are made to be shown, and errors given to a callback", () => {
  const LEAK = "no-error-leak-to-client";
  const route = (reply: string) => `import axios from "axios"; app.post("/x", async (req, res) => { try { await axios.post(url, Schema.parse(req.body)); } catch (err) { ${reply} } });`;

  it("a class of its own is known, a broad one is not", () => {
    expectSilent(LEAK, route("if (err instanceof ZodError) return res.status(400).json({ error: err }); res.sendStatus(500);"));
    expectFires(LEAK, route("if (err instanceof ZodError) return res.sendStatus(400); res.status(500).json({ error: err });"));
    expectFires(LEAK, route("if (err instanceof AxiosError) return res.status(502).json({ error: err }); res.sendStatus(500);"));
  });

  it("reads callbacks and error middleware", () => {
    expectFires(LEAK, 'app.get("/x", (req, res) => { run().catch((err) => res.status(500).send(err.stack)); });');
    expectFires(LEAK, 'app.get("/x", (req, res) => { readFile(p, (err, text) => { if (err) return res.status(500).send(err); res.send(text); }); });');
    expectFires(LEAK, "app.use((err, req, res, next) => { res.status(500).json({ stack: err.stack }); });");
    expectSilent(LEAK, "app.use((err, req, res, next) => { res.status(err.status).json(err); });");
    expectSilent(LEAK, 'app.get("/x", (req, res) => { run().catch((err) => res.status(500).send(err.message)); });');
    expectSilent(LEAK, 'app.get("/x", (req, res) => { load().then((user) => res.send(user)); });');
  });

  it("a stack that only development sees is no leak", () => {
    const handler = (extra: string) => `app.use((err, req, res, next) => { res.status(500).json({ message: "failed", ...(${extra} ? { stack: err.stack } : {}) }); });`;
    expectSilent(LEAK, handler('env.NODE_ENV === "development" && err.stack'));
    expectFires(LEAK, handler("err.stack"));
    expectSilent(LEAK, route('if (process.env.NODE_ENV !== "production") return res.status(500).json({ error: err }); res.sendStatus(500);'));
    expectFires(LEAK, route("if (req.query.full) return res.status(500).json({ error: err }); res.sendStatus(500);"));
  });

  it("a database error reaches the same catch as an object written to be sent", () => {
    const code = (work: string) => `app.get("/x", async (req, res) => { try { if (!req.params.id) throw { status: 400, message: "id missing" }; res.json(await ${work}); } catch (err) { res.status(500).json(err); } });`;
    expectFires(LEAK, code('db.query("SELECT 1")'));
    expectSilent(LEAK, code("work()"));
  });
});

describe("text that looks generated and is public", () => {
  const RULE = "no-hardcoded-secret-literal";
  it("an address, a model name, a search key", () => {
    expectSilent(RULE, 'export const t = { usdcToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" };');
    expectSilent(RULE, 'export const t = { maxToken: "claude-3-5-sonnet-20241022" };');
    expectSilent(RULE, 'export const t = { algoliaSearchApiKey: "f7Qz81LmP0sVx92KdT4wRb6N" };');
    expectFires(RULE, 'export const t = { algoliaAdminApiKey: "f7Qz81LmP0sVx92KdT4wRb6N" };');
  });
});

describe("a PEM block in backticks", () => {
  const RULE = "no-hardcoded-secret-literal";
  const block = (kind: string): string => `const pem = \`-----BEGIN ${kind}-----\n${"MIIEpAIBAAKCAQEAx7Qz".repeat(12)}\n-----END ${kind}-----\`;`;
  it("is a secret only when it holds a private key", () => {
    for (const kind of ["CERTIFICATE", "CERTIFICATE REQUEST", "NEW CERTIFICATE REQUEST", "PUBLIC KEY", "RSA PUBLIC KEY"]) expectSilent(RULE, block(kind));
    for (const kind of ["PRIVATE KEY", "RSA PRIVATE KEY", "ENCRYPTED PRIVATE KEY"]) expectFires(RULE, block(kind));
  });
});

describe("a one-time code in a development log", () => {
  it("does not hide the password next to it", () => {
    const code = (args: string) => `if (process.env.NODE_ENV !== "production") console.log(${args});`;
    expectSilent("no-sensitive-data-in-logs", code('"login", { email, otp }'));
    expectFires("no-sensitive-data-in-logs", code('"login", { email, otp, password }'));
    expectFires("no-sensitive-data-in-logs", 'console.log("login", { email, otp });');
  });
});
