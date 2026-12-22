/**
 * node.doctor's own regexes run over every file it scans, and a scan deadline
 * cannot interrupt one. A single ambiguous pattern once hung a scan for 14
 * minutes, so the analyzer behind `no-redos-prone-regex` checks this source too.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fg from "fast-glob";
import { parseSync } from "oxc-parser";
import { findExponentialAmbiguity } from "../../src/core/regex-ambiguity.ts";

test("no regex literal in src/ backtracks exponentially", async () => {
  const root = new URL("../../src/", import.meta.url).pathname;
  const files = (await fg("**/*.ts", { cwd: root, absolute: true })).sort();
  let checked = 0;
  const bad: string[] = [];
  for (const file of files) {
    JSON.stringify(parseSync(file, readFileSync(file, "utf8")).program, (_key, value) => {
      if (value?.type === "Literal" && value.regex) {
        checked++;
        if (findExponentialAmbiguity(value.regex.pattern, value.regex.flags)) bad.push(`${file}: /${value.regex.pattern}/`);
      }
      return typeof value === "bigint" ? String(value) : value;
    });
  }
  assert.ok(checked > 200, `expected to find the source's regexes, saw ${checked}`);
  assert.deepEqual(bad, []);
});
