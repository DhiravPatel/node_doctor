/**
 * Configuration resolution. A project may configure node.doctor via, in order of
 * precedence at each directory level:
 *   1. node-doctor.config.{js,mjs,cjs}   (read as data, never run; see static-config.ts)
 *   2. node-doctor.config.{json,jsonc}   (data — safely machine-editable)
 *   3. the `nodeDoctor` key in package.json
 *
 * Resolution walks up from the scan root to the project boundary (a directory
 * containing `.git`) so a nested package inherits the repo-root config. Missing
 * config is never an error — the tool is zero-config by default.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, join, dirname, parse as parsePath, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Severity } from "./types.ts";
import { noticeOnce } from "./notice.ts";
import { isInside, readSettingsFile, readText } from "./safe-fs.ts";
import { readStaticConfig } from "./static-config.ts";
import { repositoryGlobs } from "./repo-globs.ts";

export type DiagnosticSetting = "off" | "warn" | "error";
export type BlockingLevel = "error" | "warning" | "none";

/** A per-path override: re-severity or disable diagnostics for matching files. */
export interface ConfigOverride {
  files: string[];
  diagnostics: Record<string, DiagnosticSetting>;
}

export interface NodeDoctorConfig {
  /** Per-diagnostic override: disable or change severity. */
  diagnostics?: Record<string, DiagnosticSetting>;
  /** Diagnostic families to disable. */
  ignoreTags?: string[];
  /** Extra path globs to ignore (in addition to the built-ins). */
  ignore?: string[];
  /** Default exit policy. */
  blocking?: BlockingLevel;
  /** Redirect the scan to another directory (resolved against the config file). */
  rootDir?: string;
  /** Per-path severity overrides. */
  overrides?: ConfigOverride[];
}

export type ConfigFormat = "js" | "json" | "package" | "none";

export interface LoadedConfig {
  config: NodeDoctorConfig;
  /** Absolute path of the file the config came from (undefined for defaults). */
  sourcePath?: string;
  format: ConfigFormat;
}

/**
 * Always-applied ignore globs.
 *
 * Every entry is machine-generated output. Analysing it is worse than useless:
 * nobody can act on a finding in a file they do not write, and minified bundles
 * actively manufacture false positives, because any analysis that tracks
 * identifiers by name collides constantly with single-letter names rebound
 * hundreds of times in one file.
 *
 * Measured: a Next.js static export (`out/_next/**`) produced **183 of one
 * project's 184 findings**, 167 of them a single rule firing on mangled bundle
 * code. `.next/**` was already covered but `out/_next/**` — the `next export`
 * destination — was not, so the same artifact was ignored under one name and
 * scanned under another.
 */
export const BUILTIN_IGNORES: readonly string[] = [
  "**/node_modules/**",
  // Git's own files: thousands of them, and none is a file of the project.
  "**/.git/**",
  // Copies of the repository that Claude Code makes, one per running agent. Measured: one
  // copy gave 35 findings, each of them a repeat.
  "**/.claude/worktrees/**",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  // `next export` writes the same bundles here, and this was the gap.
  "**/out/_next/**",
  "**/.nuxt/**",
  "**/coverage/**",
  "**/.node-doctor-cache/**",
  // Vite's pre-bundled dependency cache — copies of node_modules, by definition.
  "**/.vite/**",
  // `prisma generate` output: a client rewritten on every schema change.
  "**/prisma/generated/**",
  "**/*.d.ts",
  "**/*.min.js",
  "**/*.bundle.js",
  "**/*.vendor.js",
  // Playwright's HTML report carries its own minified trace viewer.
  "**/playwright-report/**",
];

interface GitLink {
  /** The git directory every worktree of one repository shares. */
  common: string;
  /** Made by `git worktree add`. */
  linked: boolean;
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** What the `.git` in `folder` says: a folder in a normal checkout, a file in a worktree or a submodule. */
const readGitLink = (folder: string): GitLink | null => {
  const path = join(folder, ".git");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (info.isDirectory()) return { common: real(path), linked: false };
  const target = /^gitdir:[ \t]*(\S.*?)\s*$/m.exec(readSettingsFile(path) ?? "")?.[1];
  if (target === undefined) return null;
  const admin = resolve(folder, target);
  // A submodule can be called `worktrees/x`; only a worktree's folder has a `commondir`.
  const linked = basename(dirname(admin)) === "worktrees" && existsSync(join(admin, "commondir"));
  return { common: real(linked ? dirname(dirname(admin)) : admin), linked };
};

export interface CheckoutFilter {
  /** False for a file that belongs to a checkout this scan leaves out. */
  keep(filePath: string): boolean;
  /** The checkouts left out so far, relative to the scan root. */
  left: Set<string>;
}

/**
 * Leaves out worktrees of the scanned repository that lie inside the scanned folder.
 * `git worktree add` puts a full copy of the code wherever it is told, and each finding
 * in the copy repeats one the scan has. The scan root itself is never asked, so a scan
 * that starts inside a worktree reads it. Read as before:
 *  - a submodule, which is code the project ships and not a copy;
 *  - a worktree of a repository whose own files are not in this scan. Some people keep a
 *    bare repository with every branch in a worktree beside it, and there is no other copy.
 *
 * With `every`, any folder that has a `.git` of its own is left out.
 */
export const createCheckoutFilter = (rootDirectory: string, every = false): CheckoutFilter => {
  const root = resolve(rootDirectory);
  const left = new Set<string>();
  const known = new Map<string, boolean>();

  let home: { link: GitLink; below: string } | null | undefined;
  /** The repository the scan root is in, and where in it. */
  const homeRepository = (): { link: GitLink; below: string } | null => {
    if (home !== undefined) return home;
    for (let dir = root; ; dir = dirname(dir)) {
      const link = readGitLink(dir);
      if (link) return (home = { link, below: relative(dir, root) });
      if (dirname(dir) === dir) return (home = null);
    }
  };

  const isCopy = (folder: string): boolean => {
    const link = readGitLink(folder);
    if (every) return link !== null;
    if (!link?.linked) return false;
    const here = homeRepository();
    // A bare repository has no index, because it has no files of its own.
    const hasMainCheckout = existsSync(join(link.common, "index"));
    if (here?.link.common === link.common) return (here.link.linked || hasMainCheckout) && existsSync(join(folder, here.below));
    // The scan root holds several repositories, and this one's main checkout is among them.
    return hasMainCheckout && basename(link.common) === ".git" && isInside(root, dirname(link.common));
  };

  const isLeftOut = (folder: string): boolean => {
    if (folder.length <= root.length) return false;
    let answer = known.get(folder);
    if (answer === undefined) {
      answer = isLeftOut(dirname(folder));
      if (!answer && isCopy(folder)) {
        answer = true;
        left.add(relative(root, folder).split(sep).join("/"));
      }
      known.set(folder, answer);
    }
    return answer;
  };

  return { keep: (filePath) => !isLeftOut(resolve(dirname(filePath))), left };
};

const JS_CONFIG_FILES = ["node-doctor.config.js", "node-doctor.config.mjs", "node-doctor.config.cjs"];
const JSON_CONFIG_FILES = ["node-doctor.config.json", "node-doctor.config.jsonc"];

const isRuleSetting = (v: unknown): v is DiagnosticSetting =>
  v === "off" || v === "warn" || v === "error";

const asSettingsMap = (source: unknown): Record<string, DiagnosticSetting> | undefined => {
  if (!source || typeof source !== "object") return undefined;
  const out: Record<string, DiagnosticSetting> = {};
  for (const [id, setting] of Object.entries(source as Record<string, unknown>)) {
    if (isRuleSetting(setting)) out[id] = setting;
  }
  return out;
};

const normalize = (raw: unknown): NodeDoctorConfig => {
  const config: NodeDoctorConfig = {};
  if (!raw || typeof raw !== "object") return config;
  const obj = raw as Record<string, unknown>;

  // `rules` is accepted as a legacy alias for `diagnostics`.
  const settings = asSettingsMap(obj.diagnostics ?? obj.rules);
  if (settings) config.diagnostics = settings;

  if (Array.isArray(obj.ignoreTags)) {
    config.ignoreTags = obj.ignoreTags.filter((t): t is string => typeof t === "string");
  }
  if (Array.isArray(obj.ignore)) {
    config.ignore = repositoryGlobs(obj.ignore.filter((g): g is string => typeof g === "string"), "the config's `ignore`");
  }
  if (obj.blocking === "error" || obj.blocking === "warning" || obj.blocking === "none") {
    config.blocking = obj.blocking;
  }
  if (typeof obj.rootDir === "string") config.rootDir = obj.rootDir;

  if (Array.isArray(obj.overrides)) {
    const overrides: ConfigOverride[] = [];
    for (const entry of obj.overrides) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const files = Array.isArray(e.files)
        ? e.files.filter((f): f is string => typeof f === "string")
        : typeof e.files === "string"
          ? [e.files]
          : [];
      const diagnostics = asSettingsMap(e.diagnostics ?? e.rules);
      if (files.length > 0 && diagnostics && Object.keys(diagnostics).length > 0) {
        overrides.push({ files, diagnostics });
      }
    }
    if (overrides.length > 0) config.overrides = overrides;
  }
  return config;
};

/**
 * Parse JSON with tolerance for `//` and block comments and trailing commas
 * (JSONC). Deliberately small — enough for a human-maintained config file.
 */
export const parseJsonc = (text: string): unknown => {
  let out = "";
  let inString = false;
  let quote = "";
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (inLine) {
      if (c === "\n") {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === "*" && next === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        out += next ?? "";
        i++;
      } else if (c === quote) {
        inString = false;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      quote = c;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLine = true;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlock = true;
      i++;
      continue;
    }
    out += c;
  }
  // Strip trailing commas before } or ].
  out = out.replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(out);
};

/** Runs a JavaScript file, so only for one the user named with `--config`. */
const readConfigFile = async (fullPath: string): Promise<unknown> => {
  if (/\.jsonc?$/.test(fullPath)) {
    return parseJsonc(await readText(fullPath));
  }
  const mod = (await import(pathToFileURL(fullPath).href)) as { default?: unknown };
  return mod.default ?? mod;
};

/** True at a project/repo boundary (or the filesystem root). */
const isBoundary = (dir: string): boolean => existsSync(join(dir, ".git"));

/**
 * Resolve config, walking up from `rootDirectory` to the project boundary.
 * Explicit `configPath` short-circuits the walk.
 */
export const loadConfigWithSource = async (
  rootDirectory: string,
  configPath?: string,
): Promise<LoadedConfig> => {
  if (configPath) {
    try {
      return { config: normalize(await readConfigFile(configPath)), sourcePath: configPath, format: /\.jsonc?$/.test(configPath) ? "json" : "js" };
    } catch (error) {
      noticeOnce(`could not read the config ${configPath}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}. Using the defaults.`);
      return { config: {}, format: "none" };
    }
  }

  let dir = rootDirectory;
  for (;;) {
    for (const file of JS_CONFIG_FILES) {
      const full = join(dir, file);
      if (existsSync(full)) {
        const read = readStaticConfig(full, await readText(full).catch(() => ""));
        if ("config" in read) return { config: normalize(read.config), sourcePath: full, format: "js" };
        noticeOnce(
          `ignoring ${full}: ${read.computed}. A config found in a repository is read, not run. ` +
            "Write plain values, use node-doctor.config.json, or pass --config <file> to run it.",
        );
      }
    }
    for (const file of JSON_CONFIG_FILES) {
      const full = join(dir, file);
      if (existsSync(full)) {
        try {
          return { config: normalize(await readConfigFile(full)), sourcePath: full, format: "json" };
        } catch {
          /* malformed — keep looking */
        }
      }
    }
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(await readText(pkgPath)) as { nodeDoctor?: unknown };
        if (pkg.nodeDoctor) return { config: normalize(pkg.nodeDoctor), sourcePath: pkgPath, format: "package" };
      } catch {
        /* ignore */
      }
    }

    if (isBoundary(dir)) break;
    const parent = dirname(dir);
    if (parent === dir || parsePath(dir).root === dir) break;
    dir = parent;
  }

  return { config: {}, format: "none" };
};

/**
 * Load configuration from disk (config only). Backwards-compatible entry point.
 */
export const loadConfig = async (
  rootDirectory: string,
  configPath?: string,
): Promise<NodeDoctorConfig> => (await loadConfigWithSource(rootDirectory, configPath)).config;

/**
 * Merge a project config over a base (workspace-root) config, additively:
 * per-diagnostic settings and overrides layer (project wins on conflict), tag
 * and path ignores union, and scalar fields prefer the project's value.
 */
export const mergeConfig = (base: NodeDoctorConfig, over: NodeDoctorConfig): NodeDoctorConfig => {
  const merged: NodeDoctorConfig = {};
  const diagnostics = { ...(base.diagnostics ?? {}), ...(over.diagnostics ?? {}) };
  if (Object.keys(diagnostics).length > 0) merged.diagnostics = diagnostics;
  const ignoreTags = [...new Set([...(base.ignoreTags ?? []), ...(over.ignoreTags ?? [])])];
  if (ignoreTags.length > 0) merged.ignoreTags = ignoreTags;
  const ignore = [...new Set([...(base.ignore ?? []), ...(over.ignore ?? [])])];
  if (ignore.length > 0) merged.ignore = ignore;
  const overrides = [...(base.overrides ?? []), ...(over.overrides ?? [])];
  if (overrides.length > 0) merged.overrides = overrides;
  const blocking = over.blocking ?? base.blocking;
  if (blocking) merged.blocking = blocking;
  const rootDir = over.rootDir ?? base.rootDir;
  if (rootDir) merged.rootDir = rootDir;
  return merged;
};

/** The effective severity for a diagnostic after config, or "off". */
export const effectiveSetting = (
  ruleId: string,
  ruleSeverity: Severity,
  config: NodeDoctorConfig,
): DiagnosticSetting => {
  const override = config.diagnostics?.[ruleId];
  if (override) return override;
  return ruleSeverity;
};

// ---------------------------------------------------------------------------
// Per-path overrides
// ---------------------------------------------------------------------------

/** Compile a glob (supporting **, *, ?) into a RegExp anchored to a full path. */
export const globToRegExp = (glob: string): RegExp => {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // ** matches across path separators; `**/` is any number of whole folders, so
        // that an override for `**/test/**` leaves `src/latest/` alone.
        i++;
        if (glob[i + 1] === "/") {
          re += "(?:[^\\0]*/)?";
          i++;
        } else {
          re += "[^\\0]*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (".+^${}()|[]\\".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
};

/**
 * `globToRegExp(glob).test(path)` for a glob the repository wrote. A dozen `**` in one
 * pattern make a backtracking regex run for hours; this visits each pair once.
 */
export const matchesGlob = (glob: string, path: string): boolean => {
  // reached[i]: the part of the glob read so far can match path.slice(0, i).
  let reached = new Array<boolean>(path.length + 1).fill(false);
  reached[0] = true;
  for (let g = 0; g < glob.length; g++) {
    const next = new Array<boolean>(path.length + 1).fill(false);
    const star = glob[g] === "*";
    const deep = star && glob[g + 1] === "*";
    const folders = deep && glob[g + 2] === "/";
    if (deep) g += folders ? 2 : 1;
    let started = false; // some shorter part of the path was reached
    for (let i = 0; i <= path.length; i++) {
      if (folders) {
        next[i] = reached[i]! || (started && path[i - 1] === "/");
        started ||= reached[i]!;
      } else if (star) next[i] = reached[i]! || (i > 0 && next[i - 1]! && (deep || path[i - 1] !== "/"));
      else if (i > 0 && reached[i - 1]) next[i] = glob[g] === "?" ? path[i - 1] !== "/" : path[i - 1] === glob[g];
    }
    reached = next;
  }
  return reached[path.length]!;
};

/**
 * The effective per-diagnostic settings for one file, layering matching
 * `overrides` on top of the base config. Returns undefined settings unchanged.
 */
export const settingsForFile = (
  config: NodeDoctorConfig,
  normalizedPath: string,
): Record<string, DiagnosticSetting> => {
  const merged: Record<string, DiagnosticSetting> = { ...(config.diagnostics ?? {}) };
  for (const override of config.overrides ?? []) {
    const matches = override.files.some((g) => matchesGlob(g, normalizedPath));
    if (matches) Object.assign(merged, override.diagnostics);
  }
  return merged;
};

/**
 * Is this file a VENDORED third-party library checked into the repository?
 *
 * `node_modules` and `*.min.js` are already ignored, but a copy of jQuery or
 * Highcharts committed under `webroot/`, `public/js/`, `assets/` or `lib/` is
 * invisible to both — and it is not the developer's code. Nobody can act on a
 * finding inside a vendored library: the fix is to upgrade the dependency, not
 * to edit the file, and editing it would be undone by the next update.
 *
 * Measured on a CakePHP app in the corpus: **1,871 of its 1,871 findings** came
 * from `webroot/` and `Vendor/` — six separate copies of `jquery.js`, plus
 * `highcharts.src.js`, `datatables_do_not_delete.js`, `fusioncharts.js` and
 * `jquery-ui.custom.js` — and ZERO came from first-party code. The report was
 * pure noise.
 *
 * The test is on CONTENT, not on the path, and that choice is load-bearing.
 * Ignoring `**​/webroot/**` would have been simpler and wrong: that directory is
 * CakePHP's document root and also holds the application's own scripts
 * (`admin_gebo/admin.js`, `support_panel_web/support_actions_faq.js`), which
 * must keep being analysed. Verified against those files — none matches.
 *
 * Two signals, both of which a distributed library carries and hand-written
 * application code essentially never does:
 *
 *   - A LICENSE BANNER in the first few KB — `/*!`, `@license`, `@preserve`, or
 *     a copyright line with a year. Libraries carry these because their licence
 *     requires the notice to survive redistribution.
 *   - A UMD PREAMBLE, the wrapper a build tool emits so one file works under
 *     CommonJS, AMD and a browser global. Application code has no reason to
 *     detect `define.amd` about itself.
 */
const LICENCE_BANNERS: readonly RegExp[] = [
  /^﻿?\s*\/\*!/,
  // `\b`: n8n's `@Licensed("feature")` is a decorator, not a licence.
  /@license\b|@preserve\b/i,
  /\(c\)\s*(?:19|20)\d\d|Copyright\s+(?:\(c\)\s*)?(?:19|20)\d\d/i,
];
/** UMD, in the spellings bundlers and hand-rolled libraries actually emit. */
const UMD_PREAMBLES: readonly RegExp[] = [
  // Closure Compiler output: nobody writes this name by hand.
  /^\s*var \$jscomp\s*=/,
  /typeof\s+exports\s*===?\s*["']object["'][\s\S]{0,200}?typeof\s+define\s*===?\s*["']function["']/,
  /typeof\s+module\s*===?\s*["']object["']\s*&&\s*typeof\s+module\.exports\s*===?\s*["']object["']/,
  /typeof\s+define\s*===?\s*["']function["']\s*&&\s*define\.amd/,
  // The same test as a minifier writes it, with the text first.
  /["']function["']\s*===?\s*typeof\s+define\s*&&\s*define\.amd/,
];

/**
 * A company's own files carry its copyright too. Measured: gemini-cli heads every file
 * with `@license`, and all 488 of its core sources were skipped as vendored, so the
 * report said clean about code nobody had read. A library copied into a repo is a
 * finished JavaScript file that stands alone. TypeScript source, or a file that loads
 * other modules at the top level, is part of a program, and its header proves nothing.
 */
const TYPESCRIPT_FILE = /\.[cm]?tsx?$/i;
const LOADS_MODULES = /^(?:import\s*["'{*\w]|export\s[^;"'\n]*\bfrom\s*["']|(?:const|let|var)\s[^;=\n]*=\s*require\(\s*["'])/m;

const hasVendorBanner = (sourceText: string, filePath: string, head: string): boolean =>
  LICENCE_BANNERS.some((signal) => signal.test(head)) && !TYPESCRIPT_FILE.test(filePath) && !LOADS_MODULES.test(sourceText);

/** How much of the file to inspect — a banner or UMD wrapper is always at the top. */
const VENDORED_PROBE_BYTES = 4096;

/**
 * A line no human wrote.
 *
 * Minified and obfuscated bundles are machine output even when they carry no
 * licence banner and no UMD wrapper — an obfuscator strips both. The corpus has
 * one at 688,354 bytes on a SINGLE line, which the banner and UMD signals both
 * miss, and which produced findings whose "variables" are `_0x34e2f2`.
 *
 * A 2,000-character line is three orders of magnitude past anything a person
 * types and well past what any formatter emits. But length alone is not enough:
 * BOTH conditions are required, because a small file with one long line is not a
 * bundle — it is more likely something pathological that the reader needs TOLD
 * about. This tool's whole posture is that "I did not look" must never be
 * reported as "there is nothing", so a file that cannot be analysed is surfaced
 * as a coverage gap rather than silently dropped, and only genuine machine output
 * is dropped. A real minified bundle is both one-lined AND large.
 *
 * One long line does not make a file a bundle either: a 22,000-line server file with a
 * single long SQL string was skipped whole. Nearly all of a bundle is on such lines.
 * Measured: 99% or more of the text in real ones, 71% at most in hand-written files,
 * and that one is a page of SVG icons.
 */
const MINIFIED_LINE_LENGTH = 2000;
const MINIFIED_MIN_BYTES = 50_000;
const MACHINE_TEXT_SHARE = 0.9;

/**
 * `landing-CeHXhRNP.js`, `index.Bx16ehp1.js` — the content hash rollup, vite and
 * webpack put in an output name. It must hold a digit or an inner capital, so
 * `user-settings.js` is not one. With a machine-length line beside it, the size
 * floor is not needed: two independent marks of a bundler.
 */
const HASHED_BUNDLE_NAME = /[-.](?=[\w-]*(?:\d|[a-z][A-Z]))[\w-]{8,20}\.m?js$/;

/** Helpers and marks a bundler writes at the top of its output, minified or not. */
const BUNDLER_HELPERS = /\bvar __(?:create|defProp|getOwnPropDesc|commonJS\w*|esm\w*|toESM)(?:\$\d+)?\s*=|^\/\/#region |\/\* @__PURE__ \*\//m;

/** How much of the text is on lines of at least this length? */
const shareOnLongLines = (sourceText: string, length: number): number => {
  let onLongLines = 0;
  for (let start = 0; start < sourceText.length; ) {
    const newline = sourceText.indexOf("\n", start);
    const end = newline === -1 ? sourceText.length : newline;
    if (end - start >= length) onLongLines += end - start;
    start = end + 1;
  }
  return onLongLines / Math.max(1, sourceText.length);
};

const hasMachineLengthLine = (sourceText: string, filePath: string): boolean =>
  (sourceText.length >= MINIFIED_MIN_BYTES || HASHED_BUNDLE_NAME.test(filePath)) && shareOnLongLines(sourceText, MINIFIED_LINE_LENGTH) >= MACHINE_TEXT_SHARE;

/**
 * Compiler or bundler output that is NOT minified.
 *
 * A source-map reference (`//# sourceMappingURL=…`) at the end of a file is
 * written by tsc, esbuild, rollup, rolldown, webpack and vite, and by nothing a
 * person types. Unminified output escapes both the banner/UMD signals and the
 * long-line test, and the directory it lands in is unpredictable (`dist-test/`,
 * `out/main/`, `apps/extension/out/`), so path ignores cannot catch it.
 *
 * Measured on the 64k-file corpus: 79 files carry it and all 79 are generated —
 * a 74,762-line esbuild test harness, electron-vite chunks, tsc output beside
 * the `.ts` it was compiled from (every finding there a duplicate), the Prisma
 * runtime, and copies of tinymce, jQuery and toastr. Not one is hand-written.
 * Together they were ~203k lines of machine output inflating line counts and
 * findings. The legacy `//@` spelling and inline `data:` maps are matched too.
 */
const SOURCE_MAP_TRAILER = /(?:^|\n)\/\/[#@] sourceMappingURL=\S+\s*$/;
const SOURCE_MAP_PROBE_BYTES = 512;

const hasSourceMapTrailer = (sourceText: string): boolean =>
  SOURCE_MAP_TRAILER.test(sourceText.slice(-SOURCE_MAP_PROBE_BYTES));

/**
 * A small minified file, by what a minifier does and no person: lines of hundreds of
 * characters with hardly a space in them. Some wrap their output at 500 characters, so the
 * lines need not be as long as above, and a plugin is often a few KB.
 *
 * Text in quotes is left out of the count: a page of SVG paths or translations has lines as
 * long, and it is somebody's own file. Measured on 46,832 files of the corpus: code between
 * the quotes is 0 to 4% spaces in minified files, and 10% or more in the densest written by hand.
 */
const SQUEEZED_LINE_LENGTH = 300;
const SQUEEZED_SPACE_SHARE = 0.06;
const SQUEEZED_MIN_CODE = 800;
const QUOTED = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;

const isSqueezed = (sourceText: string, filePath: string): boolean => {
  if (!/\.[cm]?js$/i.test(filePath) || shareOnLongLines(sourceText, SQUEEZED_LINE_LENGTH) < MACHINE_TEXT_SHARE) return false;
  const code = sourceText.replace(QUOTED, '""');
  // Several functions: one endless expression is not a library, and the reader should hear of it.
  if (code.length < SQUEEZED_MIN_CODE || (code.match(/\bfunction\b|=>/g)?.length ?? 0) < 3) return false;
  return (code.match(/\s/g)?.length ?? 0) <= SQUEEZED_SPACE_SHARE * code.length;
};

export const looksVendoredLibrary = (sourceText: string, filePath = ""): boolean => {
  const head = sourceText.slice(0, VENDORED_PROBE_BYTES);
  return (
    hasVendorBanner(sourceText, filePath, head) ||
    UMD_PREAMBLES.some((signal) => signal.test(head)) ||
    hasMachineLengthLine(sourceText, filePath) ||
    isSqueezed(sourceText, filePath) ||
    (HASHED_BUNDLE_NAME.test(filePath) && BUNDLER_HELPERS.test(head)) ||
    hasSourceMapTrailer(sourceText)
  );
};
