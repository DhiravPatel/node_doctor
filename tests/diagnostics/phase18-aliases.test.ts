/** Imports through `tsconfig` paths, `baseUrl` and package.json `imports`, and what they connect. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { buildImpactGraph } from "../../src/core/impact.ts";
import { scanProject } from "../../src/core/scan.ts";

const inProject = async <T>(files: Record<string, unknown>, run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p18a-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Where `specifier` leads from `from`, relative to the project. */
const resolved = (files: Record<string, unknown>, specifier: string, from = "src/a.ts"): Promise<string | null> =>
  inProject({ "src/a.ts": "export const a = 1;", "src/lib/user.ts": "export const user = 1;", ...files }, async (dir) => {
    const path = (await buildImpactGraph(dir)).resolveImport(specifier, join(dir, from));
    return path === null ? null : path.slice(dir.length + 1);
  });

const paths = (map: Record<string, string[]>, rest: object = {}): object => ({ compilerOptions: { paths: map, ...rest } });

describe("an alias leads to its file", () => {
  const cases: [string, Record<string, unknown>, string, string?][] = [
    ["tsconfig paths", { "tsconfig.json": paths({ "@/*": ["./src/*"] }) }, "@/lib/user"],
    ["paths relative to baseUrl", { "tsconfig.json": paths({ "@/*": ["lib/*"] }, { baseUrl: "./src" }) }, "@/user"],
    ["an exact path", { "tsconfig.json": paths({ user: ["./src/lib/user.ts"] }) }, "user"],
    ["the longest prefix", { "tsconfig.json": paths({ "@/*": ["./other/*"], "@/lib/*": ["./src/lib/*"] }) }, "@/lib/user"],
    ["a second target", { "tsconfig.json": paths({ "@/*": ["./generated/*", "./src/*"] }) }, "@/lib/user"],
    ["baseUrl alone", { "tsconfig.json": { compilerOptions: { baseUrl: "./src" } } }, "lib/user"],
    ["paths from an extended config", { "tsconfig.json": { extends: "./config/base" }, "config/base.json": paths({ "@/*": ["../src/*"] }) }, "@/lib/user"],
    ["a referenced config", { "tsconfig.json": { files: [], references: [{ path: "./tsconfig.app.json" }] }, "tsconfig.app.json": paths({ "@/*": ["./src/*"] }) }, "@/lib/user"],
    ["comments and trailing commas", { "tsconfig.json": `{ // app\n "compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, }` }, "@/lib/user"],
    ["jsconfig", { "jsconfig.json": paths({ "@/*": ["./src/*"] }) }, "@/lib/user"],
    ["package imports", { "package.json": { name: "x", imports: { "#lib/*": "./src/lib/*.js" } } }, "#lib/user"],
    ["package imports by condition", { "package.json": { name: "x", imports: { "#lib/*": { types: "./types/*.d.ts", default: "./src/lib/*.js" } } } }, "#lib/user"],
    ["package imports of compiled files", { "package.json": { name: "x", imports: { "#lib/*": "./dist/lib/*.js" } } }, "#lib/user"],
    ["a folder written in another case", { "package.json": { name: "x", imports: { "#lib/*": "./src/LIB/*.js" } } }, "#lib/user"],
  ];
  for (const [name, files, specifier] of cases) test(name, async () => assert.equal(await resolved(files, specifier), "src/lib/user.ts"));
});

describe("anything else stays outside the project", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["a package", { "tsconfig.json": paths({ "@/*": ["./src/*"] }) }, "express"],
    ["a scoped package that looks like an alias", { "tsconfig.json": paths({ "@/*": ["./src/*"] }) }, "@acme/lib"],
    ["an alias with no file behind it", { "tsconfig.json": paths({ "@/*": ["./src/*"] }) }, "@/lib/missing"],
    ["no configuration", {}, "@/lib/user"],
    ["an unreadable configuration", { "tsconfig.json": "{ nope" }, "@/lib/user"],
    ["a config that extends itself", { "tsconfig.json": { extends: "./tsconfig.json" } }, "@/lib/user"],
  ];
  for (const [name, files, specifier] of cases) test(name, async () => assert.equal(await resolved(files, specifier), null));
});

test("a request is followed through aliases", async () => {
  const files = {
    "package.json": { name: "x", type: "module", imports: { "#services/*": "./app/services/*.js" }, dependencies: { express: "4" } },
    "app/routes.ts": `import express from "express"; import { Users } from "#services/users"; const app = express(); app.post("/x", async (req, res) => { res.json(await new Users().find(req.body.id)); });`,
    "app/services/users.ts": `export class Users { async find(id: string) { return db.execQuery("SELECT * FROM t WHERE id = '" + id + "'"); } }`,
  };
  const found = await inProject(files, async (dir) => (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === "no-tainted-sink-via-helper"));
  assert.deepEqual(found.map((f) => f.normalizedFilePath), ["app/services/users.ts"]);
});

describe("import cycles through aliases", () => {
  const cycle = (a: string, b: string): Promise<string[]> =>
    inProject({ "tsconfig.json": paths({ "@/*": ["./src/*"] }), "src/a.ts": a, "src/b.ts": b }, async (dir) =>
      (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === "no-circular-imports").map((f) => `${f.normalizedFilePath}: ${f.message}`),
    );
  const B = `import { a } from "@/a"; export class B { run() { return a(); } }`;

  test("fires on a base class", async () => {
    const found = await cycle(`import { B } from "@/b"; export const a = () => 1; export class A extends B {}`, B);
    assert.equal(found.length, 1, found.join("\n"));
    assert.match(found[0]!, /^src\/a\.ts:.*`B` is read while this module loads/);
  });
  test("fires on a class injected into a decorated constructor", async () => {
    assert.equal((await cycle(`import { B } from "@/b"; export const a = () => 1; @Injectable() export class A { constructor(private b: B) {} }`, B)).length, 1);
  });
  test("silent when the use waits for a call", async () => assert.deepEqual(await cycle(`import { B } from "@/b"; export const a = () => new B();`, B), []));
  test("silent on a type in a method that has no decorator", async () => {
    assert.deepEqual(await cycle(`import { B } from "./b"; export const a = () => 1; @Injectable() export class A { run(b: B) {} }`, B), []);
  });
  test("silent on a type alias, even in a decorated constructor", async () => {
    assert.deepEqual(await cycle(`import { Props } from "./b"; export const a = () => 1; @Injectable() export class A { constructor(p: Props) {} }`, `${B} export type Props = { x: 1 };`), []);
  });
  test("still fires on a type in a decorated method", async () => {
    assert.equal((await cycle(`import { B } from "./b"; export const a = () => 1; @Controller() export class A { @Post() run(b: B) {} }`, B)).filter((f) => f.startsWith("src/a.ts")).length, 1);
  });
});
