/**
 * Ordinary ways to write the same code. A cast, an optional chain, a `let` nobody writes
 * again or a constant with a name must not change what a rule says. Each case has a
 * twin that differs only in the fact that decides.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSource } from "../../src/core/parse.ts";
import { createLocator } from "../../src/core/location.ts";
import { collectDescendants } from "../../src/core/walk.ts";
import { expectFires, expectSilent } from "../helpers.ts";

const typesIn = (code: string, file = "a.ts"): Set<string> =>
  new Set(collectDescendants(parseSource(file, code).program, () => true).map((n) => n.type));

describe("syntax without effect at run time", () => {
  it("is gone from the tree, and what was written stays readable", () => {
    const code = "const a = (x as Foo)!; const b = y satisfies Bar; const c = <Baz>z; const d = p?.q?.(r); const e = `text`;";
    const types = typesIn(code);
    for (const gone of ["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSTypeAssertion", "ChainExpression", "TemplateLiteral"]) {
      assert.equal(types.has(gone), false, gone);
    }
    const { program } = parseSource("a.ts", code);
    const x = collectDescendants(program, (n) => n.type === "Identifier" && n.name === "x")[0]!;
    assert.equal(x.nonNull, true);
    assert.equal(x.castTypes[0].typeName.name, "Foo");
    assert.equal(collectDescendants(program, (n) => n.type === "MemberExpression")[0]!.optional, true);
  });

  it("keeps the parts of a tagged template", () => {
    assert.equal(typesIn("const a = sql`select 1`;").has("TemplateLiteral"), true);
  });

  it("does not hide a request body from a write", () => {
    const write = (body: string) => `app.post("/u", async (req, res) => { await User.create(${body}); res.end(); });`;
    for (const body of ["req.body", "req.body as UserDto", "req.body!", "<UserDto>req.body", "req?.body", "(req.body as unknown) as UserDto"]) {
      expectFires("no-mass-assignment", write(body));
    }
    expectSilent("no-mass-assignment", write("userSchema.parse(req.body) as UserDto"));
  });

  it("still tells an asserted environment variable from a checked one", () => {
    expectFires("no-unchecked-required-env", "export const url = process.env.DATABASE_URL!;");
    expectSilent("no-unchecked-required-env", 'export const url = process.env.DATABASE_URL ?? "x";');
    assert.equal(expectFires("no-unchecked-required-env", "export const n = process.env.DATABASE_URL!.length;").length, 1);
  });
});

describe("a let that nothing writes again", () => {
  const cost = (code: string) => `import bcrypt from "bcrypt"; ${code} export const h = (password) => bcrypt.hash(password, ROUNDS);`;

  it("holds one value, as a const does", () => {
    for (const kind of ["const", "let", "var"]) {
      expectFires("no-weak-password-hash-cost", cost(`${kind} ROUNDS = 4;`));
      expectSilent("no-weak-password-hash-cost", cost(`${kind} ROUNDS = 12;`));
    }
  });

  it("does not when anything writes it", () => {
    for (const write of ["ROUNDS = 12;", "ROUNDS += 8;", "ROUNDS++;", "[ROUNDS] = load();", "({ ROUNDS } = load());", "for (ROUNDS of list) {}", "export const set = () => { ROUNDS = 12; };"]) {
      expectSilent("no-weak-password-hash-cost", cost(`let ROUNDS = 4; ${write}`));
    }
    expectSilent("no-weak-password-hash-cost", cost("var ROUNDS = 4; var ROUNDS = 12;"));
  });

  it("is not confused by another variable of the same name", () => {
    expectFires("no-weak-password-hash-cost", cost("let ROUNDS = 4; function other() { let ROUNDS = 1; ROUNDS = 12; return ROUNDS; }"));
  });

  it("does not cover a var read where it may be unset", () => {
    expectSilent("no-weak-password-hash-cost", 'import bcrypt from "bcrypt"; export function h(password, fast) { if (fast) { var ROUNDS = 4; } return bcrypt.hash(password, ROUNDS); }');
  });
});

describe("a constant with a name", () => {
  it("is read for a cipher, a key size and a schedule", () => {
    const cipher = (name: string) => `import crypto from "node:crypto"; const ALGO = "${name}"; export const c = (k, iv) => crypto.createCipheriv(ALGO, k, iv);`;
    expectFires("no-weak-cipher", cipher("des-ede3-cbc"));
    expectSilent("no-weak-cipher", cipher("aes-256-gcm"));

    const pair = (bits: number) => `import { generateKeyPairSync } from "node:crypto"; const BITS = ${bits}; generateKeyPairSync("rsa", { modulusLength: BITS });`;
    expectFires("no-weak-crypto-parameters", pair(1024));
    expectSilent("no-weak-crypto-parameters", pair(2048));

    const job = (hour: number) => `import cron from "node-cron"; const NIGHTLY = "0 ${hour} * * *"; cron.schedule(NIGHTLY, run);`;
    expectFires("no-invalid-cron-expression", job(25));
    expectSilent("no-invalid-cron-expression", job(3));
  });
});

describe("a callback passed by name", () => {
  const sort = (body: string, rest = "") => `const byTotal = (a, b) => ${body}; ${rest} export const top = (rows) => rows.sort(byTotal);`;

  it("is read like one written in place", () => {
    expectFires("no-broken-sort-comparator", sort("a.total > b.total"));
    expectFires("no-broken-sort-comparator", "function byTotal(a, b) { return a.total > b.total; } export const top = (rows) => rows.sort(byTotal);");
    expectSilent("no-broken-sort-comparator", sort("a.total - b.total"));
  });

  it("is left alone when it may be another function", () => {
    expectSilent("no-broken-sort-comparator", "export const top = (rows, byTotal) => rows.sort(byTotal);");
    expectSilent("no-broken-sort-comparator", sort("a.total > b.total").replace("const byTotal", "let byTotal").replace("export", "byTotal = other; export"));
  });
});

describe("the request body taken out of the request", () => {
  it("is the whole body, and one of its fields is not", () => {
    const write = (taken: string, value: string) => `app.post("/u", async (req, res) => { const { ${taken} } = req; await User.create(${value}); res.end(); });`;
    expectFires("no-mass-assignment", write("body", "body"));
    expectFires("no-mass-assignment", write("body: data", "data"));
    expectSilent("no-mass-assignment", write("user", "user"));
    expectSilent("no-mass-assignment", 'app.post("/u", async (req, res) => { const { name } = req.body; await User.create({ name }); res.end(); });');
  });

  it("is a filter the caller controls", () => {
    expectFires("no-nosql-object-injection", 'app.get("/u", async (req, res) => { const { query } = req; res.json(await User.find(query)); });');
    expectSilent("no-nosql-object-injection", 'app.get("/u", async (req, res) => { const { user } = req; res.json(await User.find(user)); });');
  });
});

describe("an import under another name", () => {
  const RULE = "no-shell-command-from-input";
  const route = (head: string, call: string) => `${head} app.get("/x", (req, res) => { ${call}; res.end(); });`;

  it("is the same function", () => {
    expectFires(RULE, route('import { exec as run } from "node:child_process";', "run(req.query.cmd)"));
    expectFires(RULE, route('const { exec: run } = require("child_process");', "run(req.query.cmd)"));
    expectFires(RULE, route('import * as cp from "child_process"; const run = cp.exec;', "run(req.query.cmd)"));
  });

  it("proves nothing about a function of the same name from elsewhere", () => {
    expectSilent(RULE, route('import { run } from "./jobs.js";', "run(req.query.cmd)"));
    expectSilent(RULE, route('import { execFile as run } from "node:child_process";', 'run("ls", [req.query.dir])'));
  });
});

describe("a handler that says it does not read the request", () => {
  it("is still in the request path", () => {
    const handler = (first: string) => `import fs from "node:fs"; export const page = (${first}, res) => { res.end(fs.readFileSync("a.html")); };`;
    expectFires("no-sync-io-in-request-path", handler("_req"));
    expectSilent("no-sync-io-in-request-path", handler("_name"));
  });
});

describe("files written on another system", () => {
  it("reads JSDoc with Windows line ends", () => {
    const doc = (name: string) => `/**\r\n * Adds.\r\n * @param {number} ${name} first\r\n */\r\nexport function add(first) { return first + 1; }\r\n`;
    expectFires("jsdoc-param-mismatch", doc("firts"), { filePath: "a.js" });
    expectSilent("jsdoc-param-mismatch", doc("first"), { filePath: "a.js" });
  });

  it("counts columns from the first visible character after a byte order mark", () => {
    assert.deepEqual(createLocator("\uFEFFab\ncd")(1), { line: 1, column: 1 });
    assert.deepEqual(createLocator("ab\ncd")(1), { line: 1, column: 2 });
    assert.deepEqual(createLocator("\uFEFFab\ncd")(4), { line: 2, column: 1 });
  });

  it("reads a CommonJS file that returns at its top level", () => {
    assert.equal(parseSource("a.cjs", "if (locked) return;\nmodule.exports = 1;").program.body.length, 2);
  });
});
