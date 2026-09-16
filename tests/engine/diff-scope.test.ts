/**
 * Scoped runs (`--diff`, `--staged`, `--changed-files-from`, `--scope lines`).
 *
 * An audit of the review path built real repositories and ran the old code
 * against them. Every defect it found failed in the same direction — silently,
 * toward a wrong PASS — and none of them had a test:
 *
 *   docs-only branch vs main        →  scanned the whole project, 5 errors, exit 1
 *   unreachable base ref            →  scanned the whole project, nothing on stderr
 *   --diff HEAD (the documented default, written out)
 *                                   →  "✓ No findings", exit 0, with a new defect present
 *   --changed-files-from + --scope lines
 *                                   →  hid every finding, exit 0
 *   --include-untracked --scope lines
 *                                   →  a brand-new file was never gated
 *   scanning packages/api inside a repo
 *                                   →  ENOENT, 0 findings, "100/100 healthy", exit 0
 *
 * So these tests drive the real module against real git repositories, and each
 * one pins the direction the failure used to go.
 */

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { ScopeError, changedLineIndex, isOnChangedLine, resolveDiffScope } from "../../src/core/diff-scope.ts";

const run = promisify(execFile);

const SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), "nd-scope-")));
const GLOBAL_CONFIG = join(SANDBOX, "global.gitconfig");
await writeFile(GLOBAL_CONFIG, "[init]\n\tdefaultBranch = main\n[user]\n\tname = Dev\n\temail = dev@example.com\n");
for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
process.env.GIT_CONFIG_GLOBAL = GLOBAL_CONFIG;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.HOME = SANDBOX;
process.env.GIT_CEILING_DIRECTORIES = SANDBOX;

after(() => rmSync(SANDBOX, { recursive: true, force: true }));

const git = async (cwd: string, ...args: string[]): Promise<string> => (await run("git", args, { cwd })).stdout;

const put = async (root: string, rel: string, content: string): Promise<void> => {
  await mkdir(join(root, rel, ".."), { recursive: true });
  await writeFile(join(root, rel), content);
};

/** A repository with one commit holding `files`. */
const makeRepo = async (files: Record<string, string>): Promise<string> => {
  const dir = await mkdtemp(join(SANDBOX, "repo-"));
  await git(dir, "init", "-q");
  for (const [rel, content] of Object.entries(files)) await put(dir, rel, content);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "base");
  return dir;
};

const paths = (scope: { files: { scanPath: string }[] }): string[] => scope.files.map((f) => f.scanPath).sort();

describe("an empty scope reviews nothing — it never means 'scan everything'", () => {
  test("a branch that changed only documentation", async () => {
    const repo = await makeRepo({ "src/a.js": "const a = 1;\n", "README.md": "# docs\n" });
    await git(repo, "checkout", "-q", "-b", "docs");
    await put(repo, "README.md", "# docs, revised\n");
    await git(repo, "commit", "-qam", "docs");

    const scope = await resolveDiffScope({ diff: "main" }, repo);
    assert.ok(scope);
    assert.equal(scope.empty, true);
    assert.deepEqual(scope.files, []);
  });

  test("nothing staged", async () => {
    const repo = await makeRepo({ "src/a.js": "const a = 1;\n" });
    const scope = await resolveDiffScope({ staged: true }, repo);
    assert.ok(scope);
    assert.equal(scope.empty, true);
  });

  test("a changed-file list naming no source file", async () => {
    const repo = await makeRepo({ "src/a.js": "const a = 1;\n" });
    const list = join(SANDBOX, "list-nonsource.txt");
    await writeFile(list, "README.md\ndocs/guide.md\n");
    const scope = await resolveDiffScope({ changedFilesFrom: list }, repo);
    assert.ok(scope);
    assert.equal(scope.empty, true);
  });

  test("no selector at all returns null, which is the only full scan", async () => {
    const repo = await makeRepo({ "src/a.js": "const a = 1;\n" });
    assert.equal(await resolveDiffScope({}, repo), null);
  });
});

describe("a broken base stops the run instead of reviewing everything", () => {
  test("an unreachable ref is a git error naming the ref", async () => {
    const repo = await makeRepo({ "src/a.js": "const a = 1;\n" });
    await assert.rejects(
      () => resolveDiffScope({ diff: "origin/nope" }, repo),
      (error: unknown) => error instanceof ScopeError && error.kind === "git" && /origin\/nope/.test(error.message),
    );
  });

  test("a directory outside any repository is a git error", async () => {
    const plain = await mkdtemp(join(SANDBOX, "plain-"));
    await assert.rejects(
      () => resolveDiffScope({ diff: true }, plain),
      (error: unknown) => error instanceof ScopeError && error.kind === "git",
    );
  });

  test("--scope lines with only a file list is a usage error, not a silent pass", async () => {
    const repo = await makeRepo({ "src/a.js": "const a = 1;\n" });
    const list = join(SANDBOX, "list-lines.txt");
    await writeFile(list, "src/a.js\n");
    await assert.rejects(
      () => resolveDiffScope({ changedFilesFrom: list, lineScope: true }, repo),
      (error: unknown) => error instanceof ScopeError && error.kind === "usage",
    );
  });

  test("--staged and --diff together is a usage error", async () => {
    const repo = await makeRepo({ "src/a.js": "const a = 1;\n" });
    await assert.rejects(
      () => resolveDiffScope({ staged: true, diff: "main" }, repo),
      (error: unknown) => error instanceof ScopeError && error.kind === "usage",
    );
  });
});

describe("--diff HEAD means the same as bare --diff", () => {
  test("spelling the default out loud does not empty the scope", async () => {
    // It expanded to `HEAD...HEAD`, which is nothing at all.
    const repo = await makeRepo({ "src/a.js": "L1\nL2\n" });
    await put(repo, "src/a.js", "L1\nL2\nL3-new\n");

    const bare = await resolveDiffScope({ diff: true }, repo);
    const explicit = await resolveDiffScope({ diff: "HEAD" }, repo);
    assert.deepEqual(paths(bare!), ["src/a.js"]);
    assert.deepEqual(paths(explicit!), ["src/a.js"]);
    assert.deepEqual(explicit!.files[0]!.ranges, [{ start: 3, end: 3 }]);
  });
});

describe("the file list, the line ranges and the bytes all come from one comparison", () => {
  test("uncommitted lines shift the ranges with the code, not out from under it", async () => {
    // The old code took ranges from `base...HEAD` (committed only) and read the
    // working tree, so three uncommitted comment lines hid a real defect.
    const repo = await makeRepo({ "src/a.js": "L1\nL2\n" });
    await git(repo, "checkout", "-q", "-b", "feature");
    await put(repo, "src/a.js", "L1\nL2\nTARGET\n");
    await git(repo, "commit", "-qam", "add target");
    await put(repo, "src/a.js", "// c1\n// c2\n// c3\nL1\nL2\nTARGET\n");

    const scope = await resolveDiffScope({ diff: "main" }, repo);
    const index = changedLineIndex(scope!);
    // TARGET now lives on line 6; the comments are lines 1-3.
    assert.equal(isOnChangedLine(index, "src/a.js", 6), true, "the moved line must still be in scope");
  });

  test("a base branch that moved on after the fork is not attributed to this change", async () => {
    // The merge base, not the tip: otherwise every newer commit on main becomes
    // part of the pull request.
    const repo = await makeRepo({ "src/a.js": "L1\n", "src/b.js": "L1\n" });
    await git(repo, "checkout", "-q", "-b", "feature");
    await put(repo, "src/a.js", "L1\nfeature-line\n");
    await git(repo, "commit", "-qam", "feature");
    await git(repo, "checkout", "-q", "main");
    await put(repo, "src/b.js", "L1\nmain-moved-on\n");
    await git(repo, "commit", "-qam", "main moves");
    await git(repo, "checkout", "-q", "feature");

    const scope = await resolveDiffScope({ diff: "main" }, repo);
    assert.deepEqual(paths(scope!), ["src/a.js"], "src/b.js belongs to main, not to this change");
  });
});

describe("files git has never seen", () => {
  test("an untracked file is in scope with every line changed", async () => {
    // `git diff` has no hunks for it, so line scope could never gate it.
    const repo = await makeRepo({ "src/a.js": "L1\n" });
    await put(repo, "src/new.js", "L1\nL2\n");

    const without = await resolveDiffScope({ diff: true }, repo);
    assert.deepEqual(paths(without!), []);

    const scope = await resolveDiffScope({ diff: true, includeUntracked: true }, repo);
    assert.deepEqual(paths(scope!), ["src/new.js"]);
    assert.equal(scope!.files[0]!.ranges, "all");
    assert.equal(isOnChangedLine(changedLineIndex(scope!), "src/new.js", 2), true);
  });

  test("a deleted file is not something to analyse", async () => {
    const repo = await makeRepo({ "src/a.js": "L1\n", "src/gone.js": "L1\n" });
    await git(repo, "rm", "-q", "src/gone.js");
    const scope = await resolveDiffScope({ staged: true }, repo);
    assert.deepEqual(paths(scope!), []);
  });

  test("a path in the changed-file list that no longer exists is skipped", async () => {
    // Analysing it marked the report incomplete, which turned a gate into a pass.
    const repo = await makeRepo({ "src/a.js": "L1\n" });
    const list = join(SANDBOX, "list-missing.txt");
    await writeFile(list, "src/a.js\nsrc/deleted.js\n");
    const scope = await resolveDiffScope({ changedFilesFrom: list }, repo);
    assert.deepEqual(paths(scope!), ["src/a.js"]);
  });
});

describe("paths are repo-root-relative, and the scan directory may be deeper", () => {
  test("scanning a package subdirectory maps paths to that directory", async () => {
    // Resolving a repo-root path against the package dir produced
    // packages/api/packages/api/... — an ENOENT and a false "healthy".
    const repo = await makeRepo({ "packages/api/src/server.js": "L1\n", "packages/web/src/app.js": "L1\n" });
    await put(repo, "packages/api/src/server.js", "L1\nL2\n");
    await put(repo, "packages/web/src/app.js", "L1\nL2\n");

    const scope = await resolveDiffScope({ diff: true }, join(repo, "packages", "api"));
    assert.deepEqual(paths(scope!), ["src/server.js"], "web belongs to a different package");
    assert.equal(scope!.files[0]!.absPath, join(repo, "packages/api/src/server.js"));
  });

  test("a non-ASCII path survives, and a rename is not the whole file", async () => {
    const repo = await makeRepo({ "src/café.js": "L1\nL2\n", "src/old.js": "L1\nL2\nL3\n" });
    await put(repo, "src/café.js", "L1\nL2\nL3-new\n");
    await git(repo, "mv", "src/old.js", "src/renamed.js");
    await put(repo, "src/renamed.js", "L1\nL2\nL3\nL4-added\n");
    await git(repo, "add", "-A");
    // Even with rename detection turned off in the repository's own config.
    await git(repo, "config", "diff.renames", "false");

    const scope = await resolveDiffScope({ staged: true }, repo);
    assert.deepEqual(paths(scope!), ["src/café.js", "src/renamed.js"]);
    const renamed = scope!.files.find((f) => f.scanPath === "src/renamed.js")!;
    assert.deepEqual(renamed.ranges, [{ start: 4, end: 4 }], "only the added line, not the whole file");
  });
});

describe("--staged says when the working tree has drifted from the index", () => {
  test("a file with further unstaged edits is named", async () => {
    // Line numbers come from the index; the analyzer reads the working tree.
    const repo = await makeRepo({ "src/a.js": "L1\nL2\n" });
    await put(repo, "src/a.js", "L1\nL2\nstaged\n");
    await git(repo, "add", "-A");
    await put(repo, "src/a.js", "unstaged\nL1\nL2\nstaged\n");

    const scope = await resolveDiffScope({ staged: true }, repo);
    assert.deepEqual(scope!.driftWarnings, ["src/a.js"]);
  });

  test("a cleanly staged file produces no warning", async () => {
    const repo = await makeRepo({ "src/a.js": "L1\nL2\n" });
    await put(repo, "src/a.js", "L1\nL2\nstaged\n");
    await git(repo, "add", "-A");
    const scope = await resolveDiffScope({ staged: true }, repo);
    assert.deepEqual(scope!.driftWarnings, []);
  });
});
