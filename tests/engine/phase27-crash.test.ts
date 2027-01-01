/** A rule that crashes reports nothing, which looks like a clean file. The scan has to say so. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIAGNOSTICS } from "../../src/core/registry.ts";
import { scanProject } from "../../src/core/scan.ts";

const heard = async (run: () => Promise<unknown>): Promise<string> => {
  const write = process.stderr.write;
  let text = "";
  process.stderr.write = ((chunk: unknown) => ((text += String(chunk)), true)) as typeof write;
  try {
    await run();
  } finally {
    process.stderr.write = write;
  }
  return text;
};

describe("a rule that crashes", () => {
  it("is named on stderr, and its file is not cached as clean", async () => {
    const root = await mkdtemp(join(tmpdir(), "nd-p27-crash-"));
    const rule = DIAGNOSTICS.find((d) => d.id === "no-throw-literal")!;
    const create = rule.create;
    try {
      await writeFile(join(root, "package.json"), '{"name":"app","type":"module"}');
      await writeFile(join(root, "a.js"), 'export const f = () => { throw "no"; };\n');
      const scan = () => scanProject({ rootDirectory: root, cache: true, cacheDir: join(root, ".cache") });
      const errors: string[] = [];
      rule.create = () => ({ ThrowStatement: () => { throw new Error("boom"); } });
      const text = await heard(() => scanProject({ rootDirectory: root, cache: true, cacheDir: join(root, ".cache"), onRuleError: (id) => errors.push(id) }));
      assert.match(text, /1 check\(s\) crashed .*no-throw-literal/);
      assert.deepEqual(errors, ["no-throw-literal"]);
      rule.create = create;
      const text2 = await heard(async () => assert.ok((await scan()).findings.some((f) => f.diagnostic === "no-throw-literal")));
      assert.doesNotMatch(text2, /crashed/);
    } finally {
      rule.create = create;
      await rm(root, { recursive: true, force: true });
    }
  });
});
