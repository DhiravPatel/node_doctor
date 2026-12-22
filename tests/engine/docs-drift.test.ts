/**
 * Drift guards for user-facing documentation.
 *
 * The README's per-category table was hand-maintained and had drifted to a
 * total of 113 against a registry of 200, and four places (README, website,
 * two source docblocks) told users to run the UNSCOPED `node-doctor` package —
 * a name this project does not own, so following the docs would have executed
 * whatever a stranger publishes under it. Both are checked here so they cannot
 * silently regress.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { DIAGNOSTICS } from "../../src/core/registry.ts";
import { ALL_TEXT_DIAGNOSTICS } from "../../src/diagnostics/text-diagnostics.ts";
import { CATEGORIES } from "../../src/core/types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): Promise<string> => readFile(join(ROOT, rel), "utf8");

test("README category table matches the registry", async () => {
  const readme = await read("README.md");
  const actual = new Map<string, number>(CATEGORIES.map((c) => [c, 0]));
  for (const d of [...DIAGNOSTICS, ...ALL_TEXT_DIAGNOSTICS]) actual.set(d.category, (actual.get(d.category) ?? 0) + 1);

  for (const category of CATEGORIES) {
    const row = readme.match(new RegExp(`^\\| \\*\\*${category}\\*\\* \\|.*\\| (\\d+) \\|$`, "m"));
    assert.ok(row, `README has no table row for ${category}`);
    assert.equal(Number(row[1]), actual.get(category), `README count for ${category} is stale`);
  }
});

test("README headline diagnostic count matches the registry", async () => {
  const readme = await read("README.md");
  const total = DIAGNOSTICS.length + ALL_TEXT_DIAGNOSTICS.length;
  const claims = [...readme.matchAll(/\*\*(\d+) diagnostics\*\*/g)].map((m) => Number(m[1]));
  assert.ok(claims.length > 0, "README no longer states a diagnostic count");
  for (const n of claims) assert.equal(n, total, `README claims ${n} diagnostics, registry has ${total}`);
});

test("user-facing docs never point at the unscoped package name", async () => {
  const files = [
    "README.md",
    "skill/SKILL.md",
    "web/src/pages/AgentPage.tsx",
    "web/src/pages/InstallPage.tsx",
    "src/api.ts",
    "src/mcp/server.ts",
    "src/adapters/eslint.ts",
    "src/adapters/oxlint.ts",
  ];
  const unscoped = [
    /from ["']node-doctor(\/[a-z]+)?["']/,
    /["']node-doctor["'],\s*["']mcp["']/,
    /npx (--yes )?node-doctor\b/,
  ];
  for (const file of files) {
    const text = await read(file);
    for (const pattern of unscoped) {
      assert.doesNotMatch(text, pattern, `${file} references the unscoped package (${pattern})`);
    }
  }
});
