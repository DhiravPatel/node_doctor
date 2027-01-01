/** Precision pairs measured on the corpus: each silent case was a real finding on correct code. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent } from "../helpers.ts";

const cycles = async (files: Record<string, string>): Promise<Record<string, string>> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p15-"));
  try {
    await Promise.all(Object.entries(files).map(([name, code]) => writeFile(join(dir, name), code)));
    const { findings } = await scanProject({ rootDirectory: dir });
    return Object.fromEntries(findings.filter((f) => f.diagnostic === "no-circular-imports").map((f) => [f.normalizedFilePath, f.message]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

// Two names from `b`, so that the import of one name in `b` is the one to remove, and the one shown.
const A = `import { b, more } from "./b"; export class A { run() { return [b(), more()]; } } export const a = 1;`;

describe("no-circular-imports: what TypeScript erases is not a cycle", () => {
  for (const [name, code] of Object.entries({
    "a parameter type": `import { A } from "./a"; export const b = (x?: A) => x;`,
    "a cast and typeof": `import { A, a } from "./a"; export const b = (x?: unknown) => x as A | typeof a;`,
    "implements": `import { A } from "./a"; export class B implements A { run() { return 1; } } export const b = () => 1;`,
    "an unused import": `import { A } from "./a"; export const b = () => 1;`,
  })) {
    test(`silent on ${name}`, async () => assert.deepEqual(await cycles({ "a.ts": A, "b.ts": code }), {}));
  }

  test("JavaScript erases nothing", async () => {
    assert.deepEqual(Object.keys(await cycles({ "a.js": A, "b.js": `import { A } from "./a"; export const b = () => 1;` })).sort(), ["b.js"]);
  });

  test("an erased import beside a real one of the same file is not reported twice", async () => {
    const found = await cycles({ "a.ts": A, "b.ts": `import { a } from "./a"; export const b = () => a;` });
    assert.deepEqual(Object.keys(found).sort(), ["b.ts"]);
  });
});

describe("no-circular-imports: the message says when the import is read", () => {
  const b = async (code: string): Promise<string> => (await cycles({ "a.ts": A, "b.ts": code }))["b.ts"] ?? "";

  for (const [name, code] of Object.entries({
    "extends": `import { A } from "./a"; export class B extends A {} export const b = () => 1;`,
    "a static field": `import { A } from "./a"; export class B { static x = new A(); } export const b = () => 1;`,
    "a top-level constant": `import { a } from "./a"; export const c = a + 1; export const b = () => 1;`,
    "a function called on the spot": `import { a } from "./a"; (function () { console.log(a); })(); export const b = () => 1;`,
    "a decorated constructor, whose types are emitted": `import { A } from "./a"; @Injectable() export class B { constructor(private x: A) {} } export const b = () => 1;`,
  })) {
    test(`load time: ${name}`, async () => assert.match(await b(code), /is read while this module loads/));
  }

  test("call time: an exported function is hoisted, a constant holding one is not", async () => {
    const use = `import { a } from "./a"; export const c = a; export const b = () => 1;`;
    const at = async (a: string): Promise<string> => (await cycles({ "a.ts": `import { b, more } from "./b"; export const c = () => more(); ${a}`, "b.ts": use }))["b.ts"] ?? "";
    assert.match(await at(`export function a() { return b(); }`), /It loads today/);
    assert.match(await at(`export const a = () => b();`), /is read while this module loads/);
  });

  for (const [name, code] of Object.entries({
    "inside a function": `import { a } from "./a"; export const b = () => a;`,
    "an instance field": `import { A } from "./a"; export class B { x = new A(); } export const b = () => 1;`,
    "a re-export": `import { a } from "./a"; export { a }; export const b = () => 1;`,
    "a type in a decorated class's method body": `import { a, A } from "./a"; @Injectable() export class B { f() { const x = a as unknown as A; return x; } } export const b = () => 1;`,
  })) {
    test(`call time: ${name}`, async () => assert.match(await b(code), /It loads today/));
  }
});

describe("require-jwt-algorithms-allowlist: a shared secret has no public key to confuse", () => {
  const R = "require-jwt-algorithms-allowlist";
  const JWT = { capabilities: ["jsonwebtoken"] };
  const verify = (key: string, before = "") => `import jwt from "jsonwebtoken"; ${before} export const check = (t) => jwt.verify(t, ${key});`;

  test("silent on a shared secret", () => {
    for (const key of ["jwtSecret", "process.env.JWT_SECRET", "config.jwt.secret", "process.env.JWT_SECRET || 'dev'", "String(jwtSecret)", "JWT_SECRET!"]) {
      expectSilent(R, verify(key), JWT);
    }
    expectSilent(R, verify("key", "const key = process.env.JWT_SECRET;"), JWT);
  });

  test("fires on a public or unknown key", () => {
    for (const key of ["publicKey", "process.env.JWT_PUBLIC_KEY", "config.publicKeySecret", "getKey", "process.env.JWT_SECRET || publicKey", "'-----BEGIN PUBLIC KEY-----'"]) {
      expectFires(R, verify(key), JWT);
    }
  });
});

describe("require-pagination-limit: one owner, and methods that are not Prisma's", () => {
  const R = "require-pagination-limit";
  const PRISMA = { capabilities: ["prisma"] };
  const find = (where: string) => `export const f = async (req, id, userId, x) => prisma.credential.findMany({ where: ${where} });`;

  test("silent on an owner reached with `?.`", () => { expectSilent(R, find("{ type: 'zoom', userId: req.session?.user.id }"), PRISMA); });
  test("silent when either spread names an owner", () => { expectSilent(R, find("{ ...(id ? { id } : { userId }), app: x }"), PRISMA); });
  test("fires when one spread names nothing", () => { expectFires(R, find("{ ...(id ? { id } : { enabled: true }) }"), PRISMA); });
  test("fires on an optional spread", () => { expectFires(R, find("{ ...(id && { id }) }"), PRISMA); });
  test("silent on one account's rows", () => { expectSilent(R, find("{ user: { email: x } }"), PRISMA); });
  test("fires on a guest's rows", () => { expectFires(R, find("{ attendees: { email: x } }"), PRISMA); });

  test("follows a constant filter", () => {
    expectSilent(R, `export const f = async (userId) => { const where = { userId, active: true }; return prisma.key.findMany({ where }); };`, PRISMA);
    expectFires(R, `export const f = async () => { const where = { active: true }; return prisma.key.findMany({ where }); };`, PRISMA);
  });

  test("silent on the project's own method, not on Prisma options", () => {
    expectSilent(R, `export const f = async (orgId) => prismaOptionRepository.findMany({ orgId });`, PRISMA);
    expectFires(R, `export const f = async () => prismaOptionRepository.findMany({ orderBy: { id: "asc" } });`, PRISMA);
  });
});

describe("no-unbounded-promise-all: signing a URL opens nothing", () => {
  const R = "no-unbounded-promise-all";
  const all = (body: string) => `export const f = async (rows) => Promise.all(rows.map(async (key) => ${body}));`;

  test("silent on the AWS presigner", () => {
    expectSilent(R, all("getSignedUrl(client, new GetObjectCommand({ Key: key }))"));
    expectSilent(R, all("({ key, url: await s3Service.generatePresignedLeadGetUrl(key) })"));
  });
  test("fires on signing that is a request, and on real work beside it", () => {
    expectFires(R, all("supabase.storage.from('x').createSignedUrl(key, 60)"));
    expectFires(R, all("bucket.file(key).getSignedUrl({ action: 'read' })"));
    expectFires(R, all("{ await s3.send(key); return getSignedUrl(client, key); }"));
  });
});
