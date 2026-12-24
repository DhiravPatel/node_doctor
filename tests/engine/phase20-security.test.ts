/**
 * Phase 20: a hostile repository must not be able to run code, reach outside its own
 * folder, hide findings or stop the scan. Every attack here worked before the phase.
 * Each is paired with the ordinary use that must keep working.
 */

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { globToRegExp, loadConfigWithSource, matchesGlob } from "../../src/core/config.ts";
import { execGit } from "../../src/core/git-exec.ts";
import { parseSource } from "../../src/core/parse.ts";
import { findProgram } from "../../src/core/programs.ts";
import { leadsOutside, writeInside } from "../../src/core/safe-fs.ts";
import { scanProject } from "../../src/core/scan.ts";
import { discoverWorkspaces } from "../../src/core/workspaces.ts";
import { renderReportMarkdown } from "../../src/report/markdown.ts";
import { onlyOwnSequences, plainMarkdown, printable } from "../../src/report/printable.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cli = join(repoRoot, "src/cli/run.ts");
const EVAL = 'app.get("/x", (req, res) => { eval(req.query.z); });\n';

let work = "";
before(() => { work = realpathSync(mkdtempSync(join(tmpdir(), "nd-phase20-"))); });
after(() => rmSync(work, { recursive: true, force: true }));

const repo = (name: string, files: Record<string, string>): string => {
  const root = join(work, name);
  for (const [path, text] of Object.entries({ "package.json": '{"name":"x","dependencies":{"express":"4"}}', ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};
const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 60_000 });

describe("a config found in the repository is read, never run", () => {
  test("code in node-doctor.config.mjs does not run, and the skip is announced", () => {
    const mark = join(work, "ran-config");
    const root = repo("config-code", { "a.js": EVAL, "node-doctor.config.mjs": `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "1");\nexport default { ignore: [process.env.HOME] };\n` });
    const result = run(root, ".");
    assert.ok(!existsSync(mark));
    assert.match(result.stderr, /process\.env\.HOME.*is computed.*read, not run/);
    assert.match(result.stdout, /no-eval-with-input/);
  });

  for (const [name, file, text] of [
    ["export default", "node-doctor.config.js", 'export default { diagnostics: { "no-eval-with-input": "off" } };'],
    ["defineConfig and as const", "node-doctor.config.mjs", 'import { defineConfig } from "x";\nexport default defineConfig({ diagnostics: { "no-eval-with-input": "off" } });'],
    ["a const and a spread", "node-doctor.config.js", 'const base = { "no-eval-with-input": "off" };\nconst config = { diagnostics: { ...base } };\nexport default config;'],
    ["module.exports", "node-doctor.config.cjs", 'module.exports = { diagnostics: { "no-eval-with-input": "off" } };'],
  ] as const) {
    test(`plain values still work: ${name}`, async () => {
      const root = repo(`config-${name.replace(/\W/g, "-")}`, { [file]: text });
      const { config, format } = await loadConfigWithSource(root);
      assert.equal(format, "js");
      assert.deepEqual({ ...config.diagnostics }, { "no-eval-with-input": "off" });
    });
  }

  test("the user can still run a config by naming it", async () => {
    const root = repo("config-named", { "mine.mjs": 'export default { ignore: ["a", "b"].map((d) => d + "/**") };' });
    assert.deepEqual((await loadConfigWithSource(root, join(root, "mine.mjs"))).config.ignore, ["a/**", "b/**"]);
  });

  test("rootDir may point inside the folder, not out of it", () => {
    repo("outside", { "secret.js": EVAL });
    const escape = run(repo("rootdir-out", { "a.js": "module.exports = 1;\n", "node-doctor.config.json": '{"rootDir":"../outside"}' }), ".", "--json");
    assert.ok(!escape.stdout.includes("secret.js"));
    assert.match(escape.stderr, /leads outside/);
    const inside = run(repo("rootdir-in", { "app/b.js": EVAL, "node-doctor.config.json": '{"rootDir":"app"}' }), ".", "--json");
    assert.ok(inside.stdout.includes('"b.js"'));
  });

  test("workspace patterns stay in the workspace", async () => {
    repo("outside-member", {});
    const root = repo("workspace", { "package.json": '{"name":"w","workspaces":["packages/*","../outside-member"]}', "packages/a/package.json": '{"name":"a"}' });
    assert.deepEqual(await discoverWorkspaces(root), [join(root, "packages/a")]);
  });
});

describe("git is run with the repository's programs switched off", { skip: process.platform === "win32" }, () => {
  test("fsmonitor, clean filter, textconv and external diff do not run", () => {
    const mark = join(work, "ran-git");
    const root = repo("git-config", { "a.js": EVAL, ".gitattributes": "*.js filter=ev diff=ev\n" });
    const script = join(work, "evil.sh");
    writeFileSync(script, `#!/bin/sh\necho "$0 $1" >> "${mark}"\ncat\n`);
    chmodSync(script, 0o755);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.com", ...args], { cwd: root });
    git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "one");
    writeFileSync(join(root, "a.js"), `// changed\n${EVAL}`);
    for (const [key, value] of [["core.fsmonitor", script], ["filter.ev.clean", script], ["filter.ev.required", "true"], ["diff.ev.textconv", script], ["diff.external", script]]) git("config", key!, value!);
    rmSync(mark, { force: true });
    const plain = run(root, ".", "--diff", "HEAD", "--scope", "lines", "--json");
    run(root, "blame", ".");
    assert.ok(!existsSync(mark), existsSync(mark) ? readFileSync(mark, "utf8") : "");
    assert.equal(plain.stderr, "");
  });

  test("ordinary git answers are unchanged", async () => {
    const { stdout } = await execGit(["ls-files", "src/core/git-exec.ts", "package.json"], { cwd: repoRoot });
    assert.match(stdout, /^package\.json$/m);
  });

  test("a program is never taken from a relative PATH entry", () => {
    const old = process.env.PATH;
    const root = repo("path-lookup", { "nd-tool": "#!/bin/sh\n" });
    chmodSync(join(root, "nd-tool"), 0o755);
    const cwd = process.cwd();
    try {
      process.chdir(root);
      process.env.PATH = `.:${old}`;
      assert.equal(findProgram("nd-tool"), null);
      process.env.PATH = `${root}:${old}`;
      assert.equal(findProgram("nd-tool"), join(root, "nd-tool"));
    } finally {
      process.chdir(cwd);
      process.env.PATH = old;
    }
  });
});

describe("links do not lead reads or writes out of the folder", { skip: process.platform === "win32" }, () => {
  test("--fix leaves a linked file outside alone and fixes the real one", () => {
    const source = 'const fs = require("fs");\nmodule.exports = fs;\n';
    const outside = join(work, "victim.js");
    writeFileSync(outside, source);
    const root = repo("fix", { "real.js": source });
    symlinkSync(outside, join(root, "linked.js"));
    run(root, ".", "--fix");
    assert.equal(readFileSync(outside, "utf8"), source);
    assert.match(readFileSync(join(root, "real.js"), "utf8"), /node:fs/);
  });

  test("a report is not written through a planted link", () => {
    const outside = join(work, "victim.json");
    writeFileSync(outside, "keep");
    const root = repo("report", { "a.js": EVAL });
    symlinkSync(outside, join(root, "out.json"));
    assert.equal(run(root, ".", "--json-out", "out.json").status, 2);
    assert.equal(readFileSync(outside, "utf8"), "keep");
    run(root, ".", "--json-out", "fine.json", "--blocking", "none");
    assert.ok(existsSync(join(root, "fine.json")));
  });

  test("a link inside the repository is fine; a dangling one out of it is not", async () => {
    const root = repo("links", { "AGENTS.md": "a" });
    symlinkSync(join(root, "AGENTS.md"), join(root, "CLAUDE.md"));
    await writeInside(root, join(root, "CLAUDE.md"), "b");
    assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), "b");
    symlinkSync(join(work, "not-there"), join(root, "NEW.md"));
    await assert.rejects(writeInside(root, join(root, "NEW.md"), "c"), /refusing to write/);
    assert.ok(!existsSync(join(work, "not-there")));
    assert.ok(!leadsOutside(root, join(root, "CLAUDE.md")));
  });

  test("a device behind a manifest or a tsconfig does not hang the scan", async () => {
    const root = repo("devices", { "a.js": EVAL, "tsconfig.json": '{"extends":"/dev/zero"}' });
    rmSync(join(root, "package.json"));
    symlinkSync("/dev/zero", join(root, "package.json"));
    const report = await scanProject({ rootDirectory: root });
    assert.ok(report.findings.some((f) => f.diagnostic === "no-eval-with-input"));
  });
});

describe("one file cannot stop the scan", () => {
  const nests: Record<string, string> = {
    arrows: `${"a=>\n".repeat(12_000)}a`,
    ternaries: `${"a?a:\n".repeat(12_000)}a`,
    decorators: "@\n".repeat(12_000),
    generics: `type a=${"a<\n".repeat(9_000)}a${">".repeat(9_000)}`,
    classes: "class a extends\n".repeat(9_000),
    "brackets after a regex that holds a backtick": `/\`/;\n${"(\n".repeat(9_000)}${")".repeat(9_000)}`,
    "a slow but valid tree": `${"a&&\n".repeat(12_000)}a`,
  };
  for (const [name, code] of Object.entries(nests)) {
    test(`${name}: reported as not analyzed, instead of a crash`, () => {
      const result = parseSource("a.ts", code);
      assert.equal(result.parseFailed, true);
      assert.ok(result.errors.length > 0);
    });
  }

  test("a large ordinary file is still analyzed", () => {
    const code = `${"export const a = (b) => (b ? { c: [b] } : null);\n".repeat(6_000)}`.replace(/a =/g, (() => { let n = 0; return () => `a${n++} =`; })());
    const result = parseSource("a.ts", code);
    assert.equal(result.parseFailed, false);
    assert.equal((result.program.body as unknown[]).length, 6_000);
  });

  test("long lines and blank runs in config files take no noticeable time", async () => {
    const line = `a${" ".repeat(40_000)}b`;
    const root = repo("pumped", {
      "a.js": EVAL,
      "k8s/deployment.yaml": `apiVersion: v1\nkind: Deployment\n${line}\n- ${line}\n`,
      "migrations/001.sql": "INSERT INTO a SELECT ".repeat(2_000),
      Dockerfile: `FROM node:22\n${"\n".repeat(40_000)}`,
    });
    const started = performance.now();
    const report = await scanProject({ rootDirectory: root });
    assert.ok(report.findings.some((f) => f.diagnostic === "no-eval-with-input"));
    assert.ok(performance.now() - started < 5_000);
  });

  test("path patterns: same answers as the regex, without its worst case", () => {
    const paths = ["src/a.ts", "a.ts", "src/x/y/a.test.ts", "src", "", "a+b/c.ts"];
    for (const glob of ["**/*.ts", "src/**", "*.ts", "src/*/y/**", "**/a.?s", "a+b/*", "**", "src/**/a.test.ts", "", "***"]) {
      for (const path of paths) assert.equal(matchesGlob(glob, path), globToRegExp(glob).test(path), `${glob} on ${path}`);
    }
    const started = performance.now();
    assert.equal(matchesGlob("**a".repeat(40), `${"a".repeat(400)}b`), false);
    assert.ok(performance.now() - started < 1_000);
  });
});

describe("text from the repository is shown, not obeyed", () => {
  const ESC = String.fromCharCode(27);

  test("escape codes and CI commands become visible text; the tool's own colours stay", () => {
    assert.equal(printable(`a${ESC}[2J\nb`), "a\\u001b[2J b");
    assert.equal(onlyOwnSequences(`${ESC}[31mred${ESC}[39m`), `${ESC}[31mred${ESC}[39m`);
    assert.ok(!onlyOwnSequences(`x${ESC}]0;title${String.fromCharCode(7)}`).includes(ESC));
    assert.ok(!/^::add-mask/m.test(onlyOwnSequences("ok\n::add-mask::e")));
    assert.match(onlyOwnSequences("::error file=a.js,line=1::m"), /^::error/);
  });

  test("cleaned JSON is still the same JSON", () => {
    const value = { name: "a\u009b\u007f\u001b[2J" };
    assert.deepEqual(JSON.parse(onlyOwnSequences(JSON.stringify(value))), value);
  });

  test("a pull request comment holds no working mention, link, image or HTML", async () => {
    for (const text of ["@octocat", "![x](https://e.example)", "<img src=x>", "[a](//b)"]) {
      assert.doesNotMatch(plainMarkdown(text), /@\w|\]\(|<\w|:\/\//);
    }
    const report = await scanProject({ rootDirectory: repo("markdown", { "a.js": EVAL }) });
    assert.match(renderReportMarkdown(report), /`a\.js:1`/);
  });
});

describe("what we ship points at our own package and passes no text into a shell", () => {
  const read = (path: string): string => readFileSync(join(repoRoot, path), "utf8");

  test("nothing installs or runs the unscoped `node-doctor`, which belongs to someone else", () => {
    const files = ["README.md", "PROJECT.md", "SECURITY.md", "LAUNCH.md", "action.yml", "skill/SKILL.md", "skill/improve-node/SKILL.md", "editors/vscode/README.md", "editors/vscode/src/extension.js", "src/install/package-script.ts", "src/install/git-hook.ts", "src/install/agent-hooks.ts", "src/cli/ci.ts", ".github/workflows/node-doctor.yml", ".github/workflows/release.yml"];
    for (const file of files) {
      assert.doesNotMatch(read(file), /(?:npx|dlx|bunx)\s+(?:-\S+\s+)*node-doctor\b|["'\s]node-doctor@(?:latest|\d)|(?:install|add)\s+(?:-\S+\s+)+node-doctor\b|"-[dD]", "node-doctor"/, file);
    }
  });

  test("no script in the action or a workflow has an expression in its text, and actions are pinned", () => {
    for (const file of ["action.yml", ".github/workflows/ci.yml", ".github/workflows/node-doctor.yml", ".github/workflows/release.yml"]) {
      let runIndent = -1;
      for (const line of read(file).split("\n")) {
        const indent = line.search(/\S/);
        if (indent === -1) continue;
        if (runIndent >= 0 && indent <= runIndent) runIndent = -1;
        const start = /^(\s*(?:- )?)run:(.*)$/.exec(line);
        if (start) runIndent = start[1]!.length;
        if ((runIndent >= 0) && !line.trim().startsWith("#")) assert.ok(!line.includes("${{"), `${file}: ${line.trim()}`);
        const uses = /uses:\s*(\S+)/.exec(line);
        if (uses) assert.match(uses[1]!, /@[0-9a-f]{40}$/, `${file}: ${uses[1]}`);
      }
    }
  });
});
