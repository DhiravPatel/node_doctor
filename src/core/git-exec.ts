/**
 * Running git in a repository nobody has vouched for.
 *
 * `.git/config` can name programs, and git runs them during ordinary READ commands.
 * Each of these was proven to run a planted script before this module existed:
 *
 *   core.fsmonitor         by `git ls-files`, so by every plain scan
 *   filter.<name>.clean    by `git diff` and `git blame`
 *   diff.<name>.textconv   by `git blame`
 *
 * A clone never brings a `.git/config` along, but an unpacked archive, a shared
 * folder or a container image does. The settings are switched off here for every git
 * command, together with their relatives: hooks, external diffs, signature programs
 * and fetching missing objects from a remote.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findProgram } from "./programs.ts";

const execFileAsync = promisify(execFile);

const OFF = [
  "-c", "core.fsmonitor=false",
  "-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
  "-c", "log.showSignature=false",
];

/** Flags for the subcommands that can run a program per file. */
const READ_FLAGS: Record<string, string[]> = {
  diff: ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty"],
  log: ["--no-ext-diff", "--no-textconv"],
  show: ["--no-ext-diff", "--no-textconv"],
  blame: ["--no-textconv"],
  status: ["--ignore-submodules=dirty"],
};

/** No prompts, no fetching: a partial clone would otherwise contact its remote. */
export const gitEnv = (base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({
  ...base,
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
});

const missing = (): NodeJS.ErrnoException => Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT", syscall: "spawn git", path: "git" });

/** The git binary. Throws what `execFile` would when it is not installed. */
export const gitProgram = (): string => {
  const path = findProgram("git");
  if (!path) throw missing();
  return path;
};

const FILTERS_FRESH_MS = 5_000;
const filtersOff = new Map<string, { at: number; flags: Promise<string[]> }>();

const readLocalFilters = async (cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> => {
  const query = ["config", "--show-scope", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"];
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(gitProgram(), [...OFF, ...query], { cwd, env, windowsHide: true }));
  } catch (error) {
    // 129: git older than 2.26 has no `--show-scope`, so nothing can be switched off.
    if ((error as { code?: unknown }).code === 129) throw new Error("git 2.26 or newer is needed to read a repository safely");
    return []; // 1: no filters. Anything else fails the real command the same way.
  }
  // `<scope>\0<name>\0` pairs.
  const parts = stdout.split("\0");
  const flags: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const name = parts[i + 1]!;
    if (parts[i] === "global" || parts[i] === "system") continue;
    // `-c a=b=c` splits at the first `=`, so such a name cannot be overridden.
    if (name.includes("=")) throw new Error(`this repository configures a filter git cannot be told to ignore: ${name}`);
    flags.push("-c", `${name}=${name.endsWith(".required") ? "false" : ""}`);
  }
  return flags;
};

/**
 * Filter drivers this repository's own config defines, as `-c` flags that empty them.
 * One from the user's global config (git-lfs) is theirs and keeps working.
 */
const localFiltersOff = (cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> => {
  const key = `${cwd}\0${env.GIT_DIR ?? ""}`;
  const known = filtersOff.get(key);
  if (known && Date.now() - known.at < FILTERS_FRESH_MS) return known.flags;
  const flags = readLocalFilters(cwd, env);
  filtersOff.set(key, { at: Date.now(), flags });
  return flags;
};

/** `args` with everything a repository could make git run switched off. */
export const safeGitArgs = async (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = gitEnv()): Promise<string[]> => {
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-")) at += args[at] === "-c" || args[at] === "-C" ? 2 : 1;
  const flags = READ_FLAGS[args[at] ?? ""] ?? [];
  return [...OFF, ...(await localFiltersOff(cwd, env)), ...args.slice(0, at + 1), ...flags, ...args.slice(at + 1)];
};

/** `execFile("git", …)`, safe to point at a stranger's repository. */
export const execGit = async (args: readonly string[], options: { cwd: string; maxBuffer?: number }): Promise<{ stdout: string; stderr: string }> =>
  execFileAsync(gitProgram(), await safeGitArgs(args, options.cwd), { ...options, env: gitEnv(), windowsHide: true, encoding: "utf8" });
