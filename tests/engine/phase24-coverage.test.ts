/** Phase 24: files that were skipped without a word, and values a comparison proves to be numbers. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";
import { renderReport } from "../../src/report/terminal.ts";
import { looksVendoredLibrary } from "../../src/core/config.ts";
import { expectFires, expectSilent } from "../helpers.ts";

const HEADER = "/**\n * @license\n * Copyright 2025 Acme\n */\n";

describe("a licence header on the project's own files", () => {
  it("does not make TypeScript source third-party", () => {
    assert.equal(looksVendoredLibrary(`${HEADER}export const a = 1;\n`, "src/a.ts"), false);
    assert.equal(looksVendoredLibrary(`${HEADER}var a = 1;\n`, "public/a.js"), true);
  });

  it("does not make a file that loads other modules third-party", () => {
    for (const line of ['import { b } from "./b.js";', 'import "./b.js";', 'const b = require("./b");', 'export { b } from "./b.js";', 'import fs from "node:fs";']) {
      assert.equal(looksVendoredLibrary(`${HEADER}${line}\n`, "src/a.js"), false, line);
    }
    // Prose, and a wrapper's own `require`, load nothing at the top level.
    assert.equal(looksVendoredLibrary(`${HEADER}// import it from "x"\n  var $ = require("jquery");\n`, "public/a.js"), true);
  });

  it("is not confused by a decorator that starts with the same letters", () => {
    assert.equal(looksVendoredLibrary('class A { @Licensed("feat:x") run() {} }\n', "src/a.js"), false);
  });

  it("still skips a bundle that is not minified, by its hashed name and helpers", () => {
    const bundle = "// runtime\nvar __create = Object.create;\nvar __defProp$17 = Object.defineProperty;\n";
    assert.equal(looksVendoredLibrary(bundle, "out/renderer/assets/index-Xo21vQva.js"), true);
    assert.equal(looksVendoredLibrary(bundle, "src/runtime.js"), false);
    assert.equal(looksVendoredLibrary("export const a = 1;\n", "src/index-Xo21vQva.js"), false);
  });

  it("still skips a UMD bundle, whatever its extension", () => {
    assert.equal(looksVendoredLibrary('(function (f) { if (typeof define === "function" && define.amd) define(f); })(x);\n', "src/a.ts"), true);
  });
});

describe("a file left out as third-party", () => {
  it("is named in the report, and the report is still complete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-third-"));
    try {
      await writeFile(join(dir, "package.json"), '{ "name": "x" }');
      await writeFile(join(dir, "app.js"), "export const a = 1;\n");
      const clean = await scanProject({ rootDirectory: dir });
      assert.equal("thirdPartyFiles" in clean.project, false);
      for (const name of ["b.js", "a.js"]) await writeFile(join(dir, name), "/*! @license */\nvar a = 1;\n");
      const report = await scanProject({ rootDirectory: dir });
      assert.deepEqual(report.project.thirdPartyFiles, ["a.js", "b.js"]);
      assert.equal(report.project.complete, true);
      assert.match(renderReport(report, { color: false }), /2 file\(s\) not analyzed: they read as third-party[^\n]*\n +a\.js\n +b\.js/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("an environment variable that names how a key is sent", () => {
  it("is not the key", () => {
    expectSilent("secret-in-env-fallback", 'const m = process.env["API_KEY_AUTH_MECHANISM"] || "x-goog-api-key";');
    expectFires("secret-in-env-fallback", 'const m = process.env["AUTH_API_KEY"] || "x9-live-api-key";');
  });
});

describe("one very long line", () => {
  const code = "app.get('/x', (req, res) => { res.send('ok'); });\n".repeat(1200);

  it("does not hide the file around it", () => {
    assert.equal(looksVendoredLibrary(`const sql = "${"x".repeat(5700)}";\n${code}`, "server/common.js"), false);
  });

  it("means a bundle when nearly all of the text is on such lines", () => {
    assert.equal(looksVendoredLibrary(`// build 1\n${"a(1);".repeat(20_000)}\n// end\n`, "server/common.js"), true);
  });
});

describe("a value compared with a number", () => {
  const RULE = "no-sql-template-interpolation";
  const handler = (body: string) => `app.post("/x", async (req, res) => { const { id, name } = req.body; ${body} });`;
  const query = (v: string) => `await db.query("SELECT * FROM orders WHERE id = " + ${v});`;

  it("cannot carry SQL inside the branch the comparison guards", () => {
    expectFires(RULE, handler(query("id")));
    expectSilent(RULE, handler(`if (id > 0) { ${query("id")} }`));
    expectSilent(RULE, handler(`if (name && id >= 1) { ${query("id")} }`));
  });

  it("does not clear the rest of the query it appears in", () => {
    const list = (extra: string) => handler(`let where = "status = 1"; ${extra} let page = 0; if (id > 0) { page = id; } const q = "SELECT * FROM items WHERE " + where + " LIMIT 10 OFFSET " + page; await db.query(q);`);
    expectFires(RULE, list('if (name.length > 0) { where += " AND area_id IN (" + name + ")"; }'));
    const reused = (extra: string) => list(extra).replace("const q", "let q");
    expectFires(RULE, reused('where += " AND area_id IN (" + name + ")";'));
    expectFires(RULE, reused('let more = ""; more += " AND area_id = " + name; where += more;'));
    const twice = reused('const row = await load(); where += " AND shop = " + row.shop; where += " AND area_id IN (" + name + ")";').replace("await db.query(q);", "await db.query(q); let r = \"SELECT COUNT(*) FROM items WHERE \" + where; await db.query(r);");
    assert.equal(expectFires(RULE, twice).length, 1, "one joined value, one finding");
    expectSilent(RULE, reused('where += " AND area_id = " + Number(name);'));
    expectSilent(RULE, reused('const row = await load(); where += " AND area_id = " + row.area;'));
    expectSilent(RULE, list('where += " AND open = 1";'));
    expectSilent(RULE, list('where += " AND area_id = " + Number(name);'));
  });

  it("proves nothing elsewhere", () => {
    for (const body of [
      `if (id > 0) { log(id); } ${query("id")}`,
      `if (id > 0) { log(id); } else { ${query("id")} }`,
      `if (id > 0 || name) { ${query("id")} }`,
      `if (id > 0) { ${query("name")} }`,
      `if (id != 0) { ${query("id")} }`,
      `if (id > name) { ${query("id")} }`,
      `if (!(id > 0)) { ${query("id")} }`,
    ]) expectFires(RULE, handler(body));
    expectFires(RULE, handler(`let v = id; if (v > 0) { v = name; ${query("v")} }`));
  });
});
