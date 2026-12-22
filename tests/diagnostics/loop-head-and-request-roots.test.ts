/**
 * Two false positives in shipped, default-on rules, both found by an adversarial
 * scoping pass that rejected every rule it was asked to evaluate. Kept here
 * because each was reported at the bar this project treats as a release blocker.
 *
 *   1. A loop's HEAD is not the loop. `for await (const c of await llm.create(…))`
 *      evaluates that call exactly once, and a `for` statement's `init` runs
 *      once — but a climb that only asks "is there a loop above me?" reported
 *      both as running per iteration.
 *   2. `looksCallerControlled` re-derived "is this a request root?" from the NAME,
 *      defeating the local-declaration exclusion `computeTaint` had deliberately
 *      applied — so a diff utility's `const context = …` read as caller data to
 *      thirteen security rules.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { lintSource } from "../../src/core/scan.ts";
import { aiCallInLoop } from "../../src/diagnostics/ai/ai-call-in-loop.ts";
import { noQueryInLoop } from "../../src/diagnostics/db/no-query-in-loop.ts";
import { noPromptInjection } from "../../src/diagnostics/ai/no-prompt-injection.ts";
import { noSqlTemplateInterpolation } from "../../src/diagnostics/security/no-sql-template-interpolation.ts";

const CAPS = new Set(["node", "esm", "typescript", "ai", "prisma"]);
const findings = (source: string, rules: unknown[]) =>
  lintSource({ filePath: "/repo/src/a.ts", sourceText: source, diagnostics: rules as never, capabilities: CAPS })
    .findings;

const silent = (source: string, rules: unknown[]): void => {
  const found = findings(source, rules);
  assert.equal(
    found.length,
    0,
    `expected SILENCE, got ${found.length}: ${found.map((f) => f.diagnostic).join(", ")}\n${source}`,
  );
};
const fires = (source: string, rules: unknown[]): void => {
  assert.ok(findings(source, rules).length > 0, `expected a FIRE on:\n${source}`);
};

const LOOP_RULES = [aiCallInLoop, noQueryInLoop];

describe("a loop's HEAD runs once, not per iteration", () => {
  test("the canonical OpenAI streaming idiom is one call", () => {
    silent(
      `import OpenAI from "openai";\nconst client = new OpenAI();\nfor await (const chunk of await client.chat.completions.create({ stream: true, model, messages })) { out(chunk); }`,
      LOOP_RULES,
    );
  });

  test("`streamText(…).textStream` in the head is one call", () => {
    silent(`import { streamText } from "ai";\nfor await (const delta of streamText({ model, prompt }).textStream) { out(delta); }`, LOOP_RULES);
  });

  test("a cursor query in the head is one query, not an N+1", () => {
    silent(`for await (const row of prisma.user.findMany({ where })) { handle(row); }`, LOOP_RULES);
  });

  test("a `for` statement's `init` is evaluated once", () => {
    silent(`for (let rows = await db.user.findMany({}), i = 0; i < rows.length; i++) { use(rows[i]); }`, LOOP_RULES);
  });

  test("but the BODY still fires, and so does a `for` TEST — it re-runs", () => {
    fires(`import { generateText } from "ai";\nfor (const doc of docs) { await generateText({ prompt: doc }); }`, LOOP_RULES);
    fires(`for (const id of ids) { await prisma.user.findMany({ where: { id } }); }`, LOOP_RULES);
    fires(`for (let i = 0; i < (await db.user.count({})); i++) { work(i); }`, LOOP_RULES);
  });
});

describe("a locally-declared request-root NAME is not caller data", () => {
  const SDK = `import { generateText } from "ai";\n`;

  test("`context` and `event` declared locally are ordinary variables", () => {
    // `computeTaint` already excluded these deliberately — its own comment cites
    // a diff utility's "lines of context". `looksCallerControlled` re-derived the
    // name check and defeated it for every rule that calls it.
    silent(`${SDK}const context = "Q3 revenue was up.";\nawait generateText({ model, prompt: \`Summarize:\\n\${context}\` });`, [
      noPromptInjection,
    ]);
    silent(`${SDK}const event = "deploy finished";\nawait generateText({ model, prompt: \`Describe: \${event}\` });`, [
      noPromptInjection,
    ]);
    silent(
      `${SDK}const lines = read();\nconst context = lines.slice(0, 3).join("\\n");\nawait generateText({ model, system: \`Diff context:\\n\${context}\` });`,
      [noPromptInjection],
    );
  });

  test("a genuine request root still taints, directly and through a binding", () => {
    fires(`${SDK}export async function h(req) { return generateText({ model, prompt: \`Summarize: \${req.body.text}\` }); }`, [
      noPromptInjection,
    ]);
    fires(
      `${SDK}export async function h(req) { const t = req.body.text; return generateText({ model, system: \`Rules: \${t}\` }); }`,
      [noPromptInjection],
    );
  });

  test("a PARAMETER named `context` is a known, deliberate boundary", () => {
    // Not fixed, and the reason is a real trade-off rather than an oversight:
    // AWS Lambda's handler is `(event, context)`, where `event` genuinely IS the
    // caller-controlled payload. Excluding these names as parameters would lose
    // that, so a parameter keeps its request-root meaning.
    fires(`${SDK}export async function f(context: string) { return generateText({ model, prompt: \`Summarize: \${context}\` }); }`, [
      noPromptInjection,
    ]);
  });
});

describe("a `context` parameter TYPED as a migration context is not a request", () => {
  // n8n's migrations are `async up(context: MigrationContext)`; every
  // `tablePrefix` destructured from it read as caller data, so dozens of DDL
  // statements were reported as SQL injection.
  const SQL = [noSqlTemplateInterpolation];
  const tainted = (source: string): number =>
    findings(source, SQL).filter((f) => /caller-controlled/.test(f.message)).length;

  test("migration- and seeder-typed parameters do not taint", () => {
    assert.equal(
      tainted(
        `export class M { async up(context: MigrationContext) { const { queryRunner, tablePrefix } = context; await queryRunner.query(\`DROP TABLE "\${tablePrefix}webhook"\`); } }`,
      ),
      0,
    );
    assert.equal(
      tainted(
        `export async function up(ctx: Knex.MigrationContext) { await ctx.db.query(\`DELETE FROM \${ctx.prefix}t\`); }`,
      ),
      0,
    );
    assert.equal(
      tainted(`export async function run(ctx: SeederContext) { await ctx.db.query(\`DELETE FROM \${ctx.prefix}t\`); }`),
      0,
    );
  });

  test("request-carrying context types, and untyped parameters, still taint", () => {
    for (const type of ["Context", "HttpContext", "ExecutionContext", "Koa.Context", ""]) {
      const param = type ? `ctx: ${type}` : "ctx";
      assert.ok(
        tainted(`export async function h(${param}) { await db.query(\`SELECT * FROM t WHERE id = \${ctx.query.id}\`); }`) > 0,
        `expected taint through (${param})`,
      );
    }
  });
});

/**
 * A third false positive in the same helper, found by an audit of shipped rules.
 *
 * `looksCallerControlled` searched an expression for ANY Identifier whose NAME
 * sits in the file's tainted set — including identifiers in positions where an
 * Identifier is not a variable read at all:
 *
 *   row.user_id            the property NAME, not the variable `user_id`
 *   { token: "literal" }   the KEY, not the variable `token`
 *
 * Because `computeTaint` is file-global, one tainted binding then contaminated
 * every such name in the file. In minified bundles — where single letters are
 * rebound hundreds of times — it manufactured findings wholesale: one Next.js
 * static export produced 183 of a project's 184 findings, 167 of them from
 * `no-prototype-pollution` alone.
 */
describe("looksCallerControlled — an Identifier is only a read in some positions", () => {
  test("a property NAME matching a tainted binding is not caller data", async () => {
    const { noPrototypePollution } = await import("../../src/diagnostics/security/no-prototype-pollution.ts");
    const found = findings(
      `app.post("/x", (req, res) => {
         const key = req.body.key;
         rows.forEach((row) => { out[row.key] = row.value; });
       });`,
      [noPrototypePollution],
    );
    assert.equal(found.length, 0, "`row.key` is a property name, not the tainted `key` binding");
  });

  test("an object KEY matching a tainted binding is not caller data", async () => {
    const { noPrototypePollution } = await import("../../src/diagnostics/security/no-prototype-pollution.ts");
    const found = findings(
      `app.post("/x", (req, res) => {
         const key = req.body.key;
         const shape = { key: "literal" };
         out[shape.key] = 1;
       });`,
      [noPrototypePollution],
    );
    assert.equal(found.length, 0);
  });

  test("the genuine defect still fires — this must not become a recall loss", async () => {
    const { noPrototypePollution } = await import("../../src/diagnostics/security/no-prototype-pollution.ts");
    // An ESCALATING write — the key is written THROUGH, which is what reaches
    // `Object.prototype`. A single-level `target[key] = v` is inert; see the
    // rule's header for the measurement.
    const found = findings(
      `app.post("/x", (req, res) => {
         const key = req.body.key;
         target[key].sub = req.body.value;
       });`,
      [noPrototypePollution],
    );
    assert.ok(found.length > 0, "a computed write keyed on request data is the real bug");
  });

  test("a COMPUTED member access is still a read", async () => {
    // `obj[key]` genuinely reads the variable, unlike `obj.key`.
    const { noPrototypePollution } = await import("../../src/diagnostics/security/no-prototype-pollution.ts");
    const found = findings(
      `app.post("/x", (req, res) => {
         const key = req.body.key;
         target[lookup[key]].sub = 1;
       });`,
      [noPrototypePollution],
    );
    assert.ok(found.length > 0);
  });
});

/**
 * Generated output is never analysed. Every entry is machine-written: nobody can
 * act on a finding in a file they do not author, and minified bundles actively
 * manufacture findings. `.next/**` was already ignored but `out/_next/**` — the
 * `next export` destination — was not, so the same artifact was skipped under one
 * name and scanned under another.
 */
describe("BUILTIN_IGNORES covers generated output", () => {
  test("the generated directories are all ignored", async () => {
    const { BUILTIN_IGNORES } = await import("../../src/core/config.ts");
    for (const glob of [
      "**/node_modules/**",
      "**/dist/**",
      "**/.next/**",
      "**/out/_next/**",
      "**/.vite/**",
      "**/prisma/generated/**",
      "**/*.min.js",
      "**/*.bundle.js",
    ]) {
      assert.ok(BUILTIN_IGNORES.includes(glob), `${glob} must be ignored`);
    }
  });
});

/**
 * Vendored third-party libraries are not the developer's code.
 *
 * `node_modules` and `*.min.js` were already ignored, but a copy of jQuery or
 * Highcharts committed under `webroot/`, `public/js/` or `assets/` is invisible
 * to both — and a finding inside one is unactionable: the fix is to upgrade the
 * dependency, not to edit the file.
 *
 * Measured on a CakePHP app: **1,871 of its 1,871 findings** came from vendored
 * copies (six separate `jquery.js` files, `highcharts.src.js`,
 * `datatables_do_not_delete.js`, `fusioncharts.js`) and ZERO from first-party
 * code. After the gate: 155, all first-party.
 *
 * The test is on CONTENT, not path, and that is load-bearing: ignoring
 * `webroot/**` would have been simpler and wrong, because CakePHP's document
 * root also holds the application's own scripts.
 */
describe("looksVendoredLibrary", () => {
  test("a license banner marks a redistributed library", async () => {
    const { looksVendoredLibrary } = await import("../../src/core/config.ts");
    assert.ok(looksVendoredLibrary("/*! jQuery v3.6.0 | (c) OpenJS Foundation */\nfunction x(){}"));
    assert.ok(looksVendoredLibrary("/**\n * @license Highcharts JS v9.0.0\n */\nvar H = {};"));
    assert.ok(looksVendoredLibrary("// Copyright (c) 2011 SpryMedia Ltd\nvar DataTable = {};"));
    assert.ok(looksVendoredLibrary("/*! @preserve fusioncharts */\nvar FC;"));
  });

  test("a UMD preamble marks a distributed bundle, in the spellings that occur", async () => {
    const { looksVendoredLibrary } = await import("../../src/core/config.ts");
    // The jQuery variant — this one slipped a narrower pattern.
    assert.ok(
      looksVendoredLibrary(
        `(function( global, factory ) {\n\tif ( typeof module === "object" && typeof module.exports === "object" ) {\n\t\tmodule.exports = factory(global);\n\t}\n})(this, function(w){});`,
      ),
    );
    assert.ok(
      looksVendoredLibrary(
        `(function (root, factory) {\n  if (typeof exports === "object" && typeof define === "function" && define.amd) {\n    define([], factory);\n  }\n})(this, function () {});`,
      ),
    );
  });

  test("first-party application code is NOT excluded", async () => {
    const { looksVendoredLibrary } = await import("../../src/core/config.ts");
    // Shapes taken from the same repo's own scripts, which must keep being analysed.
    for (const source of [
      `/* [ ---- Gebo Admin Panel - extended form elements ---- ] */\n\n$(document).ready(function() {\n  init();\n});`,
      `// Support popup data — FAQ + Quick Actions\n// Loaded lazily via $.getScript(...)\nwindow.faq_printer_data = {};`,
      `import express from "express";\nconst app = express();\napp.get("/x", (req, res) => res.json({}));`,
      `module.exports = { handler: async (req, res) => res.end() };`,
    ]) {
      assert.equal(looksVendoredLibrary(source), false, source.slice(0, 40));
    }
  });

  test("a trailing source-map reference marks unminified compiler or bundler output", async () => {
    const { looksVendoredLibrary } = await import("../../src/core/config.ts");
    // esbuild test harness (no banner, no UMD, no long line — 74k lines in the corpus).
    assert.ok(looksVendoredLibrary(`var __create = Object.create;\nvar x = 1;\n//# sourceMappingURL=harness.js.map\n`));
    // tsc output beside its .ts source, comments preserved.
    assert.ok(looksVendoredLibrary(`"use strict";\n// Talks to the CLI.\nexports.run = run;\n//# sourceMappingURL=client.js.map`));
    // Inline and legacy spellings.
    assert.ok(looksVendoredLibrary(`var a=1;\n//# sourceMappingURL=data:application/json;base64,eyJ2IjozfQ==`));
    assert.ok(looksVendoredLibrary(`var a=1;\n//@ sourceMappingURL=a.js.map`));
  });

  test("a source-map mention that is not the trailer does not exclude a file", async () => {
    const { looksVendoredLibrary } = await import("../../src/core/config.ts");
    // A tool that WRITES source maps mentions the directive in its own code.
    const source = `const trailer = "//# sourceMappingURL=" + name;\nexport const emit = () => trailer;\n`;
    assert.equal(looksVendoredLibrary(source), false);
    const deep = `// see //# sourceMappingURL=x.map\n${"const y = 2;\n".repeat(200)}`;
    assert.equal(looksVendoredLibrary(deep), false);
    // The directive inside a string on the LAST line is still not a trailer.
    assert.equal(looksVendoredLibrary(`export const TRAILER = "//# sourceMappingURL=out.js.map"`), false);
  });

  test("only the head of the file is inspected", async () => {
    const { looksVendoredLibrary } = await import("../../src/core/config.ts");
    // A copyright line deep inside a large first-party file must not exclude it.
    const source = `${"const x = 1;\n".repeat(1000)}// Copyright (c) 2020 Someone\n`;
    assert.equal(looksVendoredLibrary(source), false);
  });
});
