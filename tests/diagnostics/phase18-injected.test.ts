/** Services handed in through a constructor or container, and request text followed into shells and code. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";

const found = async (files: Record<string, string>, rule = "no-tainted-sink-via-helper"): Promise<string[]> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p18-"));
  try {
    for (const [name, code] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === rule).map((f) => `${f.normalizedFilePath}: ${f.message}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const SERVICE = `export class Users { async find(id: string) { return db.execQuery("SELECT * FROM t WHERE id = '" + id + "'"); } }`;
const nest = (members: string, call = "this.users.find(id)", load = `import { Users } from "./users";`): string =>
  `import { Controller, Get, Param } from "@nestjs/common"; ${load}
@Controller("x") export class XController { ${members} @Get(":id") async one(@Param("id") id: string) { return ${call}; } }`;

describe("an injected service is followed to its class", () => {
  const cases: Record<string, string> = {
    "a parameter property": nest(`constructor(private readonly users: Users) {}`),
    "a type-only import": nest(`constructor(private readonly users: Users) {}`, undefined, `import type { Users } from "./users";`),
    "assigned in the constructor": nest(`private users: Users; constructor(users: Users) { this.users = users; }`),
    "created in the constructor": nest(`private users; constructor() { this.users = new Users(); }`),
    "a typed field": nest(`@Inject() declare users: Users;`),
    "a field with an empty default": nest(`private users: Users = null; constructor(u: Users) { this.users = u; }`),
    "a container": nest("", "Container.get(Users).find(id)"),
    "an awaited container": nest("", "(await this.app.container.make(Users)).find(id)"),
    "a typed parameter": nest("", "load(id, new Users())", `import { Users } from "./users"; const load = (id: string, users: Users) => users.find(id);`),
    "a dynamic import": nest("", `new (await import("./users")).Users().find(id)`, ""),
  };
  for (const [name, code] of Object.entries(cases)) {
    test(name, async () => {
      const messages = await found({ "x.controller.ts": code, "users.ts": SERVICE });
      assert.equal(messages.length, 1, messages.join("\n"));
      assert.match(messages[0]!, /^users\.ts: `id` is request text.*SQL injection \(x\.controller\.ts:one → .*users\.ts:find\)/);
    });
  }

  test("an overload signature is not the body", async () => {
    const service = SERVICE.replace("async find(id: string) {", "find(id: string): Promise<any>; async find(id: string) {");
    assert.equal((await found({ "x.controller.ts": nest(`constructor(private users: Users) {}`), "users.ts": service })).length, 1);
  });
});

describe("an injected value that names no single class is not guessed", () => {
  const cases: Record<string, Record<string, string>> = {
    "an interface": { "x.controller.ts": nest(`constructor(private users: Users) {}`), "users.ts": `export interface Users { find(id: string): any }\n${SERVICE.replace("class Users", "class SqlUsers")}` },
    "an abstract method": { "x.controller.ts": nest(`constructor(private users: Users) {}`), "users.ts": `export abstract class Users { abstract find(id: string): any }\n${SERVICE.replace("class Users", "class SqlUsers extends Users")}` },
    "a field given two different values": { "x.controller.ts": nest(`private users; constructor() { this.users = new Users(); this.users = fake(); }`), "users.ts": SERVICE },
    "a map that is not a container": { "x.controller.ts": nest("", "cache.get(Users).find(id)"), "users.ts": SERVICE },
  };
  for (const [name, files] of Object.entries(cases)) test(name, async () => assert.deepEqual(await found(files), []));
});

describe("a NestJS parameter is request text only when nothing checks it", () => {
  const app = (param: string, value: string): Record<string, string> => ({
    "x.controller.ts": `import { Controller, Post, Body, Param, Query, ParseUUIDPipe } from "@nestjs/common"; import { Users } from "./users"; import { Dto } from "./dto";
@Controller("x") export class XController { constructor(private users: Users) {} @Post() async one(${param}) { return this.users.find(${value}); } }`,
    "users.ts": SERVICE,
    "dto.ts": `export class Dto { @IsUUID() id: string }`,
  });
  const fires: [string, string][] = [
    [`@Query("q") q: string`, "q"],
    [`@Query("q") q = ""`, "q"],
    [`@Body() body: any`, "body.id"],
    [`@Body() body: Record<string, string>`, "body.id"],
    [`@Body() body: { id: string }`, "body.id"],
  ];
  const silent: [string, string][] = [
    [`@Param("id", ParseUUIDPipe) id: string`, "id"],
    [`@Param("id", new ParseUUIDPipe()) id: string`, "id"],
    [`@Param("id") id: number`, "id"],
    [`@Body() body: Dto`, "body.id"],
    [`@CurrentUser() user: any`, "user.id"],
    [`@Param("id") id: string`, "Number(id)"],
  ];
  for (const [param, value] of fires) test(`fires: ${param}`, async () => assert.equal((await found(app(param, value))).length, 1));
  for (const [param, value] of silent) test(`silent: ${param} → ${value}`, async () => assert.deepEqual(await found(app(param, value)), []));
});

describe("request text is followed into shells and code", () => {
  const app = (sink: string, value = "req.body.v", before = ""): Record<string, string> => ({
    "app.js": `const express = require("express"); const { run } = require("./run"); const app = express();\napp.post("/x", async (req, res) => { ${before} res.json(await run(${value})); });`,
    "run.js": `const cp = require("child_process"); const { exec, spawn } = cp; const vm = require("vm");\nexports.run = async (v) => { ${sink} };`,
  });
  const fires: [string, RegExp, Record<string, string>][] = [
    ["exec with the whole command", /`v`.*command injection/, app("return exec(v);")],
    ["exec with a built command", /`v`.*command injection/, app("return cp.execSync(`ping ${v}`);")],
    ["a command held in a variable", /`v`.*command injection/, app(`let cmd = "ping "; cmd += v; return exec(cmd);`)],
    ["a command built by the caller", /`v`.*command injection/, app("return exec(v);", "`ping ${req.body.host}`")],
    ["spawn with a shell", /`v`.*command injection/, app(`return spawn("ping", [v], { shell: true });`)],
    ["eval", /`v`.*arbitrary code execution/, app("return eval(v);")],
    ["new Function", /`v`.*arbitrary code execution/, app(`return new Function("a", "return " + v)(1);`)],
    ["vm", /`v`.*arbitrary code execution/, app("return vm.runInNewContext(v);")],
    ["a value wrapped for LIKE", /`like`.*SQL injection/, app("const like = `%${v}%`; return db.query(\"SELECT * FROM t WHERE a LIKE '\" + like + \"'\");")],
  ];
  for (const [name, message, files] of fires) {
    test(`fires: ${name}`, async () => {
      const messages = await found(files);
      assert.equal(messages.length, 1, messages.join("\n"));
      assert.match(messages[0]!, message);
    });
  }

  const silent: Record<string, Record<string, string>> = {
    "spawn without a shell": app(`return spawn("ping", [v]);`),
    "a converted value": app("return exec(`kill ${v}`);", "Number(req.body.v)"),
    "a value checked by the caller": app("return exec(`ping ${v}`);", "req.body.v", "if (!/^[a-z.]+$/.test(req.body.v)) return res.end();"),
    "a value checked by the helper": app("if (!HOSTS.includes(v)) return; return exec(`ping ${v}`);"),
    "a quoted value": app("return exec(`ping ${shellQuote.quote([v])}`);"),
    "a row looked up by the value": app("return exec(`ping ${v}`);", "(await db.hosts.findById(req.params.id)).name"),
    "a regular expression": app("return /a/.exec(v);"),
    "exec from another library": { ...app("return exec(v);"), "run.js": `import { exec } from "tiny-pg"; export const run = (v) => exec(v);` },
  };
  for (const [name, files] of Object.entries(silent)) test(`silent: ${name}`, async () => assert.deepEqual(await found(files), []));
});

test("blocking work behind an injected service is found", async () => {
  const messages = await found(
    { "x.controller.ts": nest(`constructor(private users: Users) {}`), "users.ts": `import { readFileSync } from "node:fs"; export class Users { find(id: string) { return readFileSync("/data/" + id, "utf8"); } }` },
    "no-sync-io-reachable-from-handler",
  );
  assert.equal(messages.length, 1, messages.join("\n"));
});
