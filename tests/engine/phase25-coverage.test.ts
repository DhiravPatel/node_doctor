/**
 * What a scan covers: which files it reads, which it reports on, and what it says about
 * the ones it leaves out.
 *
 *  - A scoped run reported every finding of every text rule: `--only 'zzz/**'` gave nine
 *    errors, and a change to the README failed on an old Dockerfile.
 *  - A monorepo's default scan opened no file outside its packages. GitHub reads workflows
 *    from the root only, so no monorepo ever had one checked.
 *  - A git worktree inside the project was scanned as more project code: 35 repeats in one
 *    real repository.
 *
 * Each class has a test that it fires and one that its neighbour stays silent.
 */

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { scanProject, type ScanReport } from "../../src/core/scan.ts";
import { createCheckoutFilter, globToRegExp, matchesGlob } from "../../src/core/config.ts";
import { resolveDiffScope } from "../../src/core/diff-scope.ts";
import {
  ROOT_PROJECT,
  discoverWorkspaces,
  flattenWorkspace,
  scanWorkspaces,
  workspaceFindings,
  type WorkspaceReport,
} from "../../src/core/workspaces.ts";
import { toAnnotations } from "../../src/report/annotations.ts";
import { toSarif } from "../../src/report/sarif.ts";
import { renderWorkspaceReport } from "../../src/report/terminal.ts";

const cli = fileURLToPath(new URL("../../src/cli/run.ts", import.meta.url));

// Git must see these repositories only, and no setting of the person running the tests.
const SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), "nd-phase25-coverage-")));
const GLOBAL_CONFIG = join(SANDBOX, "global.gitconfig");
writeFileSync(GLOBAL_CONFIG, "[init]\n\tdefaultBranch = main\n[user]\n\tname = Dev\n\temail = dev@example.com\n");
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
process.env.GIT_CONFIG_GLOBAL = GLOBAL_CONFIG;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.HOME = SANDBOX;
process.env.GIT_CEILING_DIRECTORIES = SANDBOX;
after(() => rmSync(SANDBOX, { recursive: true, force: true }));

const RUNS_AS_ROOT = 'FROM debian:bookworm-slim\nCOPY . /app\nCMD ["node","/app/index.js"]\n';
const RUNS_AS_USER = 'FROM debian:bookworm-slim\nCOPY . /app\nUSER app\nCMD ["node","/app/index.js"]\n';
const INJECTABLE = 'on: issues\njobs:\n  greet:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "${{ github.event.issue.title }}"\n';
const EVAL = 'const app = require("express")();\napp.get("/x", (req, res) => { eval(req.query.z); });\n';
const FIXABLE = 'const fs = require("fs");\nmodule.exports = fs.constants;\n';
const CLEAN = 'module.exports = (a, b) => a + b;\n';
const PKG = '{"name":"x","version":"1.0.0","dependencies":{"express":"^4.18.0"}}';
const pkg = (name: string): string => PKG.replace('"x"', `"${name}"`);

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const put = (root: string, files: Record<string, string>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};

const folder = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(SANDBOX, "r-"));
  put(root, files);
  return root;
};

const commit = (root: string, message = "work"): void => {
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
};

const repository = (files: Record<string, string>): string => {
  const root = folder(files);
  git(root, "init", "-q");
  commit(root, "base");
  return root;
};

const nd = (cwd: string, ...args: string[]): { status: number | null; out: string; err: string } => {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};

const sites = (report: ScanReport): string[] => report.findings.map((f) => `${f.normalizedFilePath} ${f.diagnostic}`);
/** Files with a finding of one of the rules these tests plant defects for. */
const PLANTED = new Set(["dockerfile-runs-as-root", "ci-script-injection", "no-eval-with-input", "no-committed-private-key"]);
const filesOf = (findings: ScanReport["findings"]): string[] =>
  [...new Set(findings.filter((f) => PLANTED.has(f.diagnostic)).map((f) => f.normalizedFilePath))].sort();
const jsonOf = (run: { out: string }): ScanReport => JSON.parse(run.out) as ScanReport;

/** A monorepo with a defect in a package and at the root. */
const MONOREPO = {
  "package.json": '{"name":"mono","private":true,"workspaces":["apps/*","!apps/old"]}',
  "apps/api/package.json": pkg("api"),
  "apps/api/index.js": CLEAN,
  "apps/api/Dockerfile": RUNS_AS_ROOT,
  "apps/web/package.json": pkg("web"),
  "apps/web/index.js": CLEAN,
  "apps/old/package.json": pkg("old"),
  "apps/old/Dockerfile": RUNS_AS_ROOT,
  "Dockerfile": RUNS_AS_ROOT,
  ".github/workflows/greet.yml": INJECTABLE,
  "scripts/release.js": EVAL,
};

describe("a scoped run reports only on its scope, text rules included", () => {
  const files = { "package.json": PKG, "a.js": EVAL, "b.js": EVAL, "Dockerfile": RUNS_AS_ROOT, "infra/Dockerfile": RUNS_AS_ROOT, ".github/workflows/greet.yml": INJECTABLE };

  test("the planted defects are found by a full scan", async () => {
    const report = await scanProject({ rootDirectory: folder(files) });
    assert.deepEqual(filesOf(report.findings), [".github/workflows/greet.yml", "Dockerfile", "a.js", "b.js", "infra/Dockerfile"]);
  });

  test("an empty scope finds nothing and scores 100", async () => {
    const report = await scanProject({ rootDirectory: folder(files), only: [] });
    assert.deepEqual(sites(report), []);
    assert.equal(report.score.score, 100);
  });

  test("one source file does not bring the Dockerfiles with it", async () => {
    const root = folder(files);
    const report = await scanProject({ rootDirectory: root, only: [join(root, "a.js")] });
    assert.deepEqual([...new Set(report.findings.map((f) => f.normalizedFilePath))], ["a.js"]);
  });

  test("one Dockerfile gives that Dockerfile, and is not parsed as JavaScript", async () => {
    const root = folder(files);
    const report = await scanProject({ rootDirectory: root, only: [join(root, "infra/Dockerfile")] });
    assert.deepEqual(filesOf(report.findings), ["infra/Dockerfile"]);
    assert.deepEqual(report.project.parseFailures, []);
    assert.equal(report.project.complete, true);
  });

  test("a scope does not widen the scan to a file a full scan leaves out", async () => {
    const root = folder({ ...files, "node_modules/dep/Dockerfile": RUNS_AS_ROOT });
    const report = await scanProject({ rootDirectory: root, only: [join(root, "node_modules/dep/Dockerfile")] });
    assert.deepEqual(sites(report), []);
  });

  test("whether a file is committed is still read from the whole repository", async () => {
    const key = `-----BEGIN ${"RSA PRIVATE"} KEY-----\n`;
    const root = repository({ "package.json": PKG, "server.key": key });
    put(root, { "local.key": key });
    const report = await scanProject({ rootDirectory: root, only: [join(root, "server.key"), join(root, "local.key")] });
    assert.deepEqual(filesOf(report.findings), ["server.key"]);
  });
});

describe("--only", () => {
  test("a pattern that matches nothing says so, and passes", () => {
    const run = nd(folder({ "package.json": PKG, "Dockerfile": RUNS_AS_ROOT }), ".", "--only", "zzz/**", "--json");
    assert.deepEqual(sites(jsonOf(run)), []);
    assert.equal(run.status, 0);
    const text = nd(folder({ "package.json": PKG, "infra/Dockerfile": RUNS_AS_ROOT }), ".", "--only", "infra");
    assert.match(text.err, /matches no file.*"infra\/\*\*"/s);
  });

  test("a pattern that names a text file finds what is in it", () => {
    const run = nd(folder({ "package.json": PKG, "a.js": EVAL, ".github/workflows/greet.yml": INJECTABLE }), ".", "--only", "**/*.yml", "--json");
    assert.deepEqual(filesOf(jsonOf(run).findings), [".github/workflows/greet.yml"]);
    assert.equal(run.status, 1);
  });

  test("a wide pattern leaves node_modules and dist out, and dist can still be asked for", () => {
    const root = folder({ "package.json": PKG, "a.js": EVAL, "dist/a.js": EVAL, "node_modules/dep/a.js": EVAL });
    assert.deepEqual(filesOf(jsonOf(nd(root, ".", "--only", "**/*.js", "--json")).findings), ["a.js"]);
    assert.deepEqual(filesOf(jsonOf(nd(root, ".", "--only", "dist/**", "--json")).findings), ["dist/a.js"]);
  });

  test("a wide pattern reads source in a dot folder only when it names the folder", () => {
    const root = folder({ "package.json": PKG, "a.js": EVAL, ".cache/a.js": EVAL });
    assert.deepEqual(filesOf(jsonOf(nd(root, ".", "--only", "**", "--json")).findings), ["a.js"]);
    assert.deepEqual(filesOf(jsonOf(nd(root, ".", "--only", ".cache/**", "--json")).findings), [".cache/a.js"]);
  });
});

describe("the files of a change", () => {
  const base = { "package.json": PKG, "README.md": "# x\n", "a.js": EVAL, "Dockerfile": RUNS_AS_ROOT, "infra/Dockerfile": RUNS_AS_USER, ".github/workflows/greet.yml": "on: issues\njobs: {}\n" };

  test("a change to the README reviews nothing", () => {
    const root = repository(base);
    put(root, { "README.md": "# y\n" });
    const run = nd(root, ".", "--diff", "HEAD");
    assert.match(run.err, /nothing to review/);
    assert.equal(run.status, 0);
    assert.deepEqual(sites(jsonOf(nd(root, ".", "--diff", "HEAD", "--json"))), []);
  });

  test("a changed Dockerfile is reviewed, and the old one next to it is not", () => {
    const root = repository(base);
    put(root, { "infra/Dockerfile": RUNS_AS_ROOT });
    const run = nd(root, ".", "--diff", "HEAD", "--json");
    assert.deepEqual(filesOf(jsonOf(run).findings), ["infra/Dockerfile"]);
    assert.equal(run.status, 1);
  });

  test("--scope lines keeps a finding on a new line of a workflow and drops the old ones", () => {
    const old = INJECTABLE;
    const root = repository({ ...base, ".github/workflows/greet.yml": old });
    put(root, { ".github/workflows/greet.yml": `${old}      - run: echo "\${{ github.event.issue.body }}"\n` });
    const report = jsonOf(nd(root, ".", "--diff", "HEAD", "--scope", "lines", "--json"));
    assert.deepEqual(report.findings.filter((f) => f.diagnostic === "ci-script-injection").map((f) => f.line), [7]);
  });

  test("a staged file whose name is not ASCII", () => {
    const root = repository(base);
    put(root, { "infra/café/Dockerfile": RUNS_AS_ROOT, "docs and notes/Dockerfile": RUNS_AS_ROOT, "app/[id]/Dockerfile": RUNS_AS_ROOT });
    git(root, "add", "-A");
    const report = jsonOf(nd(root, ".", "--staged", "--json"));
    assert.deepEqual(filesOf(report.findings).map((f) => f.normalize("NFC")), ["app/[id]/Dockerfile", "docs and notes/Dockerfile", "infra/café/Dockerfile"]);
  });

  test("a list from git, where such a name is quoted", async () => {
    const root = repository({ ...base, "café/a.js": EVAL, "docs/b.md": "x\n" });
    const list = join(SANDBOX, "list.txt");
    writeFileSync(list, '"caf\\303\\251/a.js"\ndocs/b.md\ninfra/Dockerfile\n./infra/Dockerfile\ngone/Dockerfile\n');
    const scope = await resolveDiffScope({ changedFilesFrom: list }, root);
    assert.deepEqual(scope!.files.map((f) => f.scanPath).sort(), ["café/a.js", "infra/Dockerfile"]);
  });

  test("a project reached through a link keeps its paths and its changed lines", () => {
    const root = repository(base);
    put(root, { "b.js": CLEAN, "infra/Dockerfile": RUNS_AS_ROOT });
    git(root, "add", "-A");
    const link = join(SANDBOX, "linked-project");
    symlinkSync(root, link);
    const report = jsonOf(nd(SANDBOX, link, "--staged", "--scope", "lines", "--json"));
    assert.deepEqual(filesOf(report.findings), []); // the finding is on FROM, which did not change
    put(root, { "infra/new/Dockerfile": RUNS_AS_ROOT });
    git(root, "add", "-A");
    assert.deepEqual(filesOf(jsonOf(nd(SANDBOX, link, "--staged", "--scope", "lines", "--json")).findings), ["infra/new/Dockerfile"]);
  });

  test("a changed bundle in an ignored folder is not reviewed", () => {
    const root = repository({ ...base, "node-doctor.config.json": '{"ignore":["gen/**"]}' });
    put(root, { "dist/bundle.js": EVAL, "gen/a.js": EVAL, "src/a.js": EVAL });
    git(root, "add", "-A");
    assert.deepEqual(filesOf(jsonOf(nd(root, ".", "--staged", "--json")).findings), ["src/a.js"]);
  });
});

describe("a monorepo's files outside every package", () => {
  test("are reported as (root), once, and leave the negated package alone", async () => {
    const report = await scanWorkspaces(folder(MONOREPO));
    assert.deepEqual(report.projects.map((p) => p.name), ["api", "web", ROOT_PROJECT]);
    assert.deepEqual(filesOf(report.projects[2]!.report.findings), [".github/workflows/greet.yml", "Dockerfile"]);
    assert.deepEqual(filesOf(report.projects[0]!.report.findings), ["Dockerfile"]);
    const paths = workspaceFindings(report).map((f) => `${f.filePath}:${f.line}:${f.diagnostic}`);
    assert.equal(new Set(paths).size, paths.length);
    assert.ok(!paths.some((p) => p.includes("/apps/old/")));
    assert.equal(report.totalFindings, paths.length);
    assert.equal(report.projectCount, 3);
  });

  test("the JavaScript there is not judged by the rules about a server", async () => {
    const report = await scanWorkspaces(folder(MONOREPO));
    assert.ok(!workspaceFindings(report).some((f) => f.filePath.endsWith("release.js")));
    assert.equal(report.projects.at(-1)!.report.project.analyzedFileCount, 0);
  });

  test("count for the exit code and not for the score", async () => {
    const root = folder({ ...MONOREPO, "apps/api/Dockerfile": RUNS_AS_USER });
    const clean = folder({ ...MONOREPO, "apps/api/Dockerfile": RUNS_AS_USER, "Dockerfile": RUNS_AS_USER, ".github/workflows/greet.yml": "on: push\njobs: {}\n" });
    const [bad, good] = [await scanWorkspaces(root), await scanWorkspaces(clean)];
    assert.ok(workspaceFindings(bad).some((f) => f.severity === "error"));
    assert.deepEqual(bad.score, good.score);
    assert.notEqual(bad.worstProject, ROOT_PROJECT);
    assert.equal(nd(root, ".").status, 1);
    assert.equal(nd(root, ".", "--blocking", "none").status, 0);
  });

  test("a clean root prints and reports what it did before", async () => {
    const root = folder({
      "package.json": MONOREPO["package.json"],
      "apps/api/package.json": pkg("api"),
      "apps/api/index.js": CLEAN,
      "Dockerfile": RUNS_AS_USER,
    });
    const report = await scanWorkspaces(root);
    assert.deepEqual(report.projects.map((p) => p.name), ["api"]);
    assert.equal(report.projectCount, 1);
    assert.doesNotMatch(renderWorkspaceReport(report, { color: false }), /root/);
  });

  test("--project adds nothing from outside the package", async () => {
    const root = folder(MONOREPO);
    const report = await scanWorkspaces(root, { projectFilter: ["web"] });
    assert.deepEqual(report.projects.map((p) => p.name), ["web"]);
    assert.equal(nd(root, ".", "--project", "web").status, 0);
  });

  test("--no-secrets turns the text rules off there too", async () => {
    assert.deepEqual((await scanWorkspaces(folder(MONOREPO), { secrets: false })).projects.map((p) => p.name), ["api", "web"]);
  });

  test("a checkout of another repository there is not the workspace's own", async () => {
    const root = repository(MONOREPO);
    put(root, { "vendor/other/Dockerfile": RUNS_AS_ROOT, "vendor/own/Dockerfile": RUNS_AS_ROOT });
    git(join(root, "vendor/other"), "init", "-q");
    const outside = (await scanWorkspaces(root)).projects.at(-1)!;
    assert.deepEqual(filesOf(outside.report.findings), [".github/workflows/greet.yml", "Dockerfile", "vendor/own/Dockerfile"]);
  });

  test("the root's config rules them, and no cache folder is made for them", async () => {
    const root = folder({ ...MONOREPO, "node-doctor.config.json": '{"ignore":[".github/**"]}' });
    const report = await scanWorkspaces(root, { cache: true });
    assert.deepEqual(filesOf(report.projects.at(-1)!.report.findings), ["Dockerfile"]);
    assert.equal(existsSync(join(root, "node_modules")), false);
    assert.equal(existsSync(join(root, ".node-doctor")), false);
  });

  test("an unfinished scan is never silent", async () => {
    const report = await scanWorkspaces(folder(MONOREPO), { deadlineEpochMs: Date.now() - 1000 });
    assert.equal(report.projects.at(-1)!.name, ROOT_PROJECT);
    assert.equal(flattenWorkspace(report).project.complete, false);
  });

  test("the terminal lists them, because no --project can", async () => {
    const text = renderWorkspaceReport(await scanWorkspaces(folder(MONOREPO)), { color: false });
    assert.match(text, /· 2 projects/);
    assert.match(text, /\(root\).*outside every package, not part of the score/);
    assert.match(text, /\.github\/workflows\/greet\.yml:6/);
  });
});

describe("which folders are packages", () => {
  test("a linked package is scanned under its real path, and one outside the root is announced", async () => {
    const outer = folder({ "away/package.json": pkg("away"), "away/Dockerfile": RUNS_AS_ROOT });
    const root = join(outer, "mono");
    put(root, { "package.json": '{"name":"mono","workspaces":["packages/*"]}', "packages/a/package.json": pkg("a"), "libs/shared/package.json": pkg("shared"), "libs/shared/Dockerfile": RUNS_AS_ROOT });
    symlinkSync("../libs/shared", join(root, "packages/shared"));
    symlinkSync("../../away", join(root, "packages/away"));
    const report = await scanWorkspaces(root);
    assert.deepEqual(report.projects.map((p) => p.normalizedRoot), ["libs/shared", "packages/a"]);
    assert.deepEqual(filesOf(report.projects[0]!.report.findings), ["Dockerfile"]);
    assert.match(nd(root, ".").err, /not scanning 1 workspace member\(s\) outside/);
  });

  test("a package linked twice, or both linked and matched, is one package", async () => {
    const root = folder({ "package.json": '{"workspaces":["packages/*","libs/*"]}', "libs/shared/package.json": pkg("shared") });
    mkdirSync(join(root, "packages"));
    symlinkSync("../libs/shared", join(root, "packages/one"));
    symlinkSync("../libs/shared", join(root, "packages/two"));
    assert.deepEqual(await discoverWorkspaces(root), [join(root, "libs/shared")]);
  });

  test("a pnpm list in brackets is the same list", async () => {
    const members = { "package.json": '{"name":"mono"}', "apps/api/package.json": pkg("api"), "libs/a/package.json": pkg("a"), "libs/old/package.json": pkg("old") };
    for (const list of [
      'packages: ["apps/*", \'libs/*\', "!libs/old"] # ours\n',
      'packages: [\n  apps/*, # the servers\n  libs/*,\n  "!libs/old",\n]\ncatalog:\n  a: 1\n',
      'packages:\n  - "apps/*"\n  - libs/*\n  - "!libs/old"\ncatalog:\n  - x\n',
    ]) {
      const root = folder({ ...members, "pnpm-workspace.yaml": list });
      assert.deepEqual(await discoverWorkspaces(root), [join(root, "apps/api"), join(root, "libs/a")], list);
    }
    assert.deepEqual(await discoverWorkspaces(folder({ ...members, "pnpm-workspace.yaml": 'packages: ["apps/*"\n' })), []);
  });

  test("a root or a package that holds other packages does not report their files again", async () => {
    const files = { "Dockerfile": RUNS_AS_ROOT, "packages/a/package.json": pkg("a"), "packages/a/a.js": EVAL, "packages/a/plugins/b/package.json": pkg("b"), "packages/a/plugins/b/b.js": EVAL };
    const report = await scanWorkspaces(folder({ "package.json": '{"name":"mono","workspaces":[".","packages/**"]}', ...files }));
    assert.deepEqual(
      report.projects.map((p) => [p.normalizedRoot, filesOf(p.report.findings)]),
      [[".", ["Dockerfile"]], ["packages/a", ["a.js"]], ["packages/a/plugins/b", ["b.js"]]],
    );
  });
});

describe("copies of the project inside the project", () => {
  test("Claude Code's worktrees are left out, and one can be scanned by its path", async () => {
    const root = repository({ "package.json": PKG, "a.js": EVAL, "Dockerfile": RUNS_AS_ROOT, ".gitignore": ".claude/\n" });
    git(root, "worktree", "add", "-q", ".claude/worktrees/one", "-b", "one");
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: root })).findings), ["Dockerfile", "a.js"]);
    const inside = join(root, ".claude/worktrees/one");
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: inside })).findings), ["Dockerfile", "a.js"]);
    assert.deepEqual(filesOf(jsonOf(nd(root, ".claude/worktrees/one", "--json")).findings), ["Dockerfile", "a.js"]);
  });

  test("so is a worktree in a visible folder, with a line that says so", async () => {
    const root = repository({ "package.json": PKG, "a.js": EVAL, "Dockerfile": RUNS_AS_ROOT });
    git(root, "worktree", "add", "-q", "trees/two", "-b", "two");
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: root })).findings), ["Dockerfile", "a.js"]);
    assert.match(nd(root, ".").err, /not scanning 1 git worktree\(s\) inside .*trees\/two/);
    // Asked for by name: the worktree itself, and the folder that holds it.
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: join(root, "trees/two") })).findings), ["Dockerfile", "a.js"]);
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: join(root, "trees") })).findings), ["two/Dockerfile", "two/a.js"]);
  });

  test("a package folder inside a worktree is not one more package", async () => {
    const root = repository(MONOREPO);
    git(root, "worktree", "add", "-q", "apps/copy", "-b", "copy");
    assert.deepEqual((await scanWorkspaces(root)).projects.map((p) => p.name), ["api", "web", ROOT_PROJECT]);
  });

  test("a submodule is code the project ships, and is read", async () => {
    const library = repository({ "lib.js": EVAL });
    const root = repository({ "package.json": PKG });
    git(root, "submodule", "--quiet", "add", library, "worktrees/lib");
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: root })).findings), ["worktrees/lib/lib.js"]);
  });

  test("a clone in a subfolder is read by a plain scan: nothing says it is a copy", async () => {
    const root = repository({ "package.json": PKG, "a.js": EVAL });
    git(root, "clone", "-q", root, "clone");
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: root })).findings), ["a.js", "clone/a.js"]);
  });

  test("worktrees beside a bare repository are the only copy, and are read", async () => {
    const source = repository({ "package.json": PKG, "a.js": EVAL });
    const root = folder({ "notes.txt": "x\n" });
    git(root, "clone", "-q", "--bare", source, "store.git");
    git(join(root, "store.git"), "worktree", "add", "-q", join(root, "main"), "main");
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: root })).findings), ["main/a.js"]);
  });

  test("a .git file that says nothing useful changes nothing", () => {
    const root = folder({ "sub/.git": "not a link\n", "sub/a.js": EVAL, "gone/.git": "gitdir: /nowhere/worktrees/x\n", "gone/a.js": EVAL });
    const { keep, left } = createCheckoutFilter(root);
    assert.equal(keep(join(root, "sub/a.js")), true);
    assert.equal(keep(join(root, "gone/a.js")), true);
    assert.equal(left.size, 0);
  });

  test("--fix leaves a worktree and an ignored path alone", () => {
    const root = repository({ "package.json": PKG, "src/a.js": FIXABLE, "gen/a.js": FIXABLE, "node-doctor.config.json": '{"ignore":["gen/**"]}' });
    git(root, "worktree", "add", "-q", "trees/two", "-b", "two");
    nd(root, ".", "--fix", "--blocking", "none");
    assert.notEqual(readFileSync(join(root, "src/a.js"), "utf8"), FIXABLE);
    assert.equal(readFileSync(join(root, "gen/a.js"), "utf8"), FIXABLE);
    assert.equal(readFileSync(join(root, "trees/two/src/a.js"), "utf8"), FIXABLE);
  });
});

describe("other gaps that were silent", () => {
  test("config `ignore` holds for text rules", async () => {
    const files = { "package.json": PKG, "Dockerfile": RUNS_AS_ROOT, "legacy/Dockerfile": RUNS_AS_ROOT };
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: folder(files) })).findings), ["Dockerfile", "legacy/Dockerfile"]);
    const root = folder({ ...files, "node-doctor.config.json": '{"ignore":["legacy/**"]}' });
    assert.deepEqual(filesOf((await scanProject({ rootDirectory: root })).findings), ["Dockerfile"]);
  });

  test("a key committed under a name that is not ASCII is a committed key", async () => {
    const root = repository({ "package.json": PKG, "clés/server.key": `-----BEGIN ${"RSA PRIVATE"} KEY-----\n` });
    const report = await scanProject({ rootDirectory: root });
    assert.equal(report.findings.filter((f) => f.diagnostic === "no-committed-private-key").length, 1);
  });

  test("an override for `**/test/**` does not reach src/latest", () => {
    for (const matches of [(g: string, p: string) => globToRegExp(g).test(p), matchesGlob]) {
      assert.equal(matches("**/test/**", "src/latest/a.js"), false);
      assert.equal(matches("**/test/**", "src/test/a.js"), true);
      assert.equal(matches("**/test/**", "test/a/b.js"), true);
      assert.equal(matches("**/a.js", "a.js"), true);
      assert.equal(matches("**/a.js", "x/y/a.js"), true);
      assert.equal(matches("**/a.js", "x/ba.js"), false);
      assert.equal(matches("src/**", "src/a/b.js"), true);
    }
  });

  test("running out of time in the text rules marks the report unfinished", async () => {
    const root = folder({ "package.json": PKG, "Dockerfile": RUNS_AS_ROOT });
    assert.equal((await scanProject({ rootDirectory: root, textOnly: true, deadlineEpochMs: Date.now() - 1 })).project.complete, false);
    assert.equal((await scanProject({ rootDirectory: root, textOnly: true, deadlineEpochMs: Date.now() + 60_000 })).project.complete, true);
  });
});

describe("a workspace in every output", () => {
  test("one report with paths from the root, whichever order the packages came in", async () => {
    const report = await scanWorkspaces(folder(MONOREPO));
    const flat = flattenWorkspace(report);
    assert.deepEqual(filesOf(flat.findings), [".github/workflows/greet.yml", "Dockerfile", "apps/api/Dockerfile"]);
    assert.equal(new Set(flat.findings.map((f) => f.id)).size, report.totalFindings);
    assert.deepEqual(flat.score, report.score);
    // A root finding that is fixed must not look like a changed set of rules.
    const without = flattenWorkspace({ ...report, projects: report.projects.slice(0, 2) });
    assert.deepEqual(without.provenance, flat.provenance);
  });

  test("SARIF names files by a valid URI and gives each result its own fingerprint", async () => {
    const root = folder({ ...MONOREPO, "docs and notes/Dockerfile": RUNS_AS_ROOT, "infra/[id]/Dockerfile": RUNS_AS_ROOT, "a#b/Dockerfile": RUNS_AS_ROOT });
    const flat = flattenWorkspace(await scanWorkspaces(root));
    const { results } = (JSON.parse(toSarif(flat)) as { runs: { results: { partialFingerprints: Record<string, string>; locations: { physicalLocation: { artifactLocation: { uri: string } } }[] }[] }[] }).runs[0]!;
    const uris = results.map((r) => r.locations[0]!.physicalLocation.artifactLocation.uri);
    for (const uri of ["docs%20and%20notes/Dockerfile", "infra/%5Bid%5D/Dockerfile", "a%23b/Dockerfile", "apps/api/Dockerfile", ".github/workflows/greet.yml"]) assert.ok(uris.includes(uri), uri);
    assert.equal(new Set(results.map((r) => JSON.stringify(r.partialFingerprints))).size, results.length);
    assert.match(toAnnotations(flat), /^::error file=apps\/api\/Dockerfile,/m);
  });

  test("the file flags write their files, and JSON keeps its shape", () => {
    const root = folder(MONOREPO);
    const out = mkdtempSync(join(SANDBOX, "out-"));
    const run = nd(root, ".", "--json", "--sarif-out", join(out, "r.sarif"), "--md-out", join(out, "r.md"), "--html-out", join(out, "r.html"));
    const report = JSON.parse(run.out) as WorkspaceReport;
    assert.equal(report.schemaVersion, 3);
    assert.equal(report.multiProject, true);
    for (const name of ["r.sarif", "r.md", "r.html"]) assert.match(readFileSync(join(out, name), "utf8"), /apps\/api\/Dockerfile/, name);
    assert.match(nd(root, ".", "--annotations").out, /^::error file=\.github\/workflows\/greet\.yml,/m);
    assert.equal(nd(root, ".", "--annotations", "--json").status, 2);
  });

  test("delta and drift read the JSON of a workspace scan", () => {
    const root = folder(MONOREPO);
    const out = mkdtempSync(join(SANDBOX, "out-"));
    const [before, now] = [join(out, "before.json"), join(out, "now.json")];
    nd(root, ".", "--json-out", before);
    put(root, { "deploy/Dockerfile": RUNS_AS_ROOT, "apps/web/Dockerfile": RUNS_AS_ROOT });
    nd(root, ".", "--json-out", now);
    const same = nd(root, "delta", "--baseline", before, "--current", before);
    assert.equal(same.status, 0, same.err);
    const worse = nd(root, "delta", "--baseline", before, "--current", now);
    assert.equal(worse.status, 1, worse.err);
    assert.match(worse.out, /deploy\/Dockerfile/);
    assert.match(worse.out, /apps\/web\/Dockerfile/);
    assert.doesNotMatch(worse.out, /apps\/api\/Dockerfile/);
    assert.equal(nd(root, "drift", "--baseline", before, "--current", before).status, 0);
  });

  test("--fix-diff at the root prints a patch and changes no file", () => {
    const root = repository({ ...MONOREPO, "apps/api/index.js": FIXABLE });
    const run = nd(root, ".", "--fix-diff");
    assert.match(run.out, /^diff --git a\/apps\/api\/index\.js|^--- a\/apps\/api\/index\.js/m);
    assert.equal(readFileSync(join(root, "apps/api/index.js"), "utf8"), FIXABLE);
  });
});

describe("what the review of this phase found", () => {
  test("--only leaves a second checkout alone, for reports and for fixes", () => {
    const root = repository({ "package.json": PKG, "src/server.js": EVAL + FIXABLE });
    git(root, "worktree", "add", "-q", join(root, "wt/feature"), "-b", "feature");
    const report = jsonOf(nd(root, ".", "--only", "**/*.js", "--json", "--blocking", "none"));
    assert.deepEqual(filesOf(report.findings), ["src/server.js"]);
    const { out } = nd(root, ".", "--fix-diff", "--only", "**/*.js");
    assert.equal(out.includes("wt/feature"), false);
  });

  test("a pattern that names nothing does not open node_modules", () => {
    const root = folder({ "package.json": PKG, "a.js": CLEAN, "node_modules/dep/x.mjs": EVAL, "dist/x.mjs": EVAL });
    const all = jsonOf(nd(root, ".", "--only", "**/*.mjs", "--json", "--blocking", "none"));
    assert.deepEqual(filesOf(all.findings), []);
    const named = jsonOf(nd(root, ".", "--only", "dist/**/*.mjs", "--json", "--blocking", "none"));
    assert.deepEqual(filesOf(named.findings), ["dist/x.mjs"]);
  });

  test("one Dockerfile finding is not a score of 0", async () => {
    const root = folder({ "package.json": PKG, "Dockerfile": RUNS_AS_ROOT });
    const report = await scanProject({ rootDirectory: root });
    assert.equal(report.findings.length > 0, true);
    assert.equal(report.score.score > 0 && report.score.score < 100, true, String(report.score.score));
  });

  test("source outside every package is named, and tool configuration is not", () => {
    const files = { "package.json": '{"name":"m","private":true,"workspaces":["client"]}', "client/package.json": pkg("client"), "client/i.js": CLEAN, "eslint.config.js": CLEAN };
    assert.equal(nd(folder(files), ".", "--blocking", "none").err.includes("no workspace package"), false);
    const run = nd(folder({ ...files, "server.js": EVAL }), ".", "--blocking", "none");
    assert.match(run.err, /1 source file\(s\) belong to no workspace package and were not checked: server\.js/);
  });
});
