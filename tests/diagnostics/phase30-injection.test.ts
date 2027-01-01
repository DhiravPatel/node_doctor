/** Input followed through merges, filled templates and undeclared names, and the wrong findings next to them. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const SQL = "no-sql-template-interpolation";

/** The findings that say the SQL holds text of the request. */
const named = (source: string): string[] =>
  findingsFor(SQL, source, { filePath: "h.js" }).map((f) => f.message).filter((m) => /from the request/.test(m));
const injects = (body: string, top = ""): void => assert.notEqual(named(`${top}\nexports.h = async (req, res) => { ${body} };`).length, 0, body);
const clean = (body: string, top = ""): void => assert.deepEqual(named(`${top}\nexports.h = async (req, res) => { ${body} };`), [], body);

const query = (value: string): string => `execQuery("SELECT a FROM t WHERE c = '" + ${value} + "'");`;

const scan = async (files: Record<string, string>, rule: string) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p30-"));
  try {
    for (const [name, code] of Object.entries(files)) await writeFile(join(dir, name), code);
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === rule);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("SQL: objects that were merged", () => {
  test("the input is still in the merged object", () => {
    injects(`const w = Object.assign({}, req.body); ${query("w.city")}`);
    injects(`const w = { s: 1, ...req.body }; ${query("w.city")}`);
    injects(`const w = _.merge({}, defaults, req.body); ${query("w.city")}`, `const _ = require("lodash"); const defaults = { s: 1 };`);
    injects(`const w = extend(JSON.parse(req.body.x), { s: 1 }); ${query("w.city")}`, `const extend = require("extend");`);
  });
  test("also when it was merged into an object that existed", () => {
    injects(`const w = { s: 1 }; Object.assign(w, req.body); ${query("w.city")}`);
  });
  test("a later part that sets the field wins", () => {
    clean(`const w = Object.assign({}, req.body, { city: "x" }); ${query("w.city")}`);
    clean(`const w = { ...req.body, city: "x" }; ${query("w.city")}`);
    injects(`const w = Object.assign({ city: "x" }, req.body); ${query("w.city")}`);
    injects(`const w = { city: "x", ...req.body }; ${query("w.city")}`);
  });
});

describe("SQL: text made of an object that was filled field by field", () => {
  test("JSON.stringify keeps the quotes of the input", () => {
    injects(`const o = {}; o["name"] = req.body.name; ${query("JSON.stringify(o)")}`);
    injects(`const o = {}; for (const k of keys) { o[k] = req.body[k]; } ${query("JSON.stringify(o)")}`, `const keys = ["a", "b"];`);
  });
  test("an object with values of our own is clean", () => {
    clean(`const o = {}; o["name"] = "x"; o.n = Number(req.body.n); ${query("JSON.stringify(o)")}`);
  });
});

describe("SQL: a template whose places are filled by replace", () => {
  test("the value put in is part of the text", () => {
    injects(`const sql = "SELECT a FROM t WHERE c = '{city}'".replace("{city}", req.body.city); execQuery(sql);`);
    injects(`let q = await load(); for (const [k, v] of Object.entries(req.body)) { q = q.replaceAll("{" + k + "}", String(v)); } execQuery(\`SELECT a FROM (\${q}) x\`);`);
  });
  test("a number or a value of our own is not", () => {
    clean(`const sql = "SELECT a FROM t WHERE c = {id}".replace("{id}", Number(req.body.id)); execQuery(sql);`);
    clean(`const sql = "SELECT a FROM t WHERE c = '{city}'".replace("{city}", "x"); execQuery(sql);`);
  });
});

describe("SQL: variables", () => {
  test("a name that was never declared still holds the input", () => {
    injects(`area = req.body.area; ${query("area")}`);
    clean(`area = "north"; ${query("area")}`);
  });
  test("only the write that reaches the query counts", () => {
    clean(`let c = req.body.c; c = "x"; ${query("c")}`);
    clean(`let c = "x"; ${query("c")} c = req.body.c;`);
    injects(`let c = "x"; if (req.body.c) c = req.body.c; ${query("c")}`);
    injects(`let c = "x"; for (const i of [1, 2]) { ${query("c")} c = req.body.c; }`);
  });
  test("the message does not claim more than it knows", () => {
    assert.match(named(`exports.h = (req) => { ${query("req.body.c")} };`)[0]!, /comes straight from the request/);
  });
});

describe("no-exec-with-interpolation", () => {
  const rule = "no-exec-with-interpolation";
  const cp = `const { exec } = require("child_process"); const net = require("net");`;
  test("an option that no caller sets is the program's own text", () => {
    const code = (call: string) => `${cp} const run = (options) => { const { name = "app" } = options; exec(\`kill \${name}\`); }; ${call}`;
    expectSilent(rule, code(`run({ port: 1 });`));
    expectFires(rule, code(`run({ name: process.argv[2] });`));
  });
  test("a list stops being our own once something is put in", () => {
    const code = (fill: string) => `${cp} const names = ["a"]; ${fill} for (const n of names) exec(\`run \${n}\`);`;
    expectSilent(rule, code(""));
    expectFires(rule, code("names.push(process.argv[2]);"));
  });
  test("an address that net.isIP accepted", () => {
    expectSilent(rule, `${cp} module.exports = (host) => { if (!net.isIP(host)) return; exec(\`ping \${host}\`); };`);
    expectFires(rule, `${cp} module.exports = (host) => { if (!host) return; exec(\`ping \${host}\`); };`);
  });
});

describe("no-path-traversal", () => {
  const rule = "no-path-traversal";
  const handler = (body: string) => `const path = require("path"); const fs = require("fs"); exports.h = (req, res) => { ${body} };`;
  test("a number in the file name cannot leave the folder", () => {
    expectSilent(rule, handler(`const id = Number(req.body.id); const f = \`M_\${id}.sql\`; fs.readFileSync(path.join("x", f));`));
    expectFires(rule, handler(`const id = req.body.id; const f = \`M_\${id}.sql\`; fs.readFileSync(path.join("x", f));`));
  });
  test("a proposal in a save dialog is not a file access", () => {
    expectSilent(rule, handler(`dialog.showSaveDialog({ defaultPath: path.join("x", req.body.name) });`));
    expectFires(rule, handler(`fs.writeFileSync(path.join("x", req.body.name), "");`));
  });
});

describe("no-open-redirect", () => {
  const files = (start: string) => ({
    "package.json": `{"name":"x","dependencies":{"express":"4"}}`,
    "url.js": `exports.orderUrl = (base, id) => \`${start}\${id}\`;`,
    "app.js": `const express = require("express"); const { orderUrl } = require("./url"); const app = express(); app.get("/go", (req, res) => { res.redirect(orderUrl("", req.query.id)); });`,
  });
  test("a function of another file that always starts with a path of ours", async () => {
    assert.deepEqual(await scan(files("/orders/"), "no-open-redirect"), []);
  });
  test("one that starts with the input still fires", async () => {
    assert.equal((await scan(files(""), "no-open-redirect")).length, 1);
  });
});

describe("no-eval-with-input", () => {
  const rule = "no-eval-with-input";
  const read = (test: string) => `function read(text) { if (${test}) { return eval("(" + text + ")"); } }`;
  test("text that was checked to be JSON", () => {
    expectSilent(rule, read(String.raw`/^[\],:{}\s]*$/.test(text.replace(/"[^"]*"/g, "]"))`));
    expectFires(rule, read(`/^[a-z(]/.test(text)`));
  });
});
