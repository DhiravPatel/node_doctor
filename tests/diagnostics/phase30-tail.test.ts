/** Phase 30: rules that fire on real projects and had never been judged against the source. */

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../../src/core/scan.ts";
import { DIAGNOSTICS } from "../../src/core/registry.ts";
import { findingsFor } from "../helpers.ts";

const roots: string[] = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const only = (rule: string): Record<string, "off" | "error"> =>
  Object.fromEntries(DIAGNOSTICS.map((d) => [d.id, d.id === rule ? "error" : "off"]));

/** What one rule says of a small project, as `file:line message`. */
const scan = async (rule: string, files: Record<string, string>): Promise<string[]> => {
  const root = mkdtempSync(join(tmpdir(), "phase30-tail-"));
  roots.push(root);
  for (const [name, text] of Object.entries({ "package.json": `{"name":"x","version":"1.0.0"}`, ...files })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const result = await scanProject({ rootDirectory: root, config: { diagnostics: only(rule) } });
  return result.findings.filter((f) => f.diagnostic.endsWith(rule)).map((f) => `${f.normalizedFilePath ?? f.filePath}:${f.line} ${f.message}`);
};

const messages = (rule: string, source: string, options?: Parameters<typeof findingsFor>[2]): string[] =>
  findingsFor(rule, source, options).map((f) => `${f.line} ${f.message}`);

const M = "db/migrations";

describe("migrations read the files before them", () => {
  const rule = "migration-destructive-without-guard";
  const table = `CREATE TABLE users (id int, code text, city text);`;

  test("a second DROP COLUMN IF EXISTS destroys nothing", async () => {
    const found = await scan(rule, {
      [`${M}/0001_a.sql`]: table,
      [`${M}/0002_b.sql`]: `ALTER TABLE "users" DROP COLUMN "code";`,
      [`${M}/0010_c.sql`]: `ALTER TABLE users DROP COLUMN IF EXISTS code;`,
    });
    assert.equal(found.length, 1);
    assert.match(found[0]!, /0002_b/);
  });

  test("the order of the numbers counts, not of the text", async () => {
    const found = await scan(rule, {
      [`${M}/2_b.sql`]: `ALTER TABLE users DROP COLUMN IF EXISTS code;`,
      [`${M}/10_c.sql`]: `ALTER TABLE users DROP COLUMN IF EXISTS code;`,
    });
    assert.equal(found.length, 1);
    assert.match(found[0]!, /2_b/);
  });

  test("still fires when the column came back, was never dropped, or a block may restore it", async () => {
    const drop = `ALTER TABLE users DROP COLUMN IF EXISTS code;`;
    for (const between of [`ALTER TABLE users ADD COLUMN code text;`, `ALTER TABLE users RENAME COLUMN old TO code;`, `DROP TABLE users; ${table}`, `DO $$ BEGIN ALTER TABLE users ADD COLUMN code text; END $$;`]) {
      const found = await scan(rule, { [`${M}/0001_a.sql`]: drop, [`${M}/0002_b.sql`]: between, [`${M}/0003_c.sql`]: drop });
      assert.ok(found.some((f) => f.includes("0003_c")), between);
    }
    const unknown = await scan(rule, { [`${M}/0001_a.sql`]: table, [`${M}/0002_b.sql`]: `ALTER TABLE users DROP COLUMN IF EXISTS logo;` });
    assert.equal(unknown.length, 1);
  });

  test("a rollback section of an earlier file is not replayed", async () => {
    const found = await scan(rule, {
      [`${M}/0001_a.sql`]: `ALTER TABLE users ADD COLUMN code text;\n-- Down\nALTER TABLE users DROP COLUMN code;`,
      [`${M}/0002_b.sql`]: `ALTER TABLE users DROP COLUMN IF EXISTS code;`,
    });
    assert.equal(found.length, 1);
  });

  test("without an order in the file names nothing is assumed", async () => {
    const drop = `ALTER TABLE users DROP COLUMN IF EXISTS code;`;
    assert.equal((await scan(rule, { [`${M}/a.sql`]: drop, [`${M}/b.sql`]: drop })).length, 2);
  });

  test("Prisma folders are read in order too", async () => {
    const found = await scan(rule, {
      [`prisma/migrations/20240101_a/migration.sql`]: `DROP TABLE "Old";`,
      [`prisma/migrations/20240201_b/migration.sql`]: `DROP TABLE IF EXISTS "Old";`,
    });
    assert.equal(found.length, 1);
    assert.match(found[0]!, /20240101_a/);
  });

  test("the columns dropped from one table are one finding, two tables are two", async () => {
    const found = await scan(rule, {
      [`${M}/0001_a.sql`]: `ALTER TABLE users DROP COLUMN code, DROP COLUMN city;\nALTER TABLE users DROP COLUMN zip;\nALTER TABLE orders DROP COLUMN note;`,
    });
    assert.equal(found.length, 2);
    assert.match(found[0]!, /columns `users\.code`, `users\.city`, `users\.zip`/);
    assert.match(found[1]!, /column `orders\.note`/);
  });
});

describe("migration-index-without-concurrently", () => {
  const rule = "migration-index-without-concurrently";
  const index = `CREATE INDEX IF NOT EXISTS users_code ON users USING btree (code);`;

  test("an index that is there already is not built again", async () => {
    const found = await scan(rule, { [`${M}/0001_a.sql`]: index, [`${M}/0002_b.sql`]: index });
    assert.equal(found.length, 1);
    assert.match(found[0]!, /0001_a/);
  });

  test("fires when the index, or the column under it, was dropped in between", async () => {
    for (const between of [`DROP INDEX IF EXISTS users_code;`, `ALTER TABLE users DROP COLUMN code;`]) {
      const found = await scan(rule, { [`${M}/0001_a.sql`]: index, [`${M}/0002_b.sql`]: between, [`${M}/0003_c.sql`]: index });
      assert.equal(found.length, 2, between);
    }
  });

  test("a comment that decides against CONCURRENTLY is taken at its word, a mere mention is not", async () => {
    assert.deepEqual(await scan(rule, { [`${M}/0001_a.sql`]: `-- Plain (non-CONCURRENTLY): the migrator opens a transaction.\n${index}` }), []);
    assert.equal((await scan(rule, { [`${M}/0001_a.sql`]: `-- TODO: this should be CONCURRENTLY\n${index}` })).length, 1);
  });
});

describe("no-async-executor", () => {
  const rule = "no-async-executor";

  test("names the await that can fail", () => {
    const found = messages(rule, `new Promise(async (resolve, reject) => {\n  const x = await load();\n  resolve(x);\n});`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /`await` on line 2 fails.*never settles/);
  });

  test("with no await it speaks of a throw, not of an await", () => {
    const found = messages(rule, `new Promise(async (resolve, reject) => { const rows = query(); resolve(rows.data); });`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /awaits nothing itself/);
    assert.doesNotMatch(found[0]!, /on line/);
  });

  test("silent when nothing in it can fail", () => {
    assert.deepEqual(messages(rule, `new Promise(async (resolve) => { setTimeout(resolve, 100); });`), []);
    assert.deepEqual(messages(rule, `new Promise(async (resolve) => setTimeout(() => resolve(1), 100));`), []);
  });

  test("the callback inside an async executor is the finding when that is where it breaks", () => {
    const found = messages(rule, `new Promise(async (resolve) => {\n  req.on("end", async () => { resolve(await save()); });\n});`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /^2 Nothing passes on a failure/);
  });

  test("a timer that settles the promise changes what is said", () => {
    const found = messages(rule, `new Promise(async (resolve, reject) => { setTimeout(() => reject(new Error("late")), 5000); resolve(await load()); });`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /until the timer settles/);
  });
});

describe("no-constant-condition", () => {
  const rule = "no-constant-condition";

  test("typeof \"array\" beside typeof \"object\" is harmless, alone it is not", () => {
    assert.deepEqual(messages(rule, `if (typeof x == "object" || typeof x == "array") go(x);`), []);
    assert.equal(messages(rule, `if (typeof x == "array") go(x);`).length, 1);
    assert.ok(messages(rule, `if (typeof x == "object" && typeof x == "array") go(x);`).length > 0);
    assert.equal(messages(rule, `if (typeof x == "object" || typeof y == "array") go(x);`).length, 1);
  });

  test("an unquoted typeof followed by the real test is harmless", () => {
    assert.deepEqual(messages(rule, `function f(o) { if (typeof o.a !== undefined && o.a == 1) go(); }`), []);
    assert.deepEqual(messages(rule, `function f(o) { if (typeof o.a !== undefined && o.a) go(); }`), []);
    assert.equal(messages(rule, `function f(o) { if (typeof o.a !== undefined && o.b == 1) go(); }`).length, 1);
    assert.equal(messages(rule, `function f(o) { if (typeof o.a !== undefined && o.a.length > 1) go(); }`).length, 1);
    // `total` may not exist at all, and then the second test throws.
    assert.equal(messages(rule, `if (typeof total !== undefined && total == 1) go();`).length, 1);
  });

  test("a repeated else-if never runs", () => {
    const found = messages(rule, `function f(id) {\n  if (id == 3) a();\n  else if (id == 4) b();\n  else if (id == 3) c();\n}`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /^4 This branch never runs.*line 2/);
    assert.deepEqual(messages(rule, `function f(s) { if (s.next()) a(); else if (s.next()) b(); }`), []);
    assert.deepEqual(messages(rule, `function f(id) { if (id == 3) a(); if (id == 3) b(); }`), []);
  });

  test("a comparison as a statement does nothing", () => {
    const found = messages(rule, `state.db == undefined;`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /`=` was probably meant/);
    assert.deepEqual(messages(rule, `state.db = undefined; const same = a == b; ready && a == b;`), []);
  });
});

describe("no-shadowed-route", () => {
  const rule = "no-shadowed-route";
  const adonis = (body: string): string[] =>
    messages(rule, `import router from "@adonisjs/core/services/router";\n${body}`, { filePath: "/app/start/routes.ts", capabilities: new Set(["node", "adonis"]) });
  const express = (body: string): string[] => messages(rule, `const r = express.Router();\n${body}`, { capabilities: new Set(["node", "express"]) });

  test("AdonisJS: a parameter route before a static one, prefixes included", () => {
    const found = adonis(`router.group(() => {\n  router.get("/:id", [C, "show"]);\n  router.get("/list", [C, "list"]);\n}).prefix("/users");`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /^4 .*\/users\/:id/);
    assert.equal(adonis(`router.group(() => { router.any("/:id", [C, "a"]); }).prefix("/u");\nrouter.group(() => { router.get("/me", [C, "b"]); }).use(auth).prefix("u");`).length, 1);
  });

  test("AdonisJS: silent on other prefixes, constraints and what cannot be read", () => {
    const pair = (first: string, second: string): string => `router.group(() => { router.get("/:id", [C, "a"])${first}; router.get("/list", [C, "b"]); })${second};`;
    for (const body of [
      `router.group(() => { router.get("/:id", h); }).prefix("/a"); router.group(() => { router.get("/list", h); }).prefix("/b");`,
      `router.group(() => { router.get("/list", h); router.get("/:id", h); }).prefix("/a");`,
      pair(`.where("id", /\\d+/)`, `.prefix("/a")`),
      pair("", `.prefix(base)`),
      pair("", `.domain("x.com")`),
      `function one() { router.get("/:id", h); }\nfunction two() { router.get("/list", h); }`,
    ]) assert.deepEqual(adonis(body), [], body);
  });

  test("AdonisJS: a matcher set for the whole app takes the finding back", async () => {
    const routes = `import router from "@adonisjs/core/services/router";\nrouter.get("/:id", [C, "a"]);\nrouter.get("/list", [C, "b"]);`;
    const pkg = `{"name":"x","dependencies":{"@adonisjs/core":"^6.0.0"}}`;
    assert.equal((await scan(rule, { "package.json": pkg, "start/routes.ts": routes })).length, 1);
    const matchers = `import router from "@adonisjs/core/services/router";\nrouter.where("id", router.matchers.number());`;
    assert.deepEqual(await scan(rule, { "package.json": pkg, "start/routes.ts": routes, "start/matchers.ts": matchers }), []);
  });

  test("Express: router.route(path).get(…)", () => {
    assert.equal(express(`r.route("/u/:id").get(show).put(save);\nr.route("/u/me").get(me);`).length, 1);
    assert.deepEqual(express(`r.route("/u/me").get(me);\nr.route("/u/:id").get(show);`), []);
  });

  test("Express: a handler that calls next() is not the end, one that passes an error is", () => {
    assert.deepEqual(express(`r.get("/u/:id", (req, res, next) => { log(req); next(); });\nr.get("/u/me", me);`), []);
    assert.equal(express(`r.get("/u/:id", async (req, res, next) => { try { res.json(await f()); } catch (e) { next(e); } });\nr.get("/u/me", me);`).length, 1);
    assert.deepEqual(messages(rule, `import { checkUser } from "./auth.js";\nconst r = express.Router();\nr.get("*", checkUser);\nr.get("/u/me", me);`, { capabilities: new Set(["express"]) }), []);
  });

  test("a parameter with a separator does not cover a plain word", () => {
    assert.deepEqual(express(`r.get("/u/:from-:to", range);\nr.get("/u/me", me);`), []);
  });
});

describe("no-stateful-global-regex-test", () => {
  const rule = "no-stateful-global-regex-test";

  test("a loop over the items begins each one where the last one matched", () => {
    assert.equal(messages(rule, `const RE = /^a/g;\nfor (const s of list) if (RE.test(s)) keep(s);`).length, 1);
    assert.equal(messages(rule, `const RE = /^a/g;\nfor (let i = 0; i < list.length; i++) { if (RE.test(list[i])) keep(i); }`).length, 1);
  });

  test("walking the matches of one text, and stopping at the first, stay silent", () => {
    for (const source of [
      `const RE = /a/g; let m; while ((m = RE.exec(text))) keep(m);`,
      `const RE = /a/g; for (const s of list) { let m; while ((m = RE.exec(s))) keep(m); }`,
      `const RE = /a/g; for (let m; (m = RE.exec(text)); ) keep(m);`,
      `function has(list) { const re = /a/g; for (const s of list) if (re.test(s)) return true; }`,
      `function f(list) { for (const s of list) { const re = /a/g; if (re.test(s)) keep(s); } }`,
      `function walk(s) { const re = /a/g; let m = re.exec(s); while (m) { keep(m); m = re.exec(s); } }`,
    ]) assert.deepEqual(messages(rule, source), [], source);
  });
});

describe("other rules that missed a form of their own bug", () => {
  test("Content-Length of a request, through a name", () => {
    const rule = "no-string-length-as-content-length";
    assert.equal(messages(rule, `const data = JSON.stringify(order);\nhttps.request({ method: "POST", headers: { "Content-Length": data.length } });`).length, 1);
    assert.deepEqual(messages(rule, `const data = Buffer.from(JSON.stringify(o));\nhttps.request({ headers: { "Content-Length": data.length } });`), []);
    assert.deepEqual(messages(rule, `const data = JSON.stringify(o);\nhttps.request({ headers: { "Content-Length": Buffer.byteLength(data) } });`), []);
  });

  test("a timer delay made of named constants", () => {
    const rule = "no-oversized-timer-delay";
    assert.equal(messages(rule, `const DAY = 24 * 60 * 60 * 1000;\nsetTimeout(expire, 30 * DAY);`).length, 1);
    assert.deepEqual(messages(rule, `const DAY = 24 * 60 * 60 * 1000;\nsetTimeout(expire, 7 * DAY);`), []);
    assert.deepEqual(messages(rule, `let wait = 1e10; wait = 5;\nsetTimeout(expire, wait);`), []);
  });

  test("two toFixed strings put in order", () => {
    const rule = "no-tofixed-as-number";
    assert.equal(messages(rule, `if (paid.toFixed(2) >= due.toFixed(2)) close();`).length, 1);
    assert.deepEqual(messages(rule, `if (paid.toFixed(2) >= 100) close();`), []);
    assert.deepEqual(messages(rule, `if (paid.toFixed(2) === due.toFixed(2)) close();`), []);
  });

  test("a throw in a catch that reads an error nobody declared", () => {
    const rule = "no-throw-literal";
    const found = messages(rule, `try { go(); } catch (e) { throw { status: false, error: ex }; }`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /There is no `ex` here.*called `e`/);
    assert.match(messages(rule, `try { go(); } catch (e) { throw { error: e }; }`)[0]!, /object literal/);
    assert.match(messages(rule, `try { a(); } catch (ex) { try { b(); } catch (e) { throw { error: ex }; } }`)[0]!, /object literal/);
  });

  test("a stub is named, and nothing is said of arithmetic", () => {
    const found = messages("no-unimplemented-stub", `class A { configure() {\n  // TODO: apply rate limits\n} }`);
    assert.equal(found.length, 1);
    assert.match(found[0]!, /`configure` has no body/);
    assert.doesNotMatch(found[0]!, /NaN/);
  });
});
