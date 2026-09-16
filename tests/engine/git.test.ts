/**
 * The git plumbing layer (src/core/git.ts).
 *
 * Every test drives REAL repositories through the real git binary, because each
 * defect this module exists to fix was a disagreement between what the old code
 * assumed git prints and what git actually prints.
 *
 * ISOLATION. The developer's own git config must not decide these results, so
 * before anything runs this file points git at a config file it owns
 * (`GIT_CONFIG_GLOBAL`), disables the system file, moves `HOME` and
 * `XDG_CONFIG_HOME` (the default `core.excludesFile` and attributes live under
 * the latter), sets a ceiling so a sandbox directory can never be discovered as
 * part of some enclosing repository, and drops every inherited `GIT_*` variable
 * — a pre-commit hook running `npm test` exports `GIT_INDEX_FILE`, which would
 * otherwise point these temp repos at the outer repository's index.
 *
 * node:test runs each file in its own process, so mutating `process.env` here
 * reaches the module under test (whose `runGit` passes `process.env` through)
 * and nothing else.
 */

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  GitError,
  addedLineRanges,
  changedFiles,
  mergeBase,
  readContent,
  repoRoot,
  resolveCommit,
  runGit,
  toScanRelative,
} from "../../src/core/git.ts";
import type { ChangedFile, GitErrorKind } from "../../src/core/git.ts";

const run = promisify(execFile);

// ---------------------------------------------------------------------------
// Sandbox and environment isolation.
// ---------------------------------------------------------------------------

/** As `os.tmpdir()` spells it — on macOS a symlink path under `/var`. */
const SANDBOX_AS_GIVEN = mkdtempSync(join(tmpdir(), "nd-git-"));
const SANDBOX = realpathSync(SANDBOX_AS_GIVEN);
const GLOBAL_CONFIG = join(SANDBOX, "global.gitconfig");
const BASE_GLOBAL_CONFIG = [
  "[init]",
  "\tdefaultBranch = main",
  "[user]",
  "\tname = Dev",
  "\temail = dev@example.com",
  "[commit]",
  "\tgpgsign = false",
  "",
].join("\n");
writeFileSync(GLOBAL_CONFIG, BASE_GLOBAL_CONFIG);

for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
process.env.GIT_CONFIG_GLOBAL = GLOBAL_CONFIG;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.HOME = SANDBOX;
process.env.XDG_CONFIG_HOME = join(SANDBOX, "xdg");
process.env.GIT_CEILING_DIRECTORIES = SANDBOX;

after(() => rmSync(SANDBOX, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await run("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout;

const put = async (root: string, rel: string, content: string): Promise<void> => {
  const full = join(root, rel);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, content);
};

/** `n` numbered lines, each `L<i>`, newline-terminated. */
const numbered = (n: number): string => Array.from({ length: n }, (_, i) => `L${i + 1}\n`).join("");

/** A fresh repository with one commit holding `files`. */
const makeRepo = async (files: Record<string, string>): Promise<string> => {
  const dir = await mkdtemp(join(SANDBOX, "repo-"));
  await git(dir, "init", "-q");
  for (const [rel, content] of Object.entries(files)) await put(dir, rel, content);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "base");
  return dir;
};

const expectGitError = async (promise: Promise<unknown>, kind: GitErrorKind, message?: RegExp): Promise<GitError> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GitError, `expected GitError, got ${String(error)}`);
    assert.equal(error.kind, kind, error.message);
    if (message) assert.match(error.message, message);
    return error;
  }
  assert.fail(`expected GitError(${kind}), but the call resolved`);
};

const summary = (files: ChangedFile[]): string[] =>
  files.map((f) => (f.oldPath === undefined ? `${f.status} ${f.path}` : `${f.status} ${f.oldPath} -> ${f.path}`));

const nthLine = (content: string, line: number): string | undefined => content.split("\n")[line - 1];

/** Temporarily set environment variables, restoring them afterwards. */
const withEnv = async <T>(vars: Record<string, string>, body: () => Promise<T>): Promise<T> => {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

// ---------------------------------------------------------------------------
// runGit
// ---------------------------------------------------------------------------

describe("runGit — a non-zero exit is an answer, a missing binary is not", () => {
  test("a failing command resolves with ok:false and its exit code", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    const result = await runGit(["rev-parse", "--verify", "-q", "no-such-ref"], dir);
    assert.equal(result.ok, false);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
  });

  test("a git binary that cannot be spawned throws git-missing", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    const emptyBin = join(SANDBOX, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    await withEnv({ PATH: emptyBin }, async () => {
      await expectGitError(runGit(["--version"], dir), "git-missing", /on PATH/);
    });
  });

  test("a directory that does not exist is not-a-repo, not a missing git", async () => {
    // Node reports a missing cwd as `spawn git ENOENT` — identical to a missing
    // binary. Sending someone to install git they already have is the wrong fix.
    await expectGitError(runGit(["--version"], join(SANDBOX, "does-not-exist")), "not-a-repo", /not an existing directory/);
    await expectGitError(repoRoot(join(SANDBOX, "does-not-exist")), "not-a-repo");
  });
});

// ---------------------------------------------------------------------------
// repoRoot / resolveCommit / mergeBase
// ---------------------------------------------------------------------------

describe("repoRoot", () => {
  test("returns the realpath of the work tree root, from a subdirectory reached through a symlink", async () => {
    const dir = await makeRepo({ "packages/api/src/x.js": "x\n" });
    const link = join(SANDBOX, `link-${Date.now()}`);
    await symlink(dir, link);
    const root = await repoRoot(join(link, "packages", "api"));
    assert.equal(root, realpathSync(dir));
    if (SANDBOX_AS_GIVEN !== SANDBOX) {
      // macOS: tmpdir() is /var/folders/…, a symlink into /private/var.
      const viaTmpdir = join(SANDBOX_AS_GIVEN, dir.slice(SANDBOX.length + 1));
      assert.equal(await repoRoot(viaTmpdir), realpathSync(dir));
    }
  });

  test("a plain directory throws not-a-repo", async () => {
    const plain = await mkdtemp(join(SANDBOX, "plain-"));
    await expectGitError(repoRoot(plain), "not-a-repo", /not inside a git work tree/);
  });

  test("the .git directory itself is not a work tree", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    await expectGitError(repoRoot(join(dir, ".git")), "not-a-repo");
  });
});

describe("resolveCommit", () => {
  test("resolves HEAD and a branch to the full sha", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    const head = (await git(dir, "rev-parse", "HEAD")).trim();
    assert.equal(await resolveCommit(dir, "HEAD"), head);
    assert.equal(await resolveCommit(dir, "main"), head);
    assert.match(head, /^[0-9a-f]{40}$/);
  });

  test("a missing ref throws bad-ref naming the ref", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    await expectGitError(resolveCommit(dir, "origin/does-not-exist"), "bad-ref", /"origin\/does-not-exist"/);
  });

  test("a ref that names a tree, or looks like an option, is bad-ref", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    const tree = (await git(dir, "rev-parse", "HEAD^{tree}")).trim();
    await expectGitError(resolveCommit(dir, tree), "bad-ref");
    await expectGitError(resolveCommit(dir, "--output=x"), "bad-ref");
  });

  test("outside a repository it is not-a-repo, not bad-ref", async () => {
    const plain = await mkdtemp(join(SANDBOX, "plain-"));
    await expectGitError(resolveCommit(plain, "HEAD"), "not-a-repo");
  });
});

describe("mergeBase", () => {
  /** base ─┬─ main-2 (main tip)   and   └─ feature-1 (feature tip). */
  const divergent = async (): Promise<{ dir: string; fork: string; mainTip: string }> => {
    const dir = await makeRepo({ "a.js": numbered(3) });
    const fork = (await git(dir, "rev-parse", "HEAD")).trim();
    await git(dir, "checkout", "-q", "-b", "feature");
    await put(dir, "feature.js", "f\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", "feature-1");
    await git(dir, "checkout", "-q", "main");
    await put(dir, "main.js", "m\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", "main-2");
    const mainTip = (await git(dir, "rev-parse", "HEAD")).trim();
    await git(dir, "checkout", "-q", "feature");
    return { dir, fork, mainTip };
  };

  test("returns the fork point, not the tip of the base branch", async () => {
    const { dir, fork, mainTip } = await divergent();
    assert.notEqual(fork, mainTip, "the fixture must have moved main past the fork");
    assert.equal(await mergeBase(dir, "main"), fork);
    assert.equal(await mergeBase(dir, "main", "feature"), fork);
  });

  test("a misspelt ref is bad-ref, not no-merge-base", async () => {
    const { dir } = await divergent();
    await expectGitError(mergeBase(dir, "mian"), "bad-ref", /"mian"/);
  });

  test("a --depth 1 clone throws no-merge-base with the fetch-depth fix", async () => {
    const { dir } = await divergent();
    const clone = join(SANDBOX, `shallow-${Date.now()}`);
    await run("git", ["clone", "-q", "--depth", "1", "--no-single-branch", `file://${dir}`, clone]);
    assert.equal((await git(clone, "rev-parse", "--is-shallow-repository")).trim(), "true");
    const error = await expectGitError(mergeBase(clone, "origin/main", "origin/feature"), "no-merge-base", /shallow/);
    assert.match(error.message, /fetch-depth: 0/);
    // Distinguished from a ref that is simply absent in the same clone.
    await expectGitError(mergeBase(clone, "origin/nope", "origin/feature"), "bad-ref");
  });

  test("a default --depth 1 clone lacks the base branch: bad-ref that names the shallow clone", async () => {
    // What CI checkouts actually produce: one branch, one commit, no origin/main.
    const { dir } = await divergent();
    const clone = join(SANDBOX, `single-${Date.now()}`);
    await run("git", ["clone", "-q", "--depth", "1", "--branch", "feature", `file://${dir}`, clone]);
    const error = await expectGitError(mergeBase(clone, "origin/main"), "bad-ref", /"origin\/main"/);
    assert.match(error.message, /shallow/);
    assert.match(error.message, /fetch-depth: 0/);
    // A full clone missing a ref gets no shallow advice.
    const full = await expectGitError(resolveCommit(dir, "origin/main"), "bad-ref");
    assert.doesNotMatch(full.message, /shallow/);
  });

  test("unrelated histories are no-merge-base, without blaming a shallow clone", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    await git(dir, "checkout", "-q", "--orphan", "other");
    await git(dir, "commit", "-q", "--allow-empty", "-m", "orphan");
    const error = await expectGitError(mergeBase(dir, "main", "other"), "no-merge-base", /unrelated/);
    assert.doesNotMatch(error.message, /shallow/);
  });
});

// ---------------------------------------------------------------------------
// changedFiles
// ---------------------------------------------------------------------------

describe("changedFiles — worktree and index are different questions", () => {
  test("worktree mode sees staged and unstaged modifications, additions and deletions", async () => {
    const dir = await makeRepo({ "mod.js": "a\n", "unstaged.js": "u\n", "del.js": "d\n" });
    await put(dir, "mod.js", "a2\n");
    await git(dir, "add", "mod.js");
    await put(dir, "unstaged.js", "u2\n");
    await rm(join(dir, "del.js"));
    await put(dir, "added.js", "new\n");
    await git(dir, "add", "added.js");
    await put(dir, "untracked.js", "?\n");

    const files = await changedFiles(dir, { against: "HEAD", mode: "worktree" });
    assert.deepEqual(summary(files), ["added added.js", "deleted del.js", "modified mod.js", "modified unstaged.js"]);

    const withUntracked = await changedFiles(dir, { against: "HEAD", mode: "worktree", includeUntracked: true });
    assert.deepEqual(summary(withUntracked), [
      "added added.js",
      "deleted del.js",
      "modified mod.js",
      "modified unstaged.js",
      "untracked untracked.js",
    ]);
  });

  test("index mode sees only what is staged", async () => {
    const dir = await makeRepo({ "staged.js": "s\n", "unstaged.js": "u\n", "del.js": "d\n" });
    await put(dir, "staged.js", "s2\n");
    await git(dir, "add", "staged.js");
    await put(dir, "unstaged.js", "u2\n");
    await rm(join(dir, "del.js")); // deleted on disk, not staged
    await put(dir, "untracked.js", "?\n");

    assert.deepEqual(summary(await changedFiles(dir, { against: "HEAD", mode: "index" })), ["modified staged.js"]);
    assert.deepEqual(summary(await changedFiles(dir, { against: "HEAD", mode: "index", includeUntracked: true })), [
      "modified staged.js",
      "untracked untracked.js",
    ]);
  });

  test("--diff HEAD is the working tree against HEAD, never an empty HEAD...HEAD", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    await put(dir, "a.js", "b\n");
    assert.deepEqual(summary(await changedFiles(dir, { against: "HEAD", mode: "worktree" })), ["modified a.js"]);
    // A commit sha works the same as the name HEAD.
    const sha = await resolveCommit(dir, "HEAD");
    assert.deepEqual(summary(await changedFiles(dir, { against: sha, mode: "worktree" })), ["modified a.js"]);
  });

  test("a rename is detected with -M even when the repo sets diff.renames=false, and only the edited line counts", async () => {
    const dir = await makeRepo({ "src/move.js": numbered(10) });
    await git(dir, "config", "diff.renames", "false");
    await git(dir, "mv", "src/move.js", "src/moved.js");
    await put(dir, "src/moved.js", numbered(10).replace("L5\n", "CHANGED\n"));

    // Control: the config genuinely disables rename detection without -M.
    const plain = await git(dir, "diff", "--name-status", "HEAD");
    assert.match(plain, /^D\tsrc\/move\.js$/m);
    assert.match(plain, /^A\tsrc\/moved\.js$/m);

    for (const mode of ["worktree", "index"] as const) {
      if (mode === "index") await git(dir, "add", "-A");
      const files = await changedFiles(dir, { against: "HEAD", mode });
      assert.deepEqual(summary(files), ["renamed src/move.js -> src/moved.js"], mode);
      const [file] = files;
      assert.deepEqual(await addedLineRanges(dir, { against: "HEAD", mode, ...file! }), [{ start: 5, end: 5 }], mode);
    }
  });

  test("names with a space, a quote and non-ASCII come back exact, never C-quoted", async () => {
    const names = ["src/my file.js", 'src/quo"te.js', "src/café.js"];
    const dir = await makeRepo(Object.fromEntries(names.map((n) => [n, "one\n"])));
    for (const name of names) await put(dir, name, "one\ntwo\n");

    // Control: without -z git quotes the non-ASCII and the quoted names.
    const plain = await git(dir, "diff", "--name-only", "HEAD");
    assert.match(plain, /"src\/caf\\303\\251\.js"/);

    const files = await changedFiles(dir, { against: "HEAD", mode: "worktree" });
    assert.deepEqual(
      files.map((f) => f.path),
      [...names].sort(),
    );
    for (const f of files) {
      assert.deepEqual(await addedLineRanges(dir, { against: "HEAD", mode: "worktree", ...f }), [{ start: 2, end: 2 }]);
      assert.equal(await readContent(dir, f.path, "worktree"), "one\ntwo\n");
    }
  });

  test("an unreachable ref throws bad-ref instead of returning an empty list", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    await put(dir, "a.js", "b\n");
    await expectGitError(
      changedFiles(dir, { against: "0123456789abcdef0123456789abcdef01234567", mode: "worktree" }),
      "bad-ref",
    );
    await expectGitError(changedFiles(dir, { against: "origin/main", mode: "worktree" }), "bad-ref");
  });

  test("outside a repository throws not-a-repo instead of returning an empty list", async () => {
    const plain = await mkdtemp(join(SANDBOX, "plain-"));
    await put(plain, "a.js", "a\n");
    await expectGitError(changedFiles(plain, { against: "HEAD", mode: "worktree" }), "not-a-repo");
  });

  test("called from a subdirectory, paths are repo-root-relative and cover the whole repository", async () => {
    const dir = await makeRepo({ "packages/api/src/x.js": "x\n", "packages/web/y.js": "y\n", "root.js": "r\n" });
    await put(dir, "packages/api/src/x.js", "x2\n");
    await put(dir, "packages/web/y.js", "y2\n");
    await put(dir, "packages/api/new.js", "n\n");
    await put(dir, "top-untracked.js", "t\n");
    const api = join(dir, "packages", "api");

    const files = await changedFiles(api, { against: "HEAD", mode: "worktree", includeUntracked: true });
    assert.deepEqual(summary(files), [
      "untracked packages/api/new.js",
      "modified packages/api/src/x.js",
      "modified packages/web/y.js",
      "untracked top-untracked.js",
    ]);

    const root = await repoRoot(api);
    assert.deepEqual(
      files.map((f) => toScanRelative(root, api, f.path)),
      ["new.js", "src/x.js", null, null],
    );
  });

  test("the first commit: HEAD with no commits diffs against the empty tree", async () => {
    const dir = await mkdtemp(join(SANDBOX, "unborn-"));
    await git(dir, "init", "-q");
    await put(dir, "a.js", "a\n");
    await git(dir, "add", "a.js");
    const files = await changedFiles(dir, { against: "HEAD", mode: "index" });
    assert.deepEqual(summary(files), ["added a.js"]);
    assert.equal(await addedLineRanges(dir, { against: "HEAD", mode: "index", ...files[0]! }), "all");
    // A modified-status request on an unborn HEAD still resolves (every line is new).
    assert.deepEqual(
      await addedLineRanges(dir, { against: "HEAD", mode: "index", path: "a.js", status: "modified" }),
      [{ start: 1, end: 1 }],
    );
    // resolveCommit is strict: there is no commit to name.
    await expectGitError(resolveCommit(dir, "HEAD"), "bad-ref", /no commits yet/);
  });

  test("git rm --cached: one entry per path — untracked in the worktree, deleted in the index", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    await git(dir, "rm", "-q", "--cached", "a.js");
    assert.deepEqual(
      summary(await changedFiles(dir, { against: "HEAD", mode: "worktree", includeUntracked: true })),
      ["untracked a.js"],
    );
    assert.deepEqual(summary(await changedFiles(dir, { against: "HEAD", mode: "index", includeUntracked: true })), [
      "deleted a.js",
    ]);
  });

  test("an unresolved conflict fails the staged view loudly; the working tree still lists it", async () => {
    const dir = await makeRepo({ "a.js": numbered(5) });
    await git(dir, "checkout", "-q", "-b", "feat");
    await put(dir, "a.js", numbered(5).replace("L3\n", "FEAT\n"));
    await git(dir, "commit", "-q", "-am", "feat");
    await git(dir, "checkout", "-q", "main");
    await put(dir, "a.js", numbered(5).replace("L3\n", "MAIN\n"));
    await git(dir, "commit", "-q", "-am", "main");
    await assert.rejects(git(dir, "merge", "-q", "feat")); // conflicts, exits non-zero

    await expectGitError(changedFiles(dir, { against: "HEAD", mode: "index" }), "failed", /unresolved merge conflict/);
    assert.deepEqual(summary(await changedFiles(dir, { against: "HEAD", mode: "worktree" })), ["modified a.js"]);
    assert.equal(await readContent(dir, "a.js", "index"), null);

    // `diff --cached` prints only "* Unmerged path a.js" and exits 0; that must
    // not parse as "no added lines".
    const conflicted = { against: "HEAD", path: "a.js", status: "modified" as const };
    await expectGitError(addedLineRanges(dir, { ...conflicted, mode: "index" }), "failed", /unresolved merge conflict/);
    // The working tree is a plain two-way diff against HEAD: the markers and FEAT are added lines.
    const worktree = await addedLineRanges(dir, { ...conflicted, mode: "worktree" });
    assert.deepEqual(worktree, [
      { start: 3, end: 3 },
      { start: 5, end: 7 },
    ]);
    const content = (await readContent(dir, "a.js", "worktree"))!;
    assert.equal(nthLine(content, 3), "<<<<<<< HEAD");
    assert.equal(nthLine(content, 7), ">>>>>>> feat");
  });

  test("an embedded repository is not listed as an untracked file", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    const nested = join(dir, "vendor", "nested");
    await mkdir(nested, { recursive: true });
    await git(nested, "init", "-q");
    await put(nested, "x.js", "x\n");
    await git(nested, "add", "-A");
    await git(nested, "commit", "-q", "-m", "nested");
    await put(dir, "b.js", "b\n");
    // Control: git lists the embedded repository as one directory entry.
    assert.match(await git(dir, "ls-files", "--others", "--exclude-standard"), /^vendor\/nested\/$/m);
    assert.deepEqual(
      summary(await changedFiles(dir, { against: "HEAD", mode: "worktree", includeUntracked: true })),
      ["untracked b.js"],
    );
  });

  test("a globally configured core.excludesFile is honoured — why runGit does not isolate global config", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    await put(dir, "debug.log", "noise\n");
    await put(dir, "b.js", "b\n");
    const ignoreFile = join(SANDBOX, "global-ignore");
    await writeFile(ignoreFile, "*.log\n");
    await git(dir, "config", "--global", "core.excludesFile", ignoreFile);
    try {
      const files = await changedFiles(dir, { against: "HEAD", mode: "worktree", includeUntracked: true });
      assert.deepEqual(summary(files), ["untracked b.js"]);
    } finally {
      await writeFile(GLOBAL_CONFIG, BASE_GLOBAL_CONFIG);
    }
  });
});

// ---------------------------------------------------------------------------
// addedLineRanges
// ---------------------------------------------------------------------------

describe("addedLineRanges — new-side lines, from the side that will be analysed", () => {
  test("a pure insertion at the top shifts the later edit's range", async () => {
    const dir = await makeRepo({ "a.js": numbered(5) });
    await put(dir, "a.js", `NEW1\nNEW2\n${numbered(5).replace("L4\n", "FOUR\n")}`);
    const ranges = await addedLineRanges(dir, { against: "HEAD", mode: "worktree", path: "a.js", status: "modified" });
    assert.deepEqual(ranges, [
      { start: 1, end: 2 },
      { start: 6, end: 6 },
    ]);
    const content = (await readContent(dir, "a.js", "worktree"))!;
    assert.equal(nthLine(content, 6), "FOUR");
  });

  test("a deletion-only hunk adds no range", async () => {
    const dir = await makeRepo({ "a.js": numbered(5) });
    await put(dir, "a.js", numbered(5).replace("L3\n", ""));
    // Control: git did produce a hunk — a `+2,0` one.
    assert.match(await git(dir, "diff", "-U0", "HEAD", "--", "a.js"), /^@@ -3 \+2,0 @@/m);
    assert.deepEqual(await addedLineRanges(dir, { against: "HEAD", mode: "worktree", path: "a.js", status: "modified" }), []);
  });

  test("status shortcuts: added, untracked and copied are all; deleted is none", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    const base = { against: "HEAD", mode: "worktree" as const, path: "a.js" };
    assert.equal(await addedLineRanges(dir, { ...base, status: "added" }), "all");
    assert.equal(await addedLineRanges(dir, { ...base, status: "untracked" }), "all");
    assert.equal(await addedLineRanges(dir, { ...base, status: "copied", oldPath: "b.js" }), "all");
    assert.deepEqual(await addedLineRanges(dir, { ...base, status: "deleted" }), []);
  });

  test("staged, then edited again: each mode's ranges match that mode's content", async () => {
    const dir = await makeRepo({ "a.js": numbered(10) });
    const staged = numbered(10).replace("L2\n", "STAGED\n");
    await put(dir, "a.js", staged);
    await git(dir, "add", "a.js");
    const worktree = `TOP1\nTOP2\nTOP3\n${staged}`;
    await put(dir, "a.js", worktree);

    const indexContent = await readContent(dir, "a.js", "index");
    const worktreeContent = await readContent(dir, "a.js", "worktree");
    assert.equal(indexContent, staged);
    assert.equal(worktreeContent, worktree);

    const indexRanges = await addedLineRanges(dir, { against: "HEAD", mode: "index", path: "a.js", status: "modified" });
    assert.deepEqual(indexRanges, [{ start: 2, end: 2 }]);
    assert.equal(nthLine(indexContent!, 2), "STAGED");

    const worktreeRanges = await addedLineRanges(dir, {
      against: "HEAD",
      mode: "worktree",
      path: "a.js",
      status: "modified",
    });
    assert.deepEqual(worktreeRanges, [
      { start: 1, end: 3 },
      { start: 5, end: 5 },
    ]);
    assert.equal(nthLine(worktreeContent!, 5), "STAGED");

    // changedFiles lists the file once in each mode.
    assert.deepEqual(summary(await changedFiles(dir, { against: "HEAD", mode: "index" })), ["modified a.js"]);
    assert.deepEqual(summary(await changedFiles(dir, { against: "HEAD", mode: "worktree" })), ["modified a.js"]);
  });

  test("a bracketed route name is a literal path, not a glob that captures a sibling's hunk", async () => {
    const dir = await makeRepo({ "pages/[id].js": "one\n", "pages/i.js": "one\n" });
    await put(dir, "pages/i.js", "one\ntwo\n");
    // Control: as a plain pathspec, `[id].js` globs `i.js` and reports its hunk.
    assert.match(await git(dir, "diff", "-U0", "HEAD", "--", "pages/[id].js"), /^@@ -1,0 \+2 @@/m);
    assert.deepEqual(
      await addedLineRanges(dir, { against: "HEAD", mode: "worktree", path: "pages/[id].js", status: "modified" }),
      [],
    );
    assert.deepEqual(
      await addedLineRanges(dir, { against: "HEAD", mode: "worktree", path: "pages/i.js", status: "modified" }),
      [{ start: 2, end: 2 }],
    );
  });

  test("a binary modification is all, never an empty range list", async () => {
    const dir = await makeRepo({ "img.bin": " " });
    await writeFile(join(dir, "img.bin"), Buffer.from([0, 1, 2, 3, 4]));
    assert.equal(
      await addedLineRanges(dir, { against: "HEAD", mode: "worktree", path: "img.bin", status: "modified" }),
      "all",
    );
  });

  test("bad inputs are errors: an unknown ref, an option-shaped ref, a non-repository", async () => {
    const dir = await makeRepo({ "a.js": "a\n" });
    await put(dir, "a.js", "b\n");
    const base = { mode: "worktree" as const, path: "a.js", status: "modified" as const };
    await expectGitError(addedLineRanges(dir, { ...base, against: "no-such-branch" }), "bad-ref");
    const outFile = join(dir, "written-by-option");
    await expectGitError(addedLineRanges(dir, { ...base, against: `--output=${outFile}` }), "bad-ref");
    assert.equal(existsSync(outFile), false);
    const plain = await mkdtemp(join(SANDBOX, "plain-"));
    await expectGitError(addedLineRanges(plain, { ...base, against: "HEAD" }), "not-a-repo");
  });

  test("hostile user config and environment do not change the parse", async () => {
    const dir = await makeRepo({ "pkg/a.js": numbered(30), "pkg/b.js": numbered(3) });
    // A textconv driver that prepends a line: shifts every hunk by one unless ignored.
    const textconv = join(SANDBOX, "textconv.sh");
    await writeFile(textconv, '#!/bin/sh\necho HEADER\ncat "$1"\n');
    await chmod(textconv, 0o755);
    await put(dir, ".gitattributes", "*.js diff=shout\n");
    await git(dir, "add", ".gitattributes");
    await git(dir, "commit", "-q", "-m", "attributes");

    await put(dir, "pkg/a.js", numbered(30).replace("L2\n", "TWO\n").replace("L5\n", "FIVE\n"));
    await put(dir, "pkg/b.js", numbered(3).replace("L1\n", "ONE\n"));

    const hostile = [
      BASE_GLOBAL_CONFIG,
      "[color]",
      "\tui = always",
      "\tdiff = always",
      "[diff]",
      "\tnoprefix = true",
      "\tmnemonicPrefix = true",
      "\tinterHunkContext = 10",
      "\trelative = true",
      "\talgorithm = patience",
      "\trenames = false",
      "\texternal = /bin/false",
      "[diff \"shout\"]",
      `\ttextconv = ${textconv}`,
      // A diff driver's own external command replaces the patch unless --no-ext-diff.
      "\tcommand = /usr/bin/false",
      "",
    ].join("\n");
    await writeFile(GLOBAL_CONFIG, hostile);
    const sub = join(dir, "pkg");
    try {
      await withEnv({ GIT_DIFF_OPTS: "--unified=5", GIT_EXTERNAL_DIFF: "/bin/false" }, async () => {
        // Control: the hostile setup genuinely breaks a naive reader.
        const naive = await git(sub, "diff", "-U0", "--no-ext-diff", "HEAD", "--", "a.js");
        assert.match(naive, /\[/, "color.ui=always should colour a naive diff");
        assert.doesNotMatch(naive, /^@@ -2 \+2 @@$/m, "the naive diff should not have clean -U0 hunks");

        const files = await changedFiles(sub, { against: "HEAD", mode: "worktree" });
        assert.deepEqual(summary(files), ["modified pkg/a.js", "modified pkg/b.js"]);
        const [a, b] = files;
        assert.deepEqual(await addedLineRanges(sub, { against: "HEAD", mode: "worktree", ...a! }), [
          { start: 2, end: 2 },
          { start: 5, end: 5 },
        ]);
        assert.deepEqual(await addedLineRanges(sub, { against: "HEAD", mode: "worktree", ...b! }), [{ start: 1, end: 1 }]);

        await git(dir, "add", "-A");
        assert.deepEqual(await addedLineRanges(sub, { against: "HEAD", mode: "index", ...a! }), [
          { start: 2, end: 2 },
          { start: 5, end: 5 },
        ]);
        // cat-file never runs the textconv driver.
        assert.equal(await readContent(sub, "pkg/b.js", "index"), numbered(3).replace("L1\n", "ONE\n"));
      });
    } finally {
      await writeFile(GLOBAL_CONFIG, BASE_GLOBAL_CONFIG);
    }
  });
});

// ---------------------------------------------------------------------------
// readContent
// ---------------------------------------------------------------------------

describe("readContent", () => {
  test("returns exact content, CRLF included, for both sides", async () => {
    const dir = await makeRepo({ "crlf.js": "a\r\nb\r\n" });
    await writeFile(join(dir, "crlf.js"), "a\r\nb\r\nc\r\n");
    await git(dir, "add", "crlf.js");
    await writeFile(join(dir, "crlf.js"), "a\r\nb\r\nc\r\nd\r\n");
    assert.equal(await readContent(dir, "crlf.js", "index"), "a\r\nb\r\nc\r\n");
    assert.equal(await readContent(dir, "crlf.js", "worktree"), "a\r\nb\r\nc\r\nd\r\n");
    assert.equal(await readContent(dir, "crlf.js", "worktree"), await readFile(join(dir, "crlf.js"), "utf8"));
  });

  test("null when the path is missing from the chosen side", async () => {
    const dir = await makeRepo({ "gone.js": "g\n", "kept.js": "k\n" });
    await rm(join(dir, "gone.js"));
    await put(dir, "untracked.js", "u\n");
    assert.equal(await readContent(dir, "gone.js", "worktree"), null);
    assert.equal(await readContent(dir, "gone.js", "index"), "g\n"); // still staged
    assert.equal(await readContent(dir, "untracked.js", "index"), null);
    await git(dir, "rm", "-q", "--cached", "kept.js");
    assert.equal(await readContent(dir, "kept.js", "index"), null);
    assert.equal(await readContent(dir, "kept.js", "worktree"), "k\n");
    // A directory is not file content.
    await mkdir(join(dir, "adir"));
    assert.equal(await readContent(dir, "adir", "worktree"), null);
  });

  test("a symlink is null on both sides, never the content of whatever it points at", async () => {
    const outside = join(SANDBOX, "outside-secret.txt");
    await writeFile(outside, "not part of the repository\n");
    const dir = await makeRepo({ "a.js": "a\n" });
    await symlink(outside, join(dir, "link.js"));
    await git(dir, "add", "link.js");
    // Control: git's own view of the staged symlink is its target path.
    assert.equal(await git(dir, "show", ":link.js"), outside);
    assert.equal(await readContent(dir, "link.js", "worktree"), null);
    assert.equal(await readContent(dir, "link.js", "index"), null);
  });

  test("repo-root-relative paths resolve from a subdirectory, in both modes", async () => {
    const dir = await makeRepo({ "packages/api/x.js": "x\n", "other.js": "o\n" });
    const api = join(dir, "packages", "api");
    assert.equal(await readContent(api, "packages/api/x.js", "worktree"), "x\n");
    assert.equal(await readContent(api, "packages/api/x.js", "index"), "x\n");
    assert.equal(await readContent(api, "other.js", "index"), "o\n");
    // A directory path matched by the pathspec is not a blob.
    assert.equal(await readContent(api, "packages/api", "index"), null);
  });
});

// ---------------------------------------------------------------------------
// toScanRelative
// ---------------------------------------------------------------------------

describe("toScanRelative", () => {
  test("maps into a subdirectory scan, and rejects paths outside it", async () => {
    const dir = await makeRepo({ "packages/api/src/x.js": "x\n" });
    const root = await repoRoot(dir);
    const api = join(dir, "packages", "api");
    assert.equal(toScanRelative(root, api, "packages/api/src/x.js"), "src/x.js");
    assert.equal(toScanRelative(root, api, "packages/web/y.js"), null);
    // A sibling sharing the prefix is not inside: a string startsWith would say yes.
    assert.equal(toScanRelative(root, api, "packages/apiary/z.js"), null);
    assert.equal(toScanRelative(root, api, "root.js"), null);
    assert.equal(toScanRelative(root, api, "packages/api"), null);
    assert.equal(toScanRelative(root, root, "packages/api/src/x.js"), "packages/api/src/x.js");
    // A file whose name merely begins with two dots is inside.
    assert.equal(toScanRelative(root, api, "packages/api/..hidden.js"), "..hidden.js");
  });

  test("is realpath-safe: a scan dir reached through a symlink still matches git's root", async () => {
    const dir = await makeRepo({ "packages/api/src/x.js": "x\n" });
    const root = await repoRoot(dir);
    const link = join(SANDBOX, `scanlink-${Date.now()}`);
    await symlink(dir, link);
    assert.equal(toScanRelative(root, join(link, "packages", "api"), "packages/api/src/x.js"), "src/x.js");
    // And the other way round: a root spelt through the symlink.
    assert.equal(toScanRelative(link, join(dir, "packages", "api"), "packages/api/src/x.js"), "src/x.js");
  });
});

// ---------------------------------------------------------------------------
// Regressions found by adversarial review of this module.
//
// Three reviewers drove it against real repositories looking for wrong answers.
// Six of their reports did not reproduce under default git config — Unicode NFD
// paths, a case-different scan directory, rename pathspecs, and range syntax in
// `against` were all already handled. These four did, and each one is a SILENT
// wrong answer rather than an error.
// ---------------------------------------------------------------------------

describe("hostile environment — a hook's environment must not change the answer", () => {
  test("GIT_LITERAL_PATHSPECS blinds nothing (it made a staged defect invisible)", async () => {
    // `git --literal-pathspecs commit` exports this, and so does Magit, so it is
    // present in exactly the pre-commit hook node.doctor installs. It makes the
    // `:(top,literal)` pathspecs this module builds match nothing: measured
    // before the fix, addedLineRanges returned [] and readContent returned null.
    const repo = await makeRepo({ "packages/api/a.js": "const a = 1;\nconst b = 2;\nconst c = 3;\n" });
    await put(repo, "packages/api/a.js", "const a = 1;\nconst b = 2;\nconst c = CHANGED;\n");
    await git(repo, "add", "-A");

    for (const variable of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
      await withEnv({ [variable]: "1" }, async () => {
        const ranges = await addedLineRanges(repo, {
          against: "HEAD",
          mode: "index",
          path: "packages/api/a.js",
          status: "modified",
        });
        assert.deepEqual(ranges, [{ start: 3, end: 3 }], `${variable} changed the ranges`);
        const staged = await readContent(repo, "packages/api/a.js", "index");
        assert.match(staged ?? "", /CHANGED/, `${variable} hid the staged blob`);
      });
    }
  });

  test("an inherited GIT_DIR does not make repoRoot return the scan directory", async () => {
    // git sets GIT_DIR for a linked worktree's hooks. Measured before the fix:
    // repoRoot(wt/packages/api) returned the PACKAGE directory, which is how the
    // `packages/api/packages/api/...` ENOENT and its false "healthy" came back.
    const main = await makeRepo({ "packages/api/a.js": "const a = 1;\n" });
    const linked = join(SANDBOX, `wt-${Date.now().toString(36)}`);
    await git(main, "worktree", "add", "-q", linked, "-b", "wtb");
    const scanDir = join(linked, "packages", "api");

    await withEnv({ GIT_DIR: join(main, ".git", "worktrees", "wtb") }, async () => {
      assert.equal(await repoRoot(scanDir), realpathSync(linked));
    });
    await withEnv({ GIT_WORK_TREE: main }, async () => {
      assert.equal(await repoRoot(scanDir), realpathSync(linked));
    });
  });
});

describe("readContent must not read outside the repository", () => {
  test("a symlinked PARENT directory returns null, matching git's view", async () => {
    // lstat on the file is not enough. Measured before the fix: with `lib`
    // replaced by a symlink to a directory outside the repo, git reported
    // lib/x.js as DELETED while readContent returned the outside file's bytes.
    const repo = await makeRepo({ "lib/x.js": "const ok = 1;\n" });
    const outside = await mkdtemp(join(SANDBOX, "outside-"));
    await writeFile(join(outside, "x.js"), "OUTSIDE\n");
    await rm(join(repo, "lib"), { recursive: true, force: true });
    await symlink(outside, join(repo, "lib"));

    const changed = await changedFiles(repo, { against: "HEAD", mode: "worktree", includeUntracked: true });
    assert.ok(changed.some((f) => f.status === "deleted" && f.path === "lib/x.js"), summary(changed).join(", "));
    assert.equal(await readContent(repo, "lib/x.js", "worktree"), null);
  });
});

describe("error messages must name something that fixes the error", () => {
  test("a missing local branch names the remote-tracking ref that does resolve", async () => {
    // The old advice was `git fetch origin main`, which was measured NOT to
    // create a local `main` — it did not fix the error it was printed for.
    const origin = await makeRepo({ "a.js": "const a = 1;\n" });
    const clone = join(SANDBOX, `clone-${Date.now().toString(36)}`);
    await git(SANDBOX, "clone", "-q", "--single-branch", "--branch", "main", origin, clone);
    await git(clone, "checkout", "-q", "-b", "feature");
    await git(clone, "branch", "-q", "-D", "main");

    const error = await expectGitError(resolveCommit(clone, "main"), "bad-ref");
    assert.match(error.message, /origin\/main/);
  });

  test("a directory that cannot be entered is not reported as a missing git binary", async () => {
    // Measured before the fix: spawning in an unreadable cwd fails with EACCES,
    // which was reported as kind "git-missing" and told the user to install git
    // — which is installed. The cause is the directory, so say so.
    const locked = await mkdtemp(join(SANDBOX, "locked-"));
    await chmod(locked, 0o000);
    try {
      const error = await expectGitError(repoRoot(locked), "failed", /could not be entered/);
      assert.doesNotMatch(error.message, /Install git/);
    } finally {
      await chmod(locked, 0o755);
    }
  });
});
