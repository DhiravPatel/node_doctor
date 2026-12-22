/** Precision pairs measured on the corpus: each silent case was a real finding on correct code. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runTextScan } from "../../src/core/text-scan.ts";
import { migrationDestructiveWithoutGuard } from "../../src/diagnostics/migrations/migration-destructive-without-guard.ts";
import { expectFires, expectSilent } from "../helpers.ts";

const drops = async (content: string, name = "1.sql"): Promise<string[]> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p14-"));
  try {
    await mkdir(join(dir, "migrations"));
    await writeFile(join(dir, "migrations", name), content);
    return (await runTextScan(dir, { textDiagnostics: [migrationDestructiveWithoutGuard] })).map((f) => f.message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("migration-destructive-without-guard: data copied first", () => {
  test("silent on a table rebuild", async () => {
    assert.deepEqual(await drops(`CREATE TABLE "u_new" (id int); INSERT INTO "u_new" (id, a) SELECT id, a FROM "u"; DROP TABLE "u"; ALTER TABLE "u_new" RENAME TO "u";`), []);
  });
  test("silent on a rebuild whose names carry a prefix", async () => {
    const ts = [
      "export class X {",
      "  async up({ q, p }) {",
      '    await q.query(`CREATE TABLE "${p}TMP_u" ("id" int)`);',
      '    await q.query(`INSERT INTO "${p}TMP_u" SELECT * FROM "${p}u";`);',
      '    await q.query(`DROP TABLE "${p}u";`);',
      '    await q.query(`ALTER TABLE "${p}TMP_u" RENAME TO "${p}u"`);',
      "  }",
      "}",
    ].join("\n");
    assert.deepEqual(await drops(ts, "1.ts"), []);
  });
  test("silent on a column whose value moved to another", async () => {
    assert.deepEqual(await drops(`ALTER TABLE r ADD COLUMN ids int[]; UPDATE r SET ids = ARRAY["one_id"] WHERE "one_id" IS NOT NULL; ALTER TABLE r DROP COLUMN "one_id";`), []);
    assert.deepEqual(await drops(`INSERT INTO d (id, body) SELECT id, body FROM e; ALTER TABLE e DROP COLUMN body;`), []);
  });
  test("fires when the copy is partial, lossy, late, or of something else", async () => {
    assert.equal((await drops(`INSERT INTO n SELECT * FROM u WHERE active; DROP TABLE u;`)).length, 1);
    assert.equal((await drops(`DROP TABLE u; INSERT INTO n SELECT * FROM u;`)).length, 1);
    assert.equal((await drops(`INSERT INTO n SELECT * FROM other; DROP TABLE u;`)).length, 1);
    assert.equal((await drops(`UPDATE u SET has_email = email IS NOT NULL; ALTER TABLE u DROP COLUMN email;`)).length, 1);
    assert.equal((await drops(`UPDATE u SET b = a WHERE id > 5; ALTER TABLE u DROP COLUMN a;`)).length, 1);
    assert.equal((await drops(`INSERT INTO d (id) SELECT id FROM e; ALTER TABLE e DROP COLUMN body;`)).length, 1);
  });
  test("fires on a table that only the rollback creates", async () => {
    const ts = 'export class X {\n  async up({ q, p }) {\n    await q.query(`DROP TABLE "${p}usage"`);\n  }\n  async down({ q, p }) {\n    await q.query(`CREATE TABLE "${p}usage" ("id" int)`);\n  }\n}';
    const found = await drops(ts, "1.ts");
    assert.equal(found.length, 1);
    assert.match(found[0]!, /`usage`/);
  });
});

describe("no-dead-async: a function someone else calls", () => {
  const R = "no-dead-async";
  const body = "{ clearInterval(t); }";
  test("silent when it is handed over by name", () => {
    expectSilent(R, `function trigger() { async function closeFunction() ${body} return { closeFunction }; }`);
    expectSilent(R, `async function onMessage() ${body} channel.consume(queue, onMessage);`);
    expectSilent(R, `const C = () => { const next = async () => ${body}; return <a onClick={next} />; };`, { filePath: "c.tsx" });
  });
  test("silent on what Next.js calls", () => {
    expectSilent(R, `export async function getServerSideProps() { return { props: {} }; }`);
    expectSilent(R, `export default async function handler(req, res) { res.json({}); }`, { filePath: "pages/api/x.ts" });
  });
  test("fires when the file only calls or exports it", () => {
    expectFires(R, `async function stop() ${body} stop();`);
    expectFires(R, `async function stop() ${body} module.exports = { stop };`);
    expectFires(R, `export default async function handler(req, res) { res.json({}); }`, { filePath: "src/handler.ts" });
  });
});

describe("no-hardcoded-secret-literal: API documentation", () => {
  const R = "no-hardcoded-secret-literal";
  const value = "k9Zq2LxW8vRt4YbN7mPc3HsD";
  test("silent in a decorator's example, fires outside it", () => {
    expectSilent(R, `class D { @ApiProperty({ example: { clientSecret: "${value}" } }) data; }`);
    expectFires(R, `class D { @Connect({ clientSecret: "${value}" }) data; }`);
    expectFires(R, `const example = { clientSecret: "${value}" };`);
  });
});
