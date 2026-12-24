/**
 * The git plumbing layer every review feature is built on: diff-scoped scans,
 * review routing, change shape, the PR command, hooks and MCP.
 *
 * WHY THIS MODULE EXISTS. The ad-hoc git handling it replaces was measured, by
 * running it, to produce seven defects — every one of them a review that looked
 * clean because it read the wrong thing:
 *
 *   1. A git failure became an empty file list, and an empty list means "scan
 *      everything" — an unreachable base ref, a shallow clone with no merge base
 *      and a non-repository all silently became full-project scans. Here, every
 *      failure is a `GitError` with a `kind`; nothing returns `[]` for "could
 *      not tell".
 *   2. `--diff HEAD` ran `git diff HEAD...HEAD`, which is always empty.
 *   3. `--diff <base>` took file names and line ranges from `base...HEAD`
 *      (committed only) but read WORKING-TREE content, so an uncommitted edit
 *      shifted every line and hid the defect it introduced. Here the file list,
 *      the ranges and the content all come from the same side: `mode`.
 *   4. `--name-only` without `-z` C-quotes a non-ASCII name
 *      (`"src/caf\303\251.js"`), which then matched no file and was dropped.
 *      Every listing here is `-z`.
 *   5. Renames depended on the user's `diff.renames`. `-M` is always passed; a
 *      repo with `diff.renames=false` was measured to report `D`+`A` without it
 *      and `R090` with it.
 *   6. Git paths are repo-root-relative but were resolved against the SCAN
 *      directory, so scanning `packages/api` produced
 *      `packages/api/packages/api/…`, ENOENT, and a false "healthy". Paths here
 *      stay repo-root-relative; `toScanRelative` is the one place they meet a
 *      scan directory.
 *   7. `--staged` took ranges from the index but analysed the working-tree
 *      file. `readContent(…, "index")` reads the staged blob.
 *
 * USER CONFIG THAT CHANGES WHAT GIT PRINTS — each measured against git 2.52:
 *
 *   - `diff.interHunkContext=10` FUSES two `-U0` hunks three lines apart into
 *     one `@@ -2,4 +2,4 @@`, counting the unchanged lines between them as added.
 *     Pinned by `--inter-hunk-context=0`.
 *   - The `GIT_DIFF_OPTS=--unified=5` environment variable OVERRIDES an explicit
 *     `-U0` (measured: `@@ -1,10 +1,10 @@`). No flag beats it, so `runGit`
 *     removes it from the child's environment.
 *   - A textconv driver (`.gitattributes` `diff=x` + `diff.x.textconv`) that
 *     adds one header line shifted a hunk from `-5` to `-6`. `--no-textconv`.
 *   - `diff.external` / `GIT_EXTERNAL_DIFF` replace the patch entirely.
 *     `--no-ext-diff`.
 *   - `diff.relative=true` run from a subdirectory lists only that subtree, with
 *     paths relative to it. `--no-relative`.
 *   - `color.diff=always` still emits ANSI under `-c color.ui=false` (the more
 *     specific key wins), so a config pin is not enough. `--no-color`.
 *   - A file named `pages/[id].js` given as a pathspec is a GLOB: with only
 *     `pages/i.js` changed, git attributed `i.js`'s hunk to `[id].js` — a
 *     Next.js dynamic route. Every pathspec here carries `:(top,literal)`.
 *   - `diff.noprefix` / `diff.mnemonicPrefix` rewrite the `a/` `b/` path
 *     prefixes. They cannot corrupt anything here, because the patch parser
 *     reads hunk headers only; paths always come from `-z` listings.
 *
 * WHY `runGit` DOES NOT ISOLATE FROM GLOBAL CONFIG. Setting
 * `GIT_CONFIG_GLOBAL=/dev/null` would neutralise hostile output keys wholesale,
 * but global config also carries keys that are CORRECT to honour. Measured: a
 * global `core.excludesFile` ignoring `*.log` hid `debug.log` from
 * `ls-files --others --exclude-standard`; with the global file isolated,
 * `debug.log` appeared as an untracked file the user never meant to commit.
 * `safe.directory` (which CI checkouts write to global config) lives there too.
 * So output-changing keys are neutralised by explicit flags, one per key.
 *
 * WHAT `runGit` DOES NOT TOUCH. `GIT_DIR` / `GIT_INDEX_FILE` are left alone:
 * measured, git 2.52 sets neither `GIT_DIR` in pre-commit, pre-push or
 * post-checkout hooks, and sets `GIT_INDEX_FILE` to the index the commit will
 * actually record (`.git/index.lock` for `commit -a`, `next-index-*.lock` for
 * `commit -- path`) — which is exactly the staged view a hook must read. A
 * relative `GIT_INDEX_FILE=.git/index` still resolved correctly from a
 * subdirectory.
 *
 * Deterministic: fixed flags, output sorted by path with code-unit comparison,
 * no clock, no locale-dependent parsing (errors are classified by exit code
 * and follow-up probes, never by matching git's translated messages).
 */

import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { GIT_TIMEOUT_MS, gitEnv, gitProgram, safeGitArgs } from "./git-exec.ts";
import { readText } from "./safe-fs.ts";

// ---------------------------------------------------------------------------
// Running git.
// ---------------------------------------------------------------------------

export interface GitResult {
  /** True only for exit code 0. */
  ok: boolean;
  /** The exit code; -1 when git was killed by a signal. */
  code: number;
  stdout: string;
  stderr: string;
}

export type GitErrorKind = "git-missing" | "not-a-repo" | "bad-ref" | "no-merge-base" | "failed";

/**
 * A git operation that could not answer. Every message says what to do next —
 * the reader of a CI log cannot ask a follow-up question.
 */
export class GitError extends Error {
  readonly kind: GitErrorKind;
  constructor(kind: GitErrorKind, message: string) {
    super(message);
    this.name = "GitError";
    this.kind = kind;
  }
}

/**
 * 256 MiB. A whole-repository `-z` listing or a large blob must fit; a buffer
 * overflow is reported as an error, never as a shorter answer (see `runGit`).
 */
const MAX_BUFFER = 256 * 1024 * 1024;

/**
 * Environment variables that override explicit command-line flags, redirect git
 * at a different repository, or replace its output entirely. Every one of these
 * was MEASURED to change an answer this module gives.
 *
 *   - `GIT_DIFF_OPTS=--unified=5` beats an explicit `-U0`.
 *   - `GIT_EXTERNAL_DIFF` replaces the patch with a third-party program's output.
 *   - `GIT_LITERAL_PATHSPECS=1` makes the `:(top,literal)` pathspecs this module
 *     builds match NOTHING. `git --literal-pathspecs commit` exports it, and so
 *     does Magit on every call, so it is present in the environment of exactly
 *     the pre-commit hook node.doctor installs. Measured in that environment:
 *     a staged edit on line 3 of packages/api/a.js gave `addedLineRanges` `[]`
 *     instead of `[{3,3}]` and `readContent(index)` `null` instead of the blob —
 *     a staged defect made invisible, silently. Its three siblings
 *     (`GIT_GLOB_`/`GIT_NOGLOB_`/`GIT_ICASE_PATHSPECS`) reinterpret the same
 *     pathspecs and go for the same reason.
 *   - `GIT_DIR` / `GIT_WORK_TREE` point git at a repository that is not the one
 *     under review. Measured inside a linked worktree's hook environment, where
 *     git sets `GIT_DIR` and not `GIT_WORK_TREE`: `repoRoot(wt/packages/api)`
 *     returned `wt/packages/api` — the SCAN directory — instead of the worktree
 *     root `wt`. Every repo-root-relative path is then resolved against the
 *     package directory, which is the `packages/api/packages/api/...` ENOENT and
 *     the false "healthy" this module exists to end. Discovery must follow the
 *     directory the caller asked about, never the ambient environment.
 *
 * `GIT_INDEX_FILE` is deliberately KEPT. During `git commit --only <paths>` git
 * builds a temporary index and points this at it, so honouring it is what makes
 * `mode: "index"` describe the commit actually being made. Inheriting one that
 * belongs to a different repository is a documented limitation, and a much rarer
 * shape than a partial commit.
 */
const STRIPPED_ENV = [
  "GIT_DIFF_OPTS",
  "GIT_EXTERNAL_DIFF",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_DIR",
  "GIT_WORK_TREE",
] as const;

const childEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const key of STRIPPED_ENV) delete env[key];
  return env;
};

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The line of git's stderr that says what went wrong.
 *
 * NOT simply the first line: git prints advisory warnings before the failure, so
 * a quoted first line was MEASURED to read "warning: in the working copy of
 * 'a.js', LF will be replaced by CRLF…" while the `fatal:` line that actually
 * explained the non-zero exit was dropped. Prefer a `fatal:`/`error:` line, then
 * the last non-empty line, then the first.
 */
const firstLine = (text: string): string => {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[lines.length - 1] ?? "";
};

/**
 * Run git with `args` in `cwd`. Never throws for a non-zero exit — that is an
 * answer (`rev-parse --verify -q` exits 1 for "no such ref"), returned with
 * `ok: false`.
 *
 * It throws in exactly three situations, none of which is an answer from git:
 *
 *   - `git-missing`: the binary could not be spawned.
 *   - `not-a-repo`: `cwd` is not an existing directory. Node reports a missing
 *     cwd as `spawn git ENOENT` — measured identical, code and path, to a
 *     missing binary — so the directory is checked before blaming git, rather
 *     than sending someone to install a git they already have.
 *   - `failed`: the output overflowed the buffer. Node kills the child and hands
 *     back a prefix; a truncated listing parses cleanly and looks exactly like a
 *     shorter, complete one, so it is never returned.
 */
export async function runGit(args: string[], cwd: string): Promise<GitResult> {
  const env = gitEnv(childEnv());
  let program = "git";
  let safeArgs: string[] = [];
  try {
    program = gitProgram();
    safeArgs = await safeGitArgs(args, cwd, env);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && (await isDirectory(cwd))) {
      throw new GitError("git-missing", "git could not be started (ENOENT). Install git and make sure it is on PATH — reviewing a change needs it.");
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new GitError("failed", (error as Error).message);
  }
  return await new Promise<GitResult>((settle, reject) => {
    execFile(
      program,
      // Every command this module runs is a READ, so decline the optional index
      // lock: a review must not make the user's own `git add` fail on
      // index.lock. HONEST LIMIT, measured rather than assumed — this does NOT
      // stop `git diff HEAD` rewriting a stat-dirty `.git/index` (the index
      // mtime changed with and without the flag, identically). It suppresses the
      // lock only for the commands that honour it, so it narrows the window
      // without closing it.
      ["--no-optional-locks", ...safeArgs],
      { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: "utf8", windowsHide: true },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        if (!error) {
          settle({ ok: true, code: 0, stdout, stderr });
          return;
        }
        if (typeof error.code === "number") {
          settle({ ok: false, code: error.code, stdout, stderr });
          return;
        }
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          reject(
            new GitError(
              "failed",
              `git ${args.join(" ")} produced more than ${MAX_BUFFER / (1024 * 1024)} MiB of output in ${cwd}; ` +
                "refusing to read a truncated result. Narrow the change set (a closer base ref) and retry.",
            ),
          );
          return;
        }
        if (typeof error.code === "string") {
          // A spawn failure. Decide whether the binary or the directory is at fault.
          const spawnCode = error.code;
          void isDirectory(cwd).then((exists) => {
            if (!exists) {
              reject(
                new GitError(
                  "not-a-repo",
                  `cannot run git in ${cwd}: it is not an existing directory. Check the path you asked to review.`,
                ),
              );
              return;
            }
            if (spawnCode === "EACCES" || spawnCode === "EPERM") {
              reject(
                new GitError(
                  "failed",
                  `cannot run git in ${cwd}: the directory exists but could not be entered (${spawnCode}). ` +
                    "Check its permissions.",
                ),
              );
              return;
            }
            reject(
              new GitError(
                "git-missing",
                `git could not be started (${spawnCode}). Install git and make sure it is on PATH — ` +
                  "reviewing a change needs it.",
              ),
            );
          });
          return;
        }
        // Killed by a signal: no exit code, and not a spawn failure.
        settle({ ok: false, code: -1, stdout, stderr: `git was killed by ${error.signal ?? "a signal"}\n${stderr}` });
      },
    );
  });
}

const failed = (args: readonly string[], cwd: string, result: GitResult): GitError =>
  new GitError(
    "failed",
    `git ${args.join(" ")} exited ${result.code} in ${cwd}: ${firstLine(result.stderr) || "(no message)"}`,
  );

/**
 * A pathspec that means exactly this repo-root-relative path, from any cwd.
 * `top` anchors it at the repository root; `literal` disables globbing, so a
 * `[id].js` route matches itself and not `i.js`.
 */
const literalPathspec = (repoPath: string): string => `:(top,literal)${repoPath}`;

// ---------------------------------------------------------------------------
// Repository, refs and merge bases.
// ---------------------------------------------------------------------------

/** realpath when the path exists, else a plain resolve. */
const realOrResolved = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};

/**
 * The absolute, realpath-resolved root of the work tree containing `dir`.
 *
 * Realpath'd because callers compare it with other paths: on macOS `/tmp` and
 * `/var` are symlinks into `/private`, and a root that is textually
 * `/private/var/…` against a scan dir of `/var/…` rebases every file to
 * "outside the scan". Git's own `--show-toplevel` was measured to already print
 * the `/private` form; the realpath makes that a guarantee rather than a
 * property of one git version.
 */
export async function repoRoot(dir: string): Promise<string> {
  const args = ["rev-parse", "--show-toplevel"];
  const result = await runGit(args, dir);
  const top = result.stdout.replace(/\r?\n$/, "");
  if (!result.ok || top === "") {
    // Exit 128 for a plain directory ("not a git repository"), for `.git/`
    // itself and a bare repository ("must be run in a work tree"), and for a
    // repository git refuses to trust ("dubious ownership", whose own message
    // names the `safe.directory` fix) — so git's line is quoted verbatim.
    const why = firstLine(result.stderr);
    throw new GitError(
      "not-a-repo",
      `${dir} is not inside a git work tree${why ? ` (git: ${why})` : ""}. ` +
        "Run from inside a checkout of the repository whose changes you want reviewed.",
    );
  }
  return realOrResolved(top);
}

/**
 * Refuse a ref that would be parsed as an option. No branch or tag name can
 * begin with `-`, so this rejects nothing real.
 */
const assertRefShape = (ref: string): void => {
  if (ref === "" || ref.startsWith("-")) {
    throw new GitError("bad-ref", `"${ref}" is not a valid git ref name.`);
  }
};

/**
 * The full sha of the commit `ref` names. `--verify -q` exits 1 (silently) for
 * a missing ref and `^{commit}` also rejects a ref that names a tree or blob.
 */
export async function resolveCommit(dir: string, ref: string): Promise<string> {
  assertRefShape(ref);
  return await commitAt(await repoRoot(dir), ref);
}

/** `resolveCommit` for a caller that already holds the root. */
const commitAt = async (root: string, ref: string): Promise<string> => {
  assertRefShape(ref);
  const result = await runGit(["rev-parse", "--verify", "-q", `${ref}^{commit}`], root);
  const sha = result.stdout.trim();
  if (result.ok && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  if (ref === "HEAD" && (await isUnbornHead(root))) {
    throw new GitError("bad-ref", `HEAD has no commits yet in ${root} — make a first commit, or review the staged files.`);
  }
  // Measured: a `git clone --depth 1` has only the checked-out branch, so the
  // usual CI failure is not a typo but a base branch that was never fetched.
  const shallow = (await isShallow(root))
    ? " This clone is shallow, so other branches and older commits are usually missing: fetch full history " +
      "(git fetch --unshallow, or actions/checkout with fetch-depth: 0)."
    : "";
  // The commonest CI shape is a base branch that exists only as a remote-tracking
  // ref: `actions/checkout` fetches one branch, so `main` is absent while
  // `origin/main` resolves. Naming the ref that DOES work beats generic advice —
  // the old message suggested `git fetch origin main`, which was measured not to
  // create a local `main` and so did not fix the error it was printed for.
  const tracking = await remoteTrackingFor(root, ref);
  const advice = tracking
    ? `A remote-tracking ref "${tracking}" does resolve here — pass that instead.`
    : `Check the spelling; if it is a branch that exists on the remote, it has not been fetched into this ` +
      `checkout (git fetch origin ${ref.replace(/^origin\//, "")}:${ref.replace(/^origin\//, "")} creates it locally).`;
  throw new GitError("bad-ref", `git cannot resolve "${ref}" to a commit in ${root}. ${advice}${shallow}`);
};

/** `origin/<ref>` (or any remote's) when that resolves and the bare `<ref>` does not. */
const remoteTrackingFor = async (root: string, ref: string): Promise<string | null> => {
  if (ref.includes("/") || /^[0-9a-f]{7,64}$/i.test(ref)) return null;
  const listed = await runGit(["for-each-ref", "--format=%(refname:short)", `refs/remotes/*/${ref}`], root);
  if (!listed.ok) return null;
  const names = listed.stdout.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  return names.find((n) => n.startsWith("origin/")) ?? names[0] ?? null;
};

const isShallow = async (root: string): Promise<boolean> => {
  const result = await runGit(["rev-parse", "--is-shallow-repository"], root);
  return result.ok && result.stdout.trim() === "true";
};

/** True when HEAD points at a branch that has no commit yet (a fresh `git init`). */
const isUnbornHead = async (root: string): Promise<boolean> => {
  const symbolic = await runGit(["symbolic-ref", "-q", "HEAD"], root);
  if (!symbolic.ok) return false;
  const verify = await runGit(["rev-parse", "--verify", "-q", "HEAD"], root);
  return !verify.ok;
};

/**
 * The empty tree, which is what "the commit before the first commit" diffs
 * against. Its id depends on the repository's hash function.
 */
const EMPTY_TREE = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
} as const;

/**
 * Resolve `against` to an object a diff can compare with. Identical to
 * `resolveCommit`, except that `HEAD` in a repository with no commits yet
 * resolves to the empty tree — so a pre-commit hook on the very first commit
 * reviews every staged file instead of failing.
 */
const resolveAgainst = async (root: string, against: string): Promise<string> => {
  try {
    return await commitAt(root, against);
  } catch (error) {
    if (!(error instanceof GitError) || error.kind !== "bad-ref" || against !== "HEAD") throw error;
    if (!(await isUnbornHead(root))) throw error;
    const format = await runGit(["rev-parse", "--show-object-format"], root);
    return format.ok && format.stdout.trim() === "sha256" ? EMPTY_TREE.sha256 : EMPTY_TREE.sha1;
  }
};

/**
 * The fork point of `ref` and `head` (default `HEAD`) — what a pull request is
 * diffed against. NOT the tip of `ref`: once the base branch moves on, diffing
 * against its tip attributes every newer commit on it to the pull request.
 *
 * Both refs are resolved first, so a misspelt ref is `bad-ref` and only a real
 * absence of shared history is `no-merge-base`. Measured: `git merge-base`
 * exits 128 for an unknown ref and exits 1, silently, when there is no common
 * ancestor — which is what a `--depth 1` clone produces, because its boundary
 * commits have no parents.
 */
export async function mergeBase(dir: string, ref: string, head = "HEAD"): Promise<string> {
  const root = await repoRoot(dir);
  const base = await commitAt(root, ref);
  const tip = await commitAt(root, head);
  const args = ["merge-base", base, tip];
  const result = await runGit(args, root);
  const sha = result.stdout.trim();
  if (result.ok && sha !== "") return sha;
  if (result.code !== 1) throw failed(args, root, result);

  if (await isShallow(root)) {
    throw new GitError(
      "no-merge-base",
      `"${ref}" and "${head}" share no history in this clone because it is shallow — the fork point was never ` +
        "fetched. Fetch full history (git fetch --unshallow, or actions/checkout with fetch-depth: 0) and retry.",
    );
  }
  throw new GitError(
    "no-merge-base",
    `"${ref}" and "${head}" have no common ancestor — their histories are unrelated, so there is no fork point ` +
      "to diff against. Compare against a ref on the same history, or pass a commit to diff against directly.",
  );
}

// ---------------------------------------------------------------------------
// Changed files.
// ---------------------------------------------------------------------------

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "type-changed" | "untracked";

export interface ChangedFile {
  status: ChangeStatus;
  /** Repo-root-relative, forward slashes, exactly the bytes git stores (never C-quoted). */
  path: string;
  /** The source path, for `renamed` and `copied`. */
  oldPath?: string;
}

export type ReviewMode = "worktree" | "index";

export interface ChangedFilesOptions {
  /** A commit sha, or `HEAD`. */
  against: string;
  /**
   * `worktree`: everything that differs between `against` and the working
   * tree, staged and unstaged. `index`: staged changes only.
   */
  mode: ReviewMode;
  /** Also list files git is not tracking and does not ignore. */
  includeUntracked?: boolean;
}

/**
 * Flags shared by every diff invocation. See the module docblock for each one.
 * `--no-color` is load-bearing, not cosmetic: measured, `color.diff=always`
 * prefixes every hunk header with an ANSI escape, the header no longer starts
 * with `@@`, and the file silently reported NO added lines.
 */
const DIFF_BASE_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "-M"] as const;

const SIMPLE_STATUS: Record<string, ChangeStatus> = {
  A: "added",
  M: "modified",
  D: "deleted",
  T: "type-changed",
};

/**
 * Parse `git diff --name-status -z`. Records are NUL-separated: a status field,
 * then one path — or two (source, destination) for `R<score>` and `C<score>`.
 * With `-z` no path is quoted, so spaces, quotes, newlines and non-ASCII bytes
 * survive exactly.
 */
const parseNameStatus = (stdout: string, args: readonly string[], root: string): ChangedFile[] => {
  const fields = stdout.split("\0");
  if (fields[fields.length - 1] === "") fields.pop();
  const files: ChangedFile[] = [];
  let i = 0;
  const take = (): string => {
    const value = fields[i++];
    if (value === undefined) {
      throw new GitError("failed", `git ${args.join(" ")} in ${root} printed a truncated record; cannot trust the listing.`);
    }
    return value;
  };
  while (i < fields.length) {
    const status = take();
    const letter = status.charAt(0);
    if (letter === "R" || letter === "C") {
      const oldPath = take();
      const path = take();
      files.push({ status: letter === "R" ? "renamed" : "copied", path, oldPath });
      continue;
    }
    const simple = SIMPLE_STATUS[letter];
    if (simple !== undefined) {
      files.push({ status: simple, path: take() });
      continue;
    }
    const path = take();
    if (letter === "U") {
      // Measured: an unresolved merge lists `U` under `--cached` (there is no
      // stage-0 blob to review) while the working-tree diff lists `M`. Dropping
      // the path would review the rest of the index as if it were complete.
      throw new GitError(
        "failed",
        `${path} has an unresolved merge conflict in the index, so there is no staged version to review. ` +
          "Resolve it and git add the result, then retry.",
      );
    }
    throw new GitError("failed", `git ${args.join(" ")} in ${root} reported status "${status}" for ${path}, which this reader does not understand.`);
  }
  return files;
};

const byPath = (a: ChangedFile, b: ChangedFile): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : a.status < b.status ? -1 : a.status > b.status ? 1 : 0;

/**
 * Every file that differs between `against` and the chosen side, with
 * repo-root-relative paths.
 *
 * Throws rather than returning `[]` for anything it could not read: `[]` means
 * "nothing changed", and an unreachable ref must never mean that.
 */
export async function changedFiles(dir: string, opts: ChangedFilesOptions): Promise<ChangedFile[]> {
  const root = await repoRoot(dir);
  const sha = await resolveAgainst(root, opts.against);

  const args = [
    "diff",
    ...(opts.mode === "index" ? ["--cached"] : []),
    ...DIFF_BASE_FLAGS,
    "--name-status",
    "-z",
    sha,
    "--",
  ];
  const result = await runGit(args, root);
  if (!result.ok) throw failed(args, root, result);
  const files = parseNameStatus(result.stdout, args, root);

  if (opts.includeUntracked) {
    const lsArgs = ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", ":(top)"];
    const listed = await runGit(lsArgs, root);
    if (!listed.ok) throw failed(lsArgs, root, listed);
    // A trailing slash is a directory, not a file: measured, an embedded
    // repository (a nested `git init`, a vendored checkout) is listed once as
    // `nested/`. Its files belong to that repository's changes, not this one's.
    const untracked = listed.stdout.split("\0").filter((p) => p !== "" && !p.endsWith("/"));

    // One entry per path. Measured: after `git rm --cached x`, both diffs list
    // `D x` AND `ls-files --others` lists `x`. In the working tree the file is
    // present and untracked, so the untracked entry replaces the deletion there;
    // in the index the file is gone, so the staged deletion stands.
    const indexOf = new Map<string, number>();
    files.forEach((f, idx) => indexOf.set(f.path, idx));
    for (const path of untracked) {
      const existing = indexOf.get(path);
      if (existing === undefined) {
        files.push({ status: "untracked", path });
        continue;
      }
      if (opts.mode === "worktree" && files[existing]!.status === "deleted") {
        files[existing] = { status: "untracked", path };
      }
    }
  }

  return files.sort(byPath);
}

// ---------------------------------------------------------------------------
// Added line ranges.
// ---------------------------------------------------------------------------

/** 1-based, inclusive, NEW-side line numbers. */
export interface LineRange {
  start: number;
  end: number;
}

export interface AddedLineRangesOptions {
  against: string;
  mode: ReviewMode;
  /** Repo-root-relative path, as `changedFiles` returned it. */
  path: string;
  /** The rename/copy source, as `changedFiles` returned it. */
  oldPath?: string;
  status: ChangeStatus;
}

/**
 * `-U0` so every hunk is exactly its changed lines; `--inter-hunk-context=0` so
 * `diff.interHunkContext` cannot fuse neighbours (measured); a pinned algorithm
 * and heuristic so the same change yields the same ranges for every developer
 * and CI runner regardless of `diff.algorithm` / `diff.indentHeuristic`.
 */
const PATCH_FLAGS = [
  ...DIFF_BASE_FLAGS,
  "-U0",
  "--inter-hunk-context=0",
  "--diff-algorithm=myers",
  "--indent-heuristic",
  "--submodule=short",
] as const;

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse only what line ranges need: hunk headers, and whether git declared the
 * file binary. Paths are deliberately NOT read from the patch — `diff.noprefix`
 * and `diff.mnemonicPrefix` rewrite them — and cannot be needed, because the
 * pathspec already restricts the patch to this one file (or rename pair).
 *
 * Unambiguous with `-U0`: every content line starts with `+`, `-` or `\`, and
 * every header line other than a hunk header starts with a word (`diff`,
 * `index`, `---`, `+++`, `rename`, `similarity`, `new`, `deleted`, `old`,
 * `Binary`), so a line that begins `@@ -` is always a header.
 */
const parseAddedRanges = (patch: string, args: readonly string[], cwd: string): LineRange[] | "all" => {
  const ranges: LineRange[] = [];
  const unreadable = (why: string): GitError =>
    new GitError("failed", `git ${args.join(" ")} in ${cwd} printed ${why}; refusing to guess which lines were added.`);
  for (const line of patch.split("\n")) {
    // No hunks exist for a binary change; "no added lines" would hide it.
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) return "all";
    // The failure this parser must never have is a silent `[]`. Every header
    // line either starts with a word, `@@`, or a content marker; an escape
    // byte means some config coloured the output past `--no-color`, and an
    // `@@` line the pattern rejects (a combined `@@@` header) has ranges this
    // parser cannot read. Both would otherwise be skipped as "not a header".
    if (line.startsWith("")) throw unreadable("ANSI-coloured output");
    // Measured: `diff --cached` on a conflicted path prints only this line and
    // exits 0 — there is no staged blob, so there are no ranges to report.
    if (line.startsWith("* Unmerged path ")) {
      throw new GitError(
        "failed",
        `${line.slice("* Unmerged path ".length)} has an unresolved merge conflict in the index, so there is no staged ` +
          "version to review. Resolve it and git add the result, then retry.",
      );
    }
    const header = HUNK_HEADER.exec(line);
    if (!header) {
      if (line.startsWith("@@")) throw unreadable(`a hunk header it cannot parse (${JSON.stringify(line.slice(0, 40))})`);
      continue;
    }
    const start = Number(header[1]);
    // An elided count means one line; a count of 0 is a pure deletion, which
    // adds nothing on the new side.
    const count = header[2] === undefined ? 1 : Number(header[2]);
    if (count > 0) ranges.push({ start, end: start + count - 1 });
  }
  return ranges.sort((a, b) => a.start - b.start);
};

/**
 * The new-side lines a change added or rewrote in one file.
 *
 * `"all"` for a file whose whole content is new to this change: added,
 * untracked, copied, or type-changed (a symlink that became a file). A deleted
 * file has no new side: `[]`. A renamed file is diffed AS A PAIR, so only the
 * lines edited during the move count — diffing the new path alone makes git
 * call the whole file added.
 */
export async function addedLineRanges(dir: string, opts: AddedLineRangesOptions): Promise<LineRange[] | "all"> {
  switch (opts.status) {
    case "added":
    case "untracked":
    case "copied":
    case "type-changed":
      return "all";
    case "deleted":
      return [];
    default:
      break;
  }
  // The happy path below hands `against` to `git diff` unverified; a value
  // beginning with `-` would be an option there (`--output=<file>` writes one).
  assertRefShape(opts.against);

  const pathspecs =
    opts.status === "renamed" && opts.oldPath !== undefined && opts.oldPath !== opts.path
      ? [literalPathspec(opts.oldPath), literalPathspec(opts.path)]
      : [literalPathspec(opts.path)];
  const buildArgs = (against: string): string[] => [
    "diff",
    ...(opts.mode === "index" ? ["--cached"] : []),
    ...PATCH_FLAGS,
    against,
    "--",
    ...pathspecs,
  ];

  // The happy path is one spawn: `:(top,…)` pathspecs work from any cwd, so the
  // root and the ref are only looked up when the diff itself fails — which is
  // then diagnosed into not-a-repo, bad-ref, or the unborn-HEAD retry.
  let args = buildArgs(opts.against);
  let result = await runGit(args, dir);
  if (!result.ok) {
    const root = await repoRoot(dir);
    const sha = await resolveAgainst(root, opts.against);
    args = buildArgs(sha);
    result = await runGit(args, root);
    if (!result.ok) throw failed(args, root, result);
  }
  return parseAddedRanges(result.stdout, args, dir);
}

// ---------------------------------------------------------------------------
// Content.
// ---------------------------------------------------------------------------

const MISSING_FILE_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

/**
 * The content of `path` on the chosen side, decoded as UTF-8 with every byte
 * that decodes kept as-is — CRLF stays CRLF, a BOM stays a BOM — so line numbers
 * agree with the diff that produced the ranges.
 *
 * `worktree`: the file on disk; null when it is missing, or is not a regular
 * file (a directory such as a submodule checkout, or a symlink).
 *
 * `index`: the staged blob; null when the path has no stage-0 entry, or the
 * entry is not a regular file (a symlink's blob is its target path, and a
 * submodule's entry is a commit, neither of which is source). The entry is
 * looked up with `ls-files --stage` and read with `cat-file blob` rather than
 * `git show :<path>`, because measured, `git show :link.js` printed the
 * symlink's target (`pkg/b.js`) as if it were file content, and it cannot tell
 * a conflicted path from a missing one. `cat-file blob` applies no textconv or
 * clean/smudge filter, so these are the bytes the `--no-textconv` diff compared.
 */
export async function readContent(dir: string, path: string, mode: ReviewMode): Promise<string | null> {
  if (mode === "worktree") {
    const root = await repoRoot(dir);
    const full = join(root, ...path.split("/"));
    const rel = relative(root, full);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    try {
      // A symlink is null here for the same reason as in the index: git's view
      // of it is the target path, so its ranges describe that string, and
      // following it could read a file outside the repository entirely.
      if (!(await lstat(full)).isFile()) return null;
      // lstat on the FILE is not enough: a symlinked parent directory escapes
      // the repository while every component below it looks ordinary. MEASURED
      // — with `lib` replaced by a symlink to a directory outside the repo, git
      // reports `lib/x.js` as DELETED while this function happily returned the
      // outside file's contents. Resolve the whole path and require it to stay
      // inside the repository root.
      const resolvedFull = await realpath(full);
      const resolvedRoot = await realpath(root);
      const inside = relative(resolvedRoot, resolvedFull);
      if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
      return await readText(full);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== undefined && MISSING_FILE_CODES.has(code)) return null;
      throw error;
    }
  }

  const lsArgs = ["ls-files", "--stage", "--full-name", "-z", "--", literalPathspec(path)];
  const listed = await runGit(lsArgs, dir);
  if (!listed.ok) {
    await repoRoot(dir); // throws not-a-repo when that is the reason
    throw failed(lsArgs, dir, listed);
  }
  // `<mode> <sha> <stage>\t<path>` per NUL-terminated record. A literal pathspec
  // naming a directory lists everything under it, so match the path exactly.
  let blob: string | null = null;
  for (const record of listed.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1 || record.slice(tab + 1) !== path) continue;
    const [entryMode, sha, stage] = record.slice(0, tab).split(" ");
    if (stage !== "0") continue;
    if (entryMode !== "100644" && entryMode !== "100755") return null;
    blob = sha ?? null;
  }
  if (blob === null) return null;

  const catArgs = ["cat-file", "blob", blob];
  const shown = await runGit(catArgs, dir);
  if (!shown.ok) throw failed(catArgs, dir, shown);
  return shown.stdout;
}

// ---------------------------------------------------------------------------
// Scan-directory paths.
// ---------------------------------------------------------------------------

/**
 * Map a repo-root-relative git path to a path relative to the scan directory
 * (forward slashes), or null when it lies outside the scan directory.
 *
 * Both directories are realpath'd before comparing, so a scan dir given as
 * `/tmp/x/packages/api` still matches a root git reported as `/private/tmp/x`.
 * The git path itself is joined lexically — git never stores a path that
 * traverses a symlink, and the file may have been deleted.
 */
export function toScanRelative(repoRootAbs: string, scanDirAbs: string, repoPath: string): string | null {
  const root = realOrResolved(repoRootAbs);
  const scan = realOrResolved(scanDirAbs);
  const full = resolve(root, ...repoPath.split("/"));
  const rel = relative(scan, full);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return sep === "/" ? rel : rel.split(sep).join("/");
}
