/**
 * `let`/`const`/`class` belong to their block. They used to be hoisted to the
 * function, so the first `const url` in a function answered for every other one.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseSource } from "../../src/core/parse.ts";
import { resolveScopes } from "../../src/core/scope.ts";
import { collectDescendants, attachParents } from "../../src/core/walk.ts";
import { lintSource } from "../../src/core/scan.ts";
import { noPathTraversal } from "../../src/diagnostics/security/no-path-traversal.ts";

/** What each `use(name)` in `source` resolves to: the source text of its initializer, or its kind. */
const uses = (source: string): (string | null)[] => {
  const { program } = parseSource("a.ts", source);
  attachParents(program!);
  const scope = resolveScopes(program!);
  return collectDescendants(program!, (n) => n.type === "CallExpression" && n.callee?.name === "use").map((call) => {
    const binding = scope.resolveIdentifier(call.arguments[0]);
    if (!binding) return null;
    return binding.initNode ? source.slice(binding.initNode.start, binding.initNode.end) : binding.kind;
  });
};

describe("block scopes", () => {
  test("sibling and nested blocks keep their own variables", () => {
    assert.deepEqual(uses(`function f() { if (x) { const a = 1; use(a); } else { const a = 2; use(a); } const a = 3; use(a); { let a = 4; use(a); } }`), ["1", "2", "3", "4"]);
  });
  test("for heads, switch cases and catch bodies are scopes", () => {
    assert.deepEqual(uses(`function f() { for (const r of xs) use(r); for (const r of ys) use(r); for (let i = 7; ; ) use(i); }`), ["let", "let", "7"].map((v, i) => (i < 2 ? "const" : v)));
    assert.deepEqual(uses(`const v = 1; switch (x) { case 1: const v = 2; use(v); } use(v);`), ["2", "1"]);
    assert.deepEqual(uses(`const e = 1; try {} catch (e) { use(e); const y = 2; use(y); } use(e);`), ["param", "2", "1"]);
  });
  test("var and function declarations still hoist out of blocks", () => {
    assert.deepEqual(uses(`function f() { if (x) { var a = 1; } use(a); try {} catch { var b = 2; } use(b); }`), ["1", "2"]);
    assert.deepEqual(uses(`function f() { if (x) { function g() {} } use(g); }`), ["function g() {}"]);
  });
  test("a block-scoped variable is not visible outside its block", () => {
    assert.deepEqual(uses(`function f() { { const a = 1; } use(a); }`), [null]);
  });
  test("a parameter is reached from every nested block", () => {
    assert.deepEqual(uses(`function f(p) { for (const x of p) { if (x) { use(p); } } }`), ["param"]);
  });
  test("a block outside any function still declares module state", () => {
    const { program } = parseSource("a.ts", `if (x) { const cache = new Map(); use(cache); }`);
    attachParents(program!);
    const scope = resolveScopes(program!);
    const [call] = collectDescendants(program!, (n) => n.type === "CallExpression" && n.callee?.name === "use");
    assert.equal(scope.resolveIdentifier(call!.arguments[0])?.scopeKind, "module");
  });

  test("taint in one block does not reach a same-named variable in another", () => {
    const run = (body: string): number =>
      lintSource({
        filePath: "/repo/src/h.ts",
        sourceText: `app.get("/x", (req, res) => { ${body} });`,
        diagnostics: [noPathTraversal],
        capabilities: new Set(["node", "express"]),
      }).findings.length;
    assert.equal(run(`if (a) { const name = req.query.name; log(name); } else { const name = "fixed"; send(path.join(root, name)); }`), 0);
    assert.equal(run(`if (a) { const name = "fixed"; log(name); } else { const name = req.query.name; send(path.join(root, name)); }`), 1);
  });
});
