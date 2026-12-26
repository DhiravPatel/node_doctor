/**
 * Phase 24 made scans cheaper by doing each piece of work once. These tests hold the
 * short cuts to the answers of the plain algorithm they replaced.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSource, TRIAL_LIMITS } from "../../src/core/parse.ts";
import { attachParents, childNodes, collectDescendants, walk } from "../../src/core/walk.ts";
import { resolveScopes } from "../../src/core/scope.ts";
import { computeTaint } from "../../src/core/taint.ts";
import { collectRequestHandlers } from "../../src/core/request-path.ts";
import { buildProjectGraph, collectModuleFacts, type ModuleFacts } from "../../src/core/graph.ts";
import { isTestFile } from "../../src/core/test-file.ts";
import type { AstNode } from "../../src/core/types.ts";

const programOf = (text: string): AstNode => {
  const { program } = parseSource("/p/a.ts", text);
  attachParents(program);
  return program;
};

const factsOf = (filePath: string, text: string): ModuleFacts => {
  const { program } = parseSource(filePath, text);
  attachParents(program);
  const scope = resolveScopes(program);
  return collectModuleFacts(filePath, filePath.slice("/p/".length), program, scope, collectRequestHandlers(program, scope), text, computeTaint(program, scope));
};

/** What a traversal means, written the obvious way. */
const plainOrder = (node: AstNode, parent: AstNode | null, out: Array<[string, AstNode, AstNode | null]>): void => {
  out.push(["enter", node, parent]);
  for (const child of childNodes(node)) plainOrder(child, node, out);
  out.push(["exit", node, parent]);
};

const SOURCE = `
import { a } from "./a";
class B { static x = a; @Dec() m({ id }: P, ...rest) { for (const r of rest) { try { this.x = [, r?.y] } catch {} } } }
export const f = async (req) => \`\${await g(req.body)}\`;
`;

test("walk visits a whole file, a subtree and a file with exits in the same order", () => {
  const program = programOf(SOURCE);
  const cls = (program.body as AstNode[])[1]!;
  for (const root of [program, cls]) {
    const wanted: Array<[string, AstNode, AstNode | null]> = [];
    plainOrder(root, null, wanted);

    const both: typeof wanted = [];
    walk(root, { enter: (n, p) => both.push(["enter", n, p]), exit: (n, p) => both.push(["exit", n, p]) });
    assert.equal(both.length, wanted.length);
    assert.ok(both.every(([kind, n, p], i) => kind === wanted[i]![0] && n === wanted[i]![1] && p === wanted[i]![2]));

    const entered: typeof wanted = [];
    walk(root, { enter: (n, p) => entered.push(["enter", n, p]) });
    const enters = wanted.filter(([kind]) => kind === "enter");
    assert.equal(entered.length, enters.length);
    assert.ok(entered.every(([, n, p], i) => n === enters[i]![1] && p === enters[i]![2]));

    const all = collectDescendants(root, () => true);
    assert.deepEqual(all.map((n) => n.start), enters.slice(1).map(([, n]) => n.start));
    assert.equal(collectDescendants(root, () => true, undefined, true)[0], root);
  }
  assert.equal(cls.parent, program, "walking a subtree must not cut it off");
});

test("walks of two files may interleave and nest", () => {
  const one = programOf("a(b);");
  const two = programOf("c(d(e));");
  const names: string[] = [];
  const name = (n: AstNode): void => void (n.type === "Identifier" && names.push(String(n.name)));
  walk(one, {
    enter: (n) => {
      name(n);
      if (n.type === "CallExpression") walk(two, { enter: name });
    },
  });
  assert.deepEqual(names, ["c", "d", "e", "a", "b"]);
});

test("a test file is remembered by its path as well as its tree", () => {
  const program = programOf(`it("works", () => {});`);
  assert.equal(isTestFile(program, "src/a.ts"), false);
  assert.equal(isTestFile(program, "src/a.test.ts"), true);
  assert.equal(isTestFile(program, "src/a.ts"), false);
});

test("taint still needs several rounds when a value is used above where it is set", () => {
  const program = programOf(`
    function h(req) { let a, b, c; for (;;) { c = b; b = a; a = req.body.x; } }
    function clean() { const a = 1; const b = a; return b; }
  `);
  const scope = resolveScopes(program);
  const tainted = computeTaint(program, scope);
  const read = (name: string, last: boolean): boolean => {
    const ids = collectDescendants(program, (n) => n.type === "Identifier" && n.name === name);
    return tainted.hasRef(last ? ids.at(-1) : ids[0]);
  };
  assert.deepEqual(["a", "b", "c"].map((n) => read(n, false)), [true, true, true]);
  assert.deepEqual(["a", "b"].map((n) => read(n, true)), [false, false]);
});

test("import cycles are the edges whose target can reach back", () => {
  // A small fixed generator, so a failure can be reproduced.
  let seed = 7;
  const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 60; round++) {
    const size = 2 + random(9);
    const edges = Array.from({ length: size }, () => new Set(Array.from({ length: random(4) }, () => random(size))));
    const files = edges.map((_, i) => `/p/m${i}.js`);
    const graph = buildProjectGraph(
      edges.map((targets, i) => factsOf(files[i]!, `${[...targets].map((t) => `import { x as x${t} } from "./m${t}.js";`).join("\n")}\nexport const x = 1;`)),
    );
    const reaches = (from: number, to: number, seen = new Set<number>()): boolean =>
      [...edges[from]!].some((n) => n === to || (!seen.has(n) && reaches(n, to, seen.add(n))));
    let any = false;
    for (let from = 0; from < size; from++) {
      for (let to = 0; to < size; to++) {
        const wanted = from !== to && edges[from]!.has(to) && reaches(to, from);
        any ||= wanted;
        assert.equal(graph.isCycleEdge(files[from]!, files[to]!), wanted, `round ${round}: ${from} -> ${to}`);
      }
    }
    assert.equal(graph.hasCycles(), any);
  }
});

// Files that could overflow the parser are first parsed in another process. What that
// process answers must depend on the file, never on how busy the machine is.
const largeAndHealthy = (note: string): string => `${Array.from({ length: 3_000 }, (_, i) => `export const a${i} = (b) => (b ? { c: [b] } : null);`).join("\n")}\n// ${note}`;
/** The parser takes quadratic time over these. */
const slowToParse = (note: string): string => `${"\\".repeat(200_000)} ${note}`;

/** Put a script in front of Node for the trial processes, and count how often it ran. */
const withTrialScript = (script: string, run: (started: () => number) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), "nd-trial-"));
  const node = process.execPath;
  const limits = { ...TRIAL_LIMITS };
  writeFileSync(join(dir, "count"), "");
  writeFileSync(join(dir, "node"), `#!/bin/sh\necho x >> "${join(dir, "count")}"\n${script.replace("NODE", `"${node}"`)}\n`);
  chmodSync(join(dir, "node"), 0o755);
  try {
    process.execPath = join(dir, "node");
    run(() => readFileSync(join(dir, "count"), "utf8").split("x").length - 1);
  } finally {
    process.execPath = node;
    Object.assign(TRIAL_LIMITS, limits);
    rmSync(dir, { recursive: true, force: true });
  }
};

const posix = { skip: process.platform === "win32" };

test("a slow machine does not make a healthy file disappear, nor the ones after it", posix, () => {
  withTrialScript('sleep 4\nexec NODE "$@"', (started) => {
    for (const note of ["first", "second"]) {
      const result = parseSource("a.ts", largeAndHealthy(note));
      assert.deepEqual(result.errors, []);
      assert.equal((result.program.body as unknown[]).length, 3_000);
    }
    assert.equal(started(), 2);
  });
});

test("a trial that got no answer is reported as such, and not held against the file", posix, () => {
  withTrialScript("exec sleep 30", () => {
    TRIAL_LIMITS.wallMs = 200;
    const result = parseSource("a.ts", largeAndHealthy("stuck"));
    assert.equal(result.parseFailed, true);
    assert.match(result.errors[0]!, /could not finish.*run the scan again/);
  });
  assert.equal(parseSource("a.ts", largeAndHealthy("stuck")).parseFailed, false);
});

test("a trial killed or broken from outside is no proof against the file", posix, () => {
  for (const script of ["kill -KILL $$", "exit 1"]) {
    withTrialScript(`[ -f "$0.again" ] && exec NODE "$@"\ntouch "$0.again"\n${script}`, (started) => {
      assert.equal(parseSource("a.ts", largeAndHealthy(script)).parseFailed, false);
      assert.equal(started(), 2);
    });
  }
});

test("a file that uses up the CPU limit is refused, and a folder of them has a bounded cost", posix, () => {
  withTrialScript('exec NODE "$@"', (started) => {
    Object.assign(TRIAL_LIMITS, { cpuMs: 1_000, overruns: 2 });
    for (const note of ["one", "two", "one"]) {
      assert.match(parseSource("a.ts", slowToParse(note)).errors[0]!, /more than 1 s of CPU time/);
    }
    assert.equal(started(), 2, "the answer for a refused file is remembered");
    assert.match(parseSource("a.ts", slowToParse("three")).errors[0]!, /2 other files already/);
    assert.equal(started(), 2);
  });
});
