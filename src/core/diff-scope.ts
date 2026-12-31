/**
 * What a scoped run is allowed to look at, and which lines of it are new.
 *
 * This is the layer behind `--diff`, `--staged`, `--changed-files-from` and
 * `--scope lines` — the code-review path. Every defect it exists to fix was
 * MEASURED by building real repositories and running the old implementation
 * against them, and every one of them failed in the same direction: silently,
 * and toward a WRONG PASS or a wrong gate.
 *
 *   1. FAIL-OPEN ON AN EMPTY SCOPE. A docs-only branch, nothing staged, an empty
 *      changed-file list, or a list naming no source file all produced an empty
 *      set, and an empty set was read by the scanner as "no filter" — so the run
 *      scanned the WHOLE project and failed on pre-existing findings the change
 *      never touched. Measured: a branch whose only change was README.md
 *      reported 5 errors and exited 1.
 *   2. FAIL-OPEN ON A BROKEN BASE. `git` errors were swallowed into an empty
 *      list, so a missing ref, a shallow clone with no merge base, and a
 *      directory that is not a repository all became full-project scans with
 *      nothing on stderr. Measured: `--diff origin/main` with no such ref
 *      printed nothing and scanned everything.
 *   3. `--diff HEAD` SAW NOTHING. The documented default, written out, expanded
 *      to `HEAD...HEAD`. Measured: an uncommitted defect on a changed line, with
 *      `--diff HEAD --scope lines`, reported "✓ No findings" and exited 0.
 *   4. COMMITTED RANGES, WORKING-TREE CONTENT. `--diff <base>` took its file list
 *      and line numbers from `base...HEAD` but analysed the working tree, so any
 *      uncommitted edit shifted the code out from under the ranges. Measured:
 *      three uncommitted comment lines at the top of a file hid a real defect.
 *   5. REPO-ROOT PATHS RESOLVED AGAINST THE SCAN DIRECTORY. Scanning
 *      `packages/api` inside a repository produced
 *      `packages/api/packages/api/src/server.js`, an ENOENT, 0 findings, and a
 *      "100/100 healthy" that was purely an artefact of looking in the wrong
 *      place.
 *   6. `--scope lines` WITHOUT A DIFF. Combined with `--changed-files-from` — the
 *      exact shape CI uses — the line ranges came from `git diff HEAD`, which on
 *      a clean CI checkout is empty, so every finding in the listed files was
 *      hidden and the run exited 0.
 *   7. UNTRACKED FILES COULD NOT BE GATED. `--include-untracked --scope lines`
 *      found no hunks for a file git has never seen, so a brand-new file full of
 *      defects was never gated.
 *   8. NON-ASCII PATHS DROPPED. `--name-only` without `-z` returns
 *      `"src/caf\\303\\251.js"`, quoted, which failed the source-extension test.
 *   9. RENAME DETECTION DEPENDED ON THE USER'S CONFIG, because `-M` was never
 *      passed: with `diff.renames=false` a rename became delete+add and the whole
 *      file's pre-existing findings were gated as new.
 *
 * The rules this module holds to, in one line each:
 *
 *   - A selector that matches nothing yields an EMPTY scope, never a full scan.
 *   - A git failure is an error the caller must surface, never an empty answer.
 *   - The file list, the line ranges, and the bytes analysed all come from the
 *     SAME comparison, so they cannot disagree.
 *   - `--diff <base>` compares the working tree against the MERGE BASE, so
 *     commits made on the base branch after the fork are not attributed to this
 *     change.
 */

import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readFile, realpath } from "node:fs/promises";
import {
  GitError,
  addedLineRanges,
  changedFiles,
  mergeBase,
  repoRoot,
  resolveCommit,
  toScanRelative,
} from "./git.ts";
import type { ChangeStatus, LineRange, ReviewMode } from "./git.ts";
import { globToRegExp } from "./config.ts";
import { mapPool } from "./pool.ts";
import { readText } from "./safe-fs.ts";
import { ALL_TEXT_DIAGNOSTICS } from "../diagnostics/text-diagnostics.ts";

/** Extensions the analyzer can parse. Mirrors the CLI's own source filter. */
const SOURCE_EXT = /\.(m?[jt]sx?|cjs|cts|mjs|mts)$/i;

/** Dockerfiles, workflows, migrations, `.env`, YAML: what the text rules open. */
const TEXT_RULE_FILES = [...new Set(ALL_TEXT_DIAGNOSTICS.flatMap((d) => d.files))].map(globToRegExp);

/** Can any rule say something about this file? README.md is changed often and never can. */
const isReviewable = (scanPath: string): boolean =>
  SOURCE_EXT.test(scanPath) || TEXT_RULE_FILES.some((pattern) => pattern.test(scanPath));

/** Git processes at a time. Each changed file needs one for its lines. */
const GIT_AT_ONCE = 8;

/** A file inside the scope, with the lines this change added to it. */
export interface ScopedFile {
  /** Absolute path on disk. */
  absPath: string;
  /** Repo-root-relative, forward slashes. */
  repoPath: string;
  /** Relative to the scanned directory, forward slashes. */
  scanPath: string;
  status: ChangeStatus;
  /** Added lines on the new side, or "all" for a file that is entirely new. */
  ranges: LineRange[] | "all";
}

export interface DiffScope {
  /** Which selector produced this scope. */
  kind: "staged" | "diff" | "list";
  /** The commit everything was compared against (a sha), when there is one. */
  against?: string;
  /** What the base was asked for, as the user wrote it. */
  baseRef?: string;
  mode: ReviewMode;
  files: ScopedFile[];
  /** True when a selector WAS given and nothing matched. Never means "scan everything". */
  empty: boolean;
  /** One line for the report header, naming what was compared. */
  describe: string;
  /** Files whose working tree differs from what was compared — see `--staged`. */
  driftWarnings: string[];
}

/** A scope could not be built. `usage` is the caller's mistake; `git` is the repository's state. */
export class ScopeError extends Error {
  readonly kind: "usage" | "git";
  constructor(kind: "usage" | "git", message: string) {
    super(message);
    this.name = "ScopeError";
    this.kind = kind;
  }
}

export interface ScopeRequest {
  /** `--diff` with no value, or `--diff <base>`. */
  diff?: string | true;
  /** `--staged`. */
  staged?: boolean;
  /** `--changed-files-from <path>`. */
  changedFilesFrom?: string;
  /** `--include-untracked`. */
  includeUntracked?: boolean;
  /** True when the caller intends to gate on changed LINES rather than files. */
  lineScope?: boolean;
}

/** Is any git-backed selector present? `--only` globs are handled by the caller. */
export const hasGitScopeSelector = (request: ScopeRequest): boolean =>
  request.staged === true || request.diff !== undefined || request.changedFilesFrom !== undefined;

/**
 * Build the scope for a run, or return null when no git-backed selector was
 * given (the caller then scans everything, which is the only case where a full
 * scan is correct).
 *
 * Throws `ScopeError` rather than degrading: an unreachable base ref or a
 * shallow clone must stop the run, because the alternative — silently reviewing
 * the whole project, or silently reviewing nothing — is how a gate lets a defect
 * through while reporting success.
 */
export const resolveDiffScope = async (request: ScopeRequest, scanDir: string): Promise<DiffScope | null> => {
  if (!hasGitScopeSelector(request)) return null;

  if (request.staged === true && request.diff !== undefined) {
    throw new ScopeError(
      "usage",
      "--staged and --diff compare different things (the index, and the working tree against a base). " +
        "Pass one of them.",
    );
  }

  if (request.changedFilesFrom !== undefined && request.diff === undefined && request.staged !== true) {
    return await scopeFromList(request, scanDir);
  }

  return await scopeFromGit(request, scanDir);
};

/** The `--diff` / `--staged` path: git decides both the files and the lines. */
const scopeFromGit = async (request: ScopeRequest, scanDir: string): Promise<DiffScope> => {
  const root = await withScopeErrors(() => repoRoot(scanDir));
  const staged = request.staged === true;
  const mode: ReviewMode = staged ? "index" : "worktree";

  // `--diff` bare and `--diff HEAD` both mean "everything not yet in HEAD".
  // Spelling the default out loud must not change the answer — that it did was
  // defect 3 above.
  const baseRef = staged ? "HEAD" : request.diff === true ? "HEAD" : String(request.diff);
  const isHead = baseRef === "HEAD";

  // A named base is compared at the MERGE BASE. Diffing the base branch's TIP
  // attributes every commit made on it after the fork to this change.
  const against = await withScopeErrors(async () =>
    isHead ? await resolveCommit(root, "HEAD") : await mergeBase(root, baseRef, "HEAD"),
  );

  const changed = await withScopeErrors(() =>
    changedFiles(root, { against, mode, includeUntracked: request.includeUntracked === true }),
  );

  const reviewable = changed.flatMap((entry) => {
    // A deleted file has nothing to analyse.
    if (entry.status === "deleted") return [];
    const scanPath = toScanRelative(root, scanDir, entry.path);
    return scanPath !== null && isReviewable(scanPath) ? [{ entry, scanPath }] : []; // null: outside the directory under review
  });
  const files = await mapPool(reviewable, GIT_AT_ONCE, async ({ entry, scanPath }): Promise<ScopedFile> => {
    const ranges = await withScopeErrors(() =>
      addedLineRanges(root, {
        against,
        mode,
        path: entry.path,
        oldPath: entry.oldPath,
        status: entry.status,
      }),
    );
    return {
      // Below `scanDir` as it was given, not below git's root: when a link leads to the
      // project, the two are spelled differently, the report named files `../../private/…`,
      // and `--scope lines` found none of them in the diff and hid every finding.
      absPath: resolve(scanDir, ...scanPath.split("/")),
      repoPath: entry.path,
      scanPath,
      status: entry.status,
      ranges,
    };
  });
  const driftWarnings: string[] = [];

  // `--staged` numbers lines from the index but the analyzer reads the working
  // tree, so a file with further unstaged edits can be mis-attributed. Say so
  // rather than quietly gating on the wrong lines.
  if (staged) {
    const inWorktree = await mapPool(files, GIT_AT_ONCE, (file) =>
      withScopeErrors(() => addedLineRanges(root, { against, mode: "worktree", path: file.repoPath, status: file.status })),
    );
    files.forEach((file, i) => {
      if (JSON.stringify(inWorktree[i]) !== JSON.stringify(file.ranges)) driftWarnings.push(file.repoPath);
    });
  }

  const describe = staged
    ? `staged changes vs HEAD`
    : isHead
      ? `working tree vs HEAD`
      : `working tree vs ${baseRef} (merge base ${against.slice(0, 8)})`;

  return {
    kind: staged ? "staged" : "diff",
    against,
    baseRef,
    mode,
    files,
    empty: files.length === 0,
    describe,
    driftWarnings,
  };
};

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/**
 * A line of `git diff --name-only`. Git quotes a name with a letter outside ASCII
 * (`"src/caf\\303\\251.js"`), and read as it stands such a file was never reviewed.
 */
const unquoteGitPath = (line: string): string => {
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(line)?.[1];
  if (quoted === undefined) return line;
  const parts = quoted.match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? [];
  return Buffer.concat(
    parts.map((part) => {
      if (!part.startsWith("\\")) return Buffer.from(part);
      const code = part.slice(1);
      return code.length === 3 ? Buffer.from([parseInt(code, 8)]) : Buffer.from(ESCAPES[code] ?? code);
    }),
  ).toString("utf8");
};

/** `path` below `scanDir` with forward slashes, or null. The last part may itself be a link and is not followed. */
const belowScanDir = async (scanDir: string, path: string): Promise<string | null> => {
  const [root, folder] = await Promise.all([realpath(scanDir), realpath(dirname(path)).catch(() => dirname(path))]);
  const rel = relative(root, join(folder, basename(path)));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
};

/**
 * The `--changed-files-from` path: CI hands over a list, and the file system is
 * the only other source of truth. There is no diff here, so line ranges are not
 * knowable — asking to gate on lines is a usage error rather than a silent
 * gate on the wrong lines, which was defect 6.
 */
const scopeFromList = async (request: ScopeRequest, scanDir: string): Promise<DiffScope> => {
  if (request.lineScope === true) {
    throw new ScopeError(
      "usage",
      "--scope lines needs a diff to know which lines changed. --changed-files-from names files, not lines: " +
        "pass --diff <base> (optionally with the same list) or use --scope files.",
    );
  }

  const listPath = resolve(String(request.changedFilesFrom));
  let raw: string;
  try {
    raw = await readFile(listPath, "utf8");
  } catch (error) {
    throw new ScopeError(
      "usage",
      `--changed-files-from ${listPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Paths may be repo-root-relative (what CI produces) or relative to the
  // scanned directory. Resolve against the repository root when there is one,
  // and fall back to the scan directory outside a repository.
  let root: string | null = null;
  try {
    root = await repoRoot(scanDir);
  } catch {
    root = null;
  }

  const files: ScopedFile[] = [];
  const seen = new Set<string>();
  for (const line of raw.split("\n")) {
    const entry = unquoteGitPath(line.trim());
    if (entry === "") continue;
    const scanPath = await belowScanDir(scanDir, resolve(root ?? scanDir, entry));
    if (scanPath === null || !isReviewable(scanPath)) continue;
    const absPath = resolve(scanDir, ...scanPath.split("/"));
    if (seen.has(absPath)) continue;
    seen.add(absPath);
    // A deleted path in the list is not something to analyse. Reading it would
    // mark the report incomplete, which was measured to turn a gate into a pass.
    try {
      await readText(absPath);
    } catch {
      continue;
    }
    files.push({
      absPath,
      repoPath: root !== null ? (toScanRelative(root, root, entry) ?? entry) : entry,
      scanPath,
      status: "modified",
      ranges: "all",
    });
  }

  return {
    kind: "list",
    mode: "worktree",
    files,
    empty: files.length === 0,
    describe: `${files.length} file(s) from ${listPath}`,
    driftWarnings: [],
  };
};

/** Turn a `GitError` into a `ScopeError` so callers have one thing to catch. */
const withScopeErrors = async <T>(body: () => Promise<T>): Promise<T> => {
  try {
    return await body();
  } catch (error) {
    if (error instanceof GitError) throw new ScopeError("git", error.message);
    throw error;
  }
};

/** Changed-line lookup keyed by the path the report uses, for `--scope lines`. */
export const changedLineIndex = (scope: DiffScope): Map<string, LineRange[] | "all"> => {
  const index = new Map<string, LineRange[] | "all">();
  for (const file of scope.files) index.set(file.scanPath, file.ranges);
  return index;
};

/** Is this finding on a line the change added? */
export const isOnChangedLine = (
  index: Map<string, LineRange[] | "all">,
  normalizedFilePath: string,
  line: number,
): boolean => {
  const ranges = index.get(normalizedFilePath);
  if (ranges === undefined) return false;
  if (ranges === "all") return true;
  return ranges.some((r) => line >= r.start && line <= r.end);
};
