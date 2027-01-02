/**
 * CLI runner: subcommand dispatch, output, and exit codes.
 *
 * Exit codes (§10): 0 = no blocking findings (or `--blocking none`); 1 = blocking
 * findings present; 2 = tool error.
 */

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { readFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { resolve, join, dirname, basename, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { parseArgs, type ParsedArgs } from "./args.ts";
import { hardenProcess, exitAfterFlush } from "./lifecycle.ts";
// Re-exported so bin/node-doctor.js (shipped verbatim, never compiled) can flush too.
export { exitAfterFlush } from "./lifecycle.ts";
import { startSpinner } from "./spinner.ts";
import { applyConfigActions, parseConfigAction } from "./config-writer.ts";
import { installCiWorkflow } from "./ci.ts";
import { installGitHook } from "../install/git-hook.ts";
import { scanProject, SOURCE_FILE as SOURCE_EXT } from "../core/scan.ts";
import type { ScanReport } from "../core/scan.ts";
import { computeDelta, deltaHasBlocking } from "../core/delta.ts";
import { renderReport, renderDelta, renderWorkspaceReport, renderImpact, renderAttackPaths, renderContextHygiene, renderObservability, renderDataMap, renderSchemaDrift, renderQueueTopology, renderApiSemver, renderOpenApi, renderArchitecture, renderChurn, renderReviewRouting, renderReadiness, renderChangeShape, renderI18n, renderNodeUpgrade, renderSupplyChain, renderPackageApi, renderExportsCheck, renderAiAttribution, renderDrift, renderFindingBlame } from "../report/terminal.ts";
import { scanAgentContext, applyContextHygiene } from "../core/agent-context.ts";
import { flattenWorkspace, isWorkspaceReport, isWorkspaceRoot, scanWorkspaces, workspaceFindings, discoverWorkspaces } from "../core/workspaces.ts";
import { toJson, toJsonError } from "../report/json.ts";
import { toSarif } from "../report/sarif.ts";
import { toAnnotations } from "../report/annotations.ts";
import { toHtml } from "../report/html.ts";
import { renderReportMarkdown, renderDeltaMarkdown } from "../report/markdown.ts";
import { renderCodeFrame } from "../report/code-frame.ts";
import { buildIssueUrl } from "../report/issue-url.ts";
import { DIAGNOSTICS, DIAGNOSTICS_BY_ID } from "../core/registry.ts";
import { ALL_TEXT_DIAGNOSTICS } from "../diagnostics/text-diagnostics.ts";
import { installSkill, CLIENTS, type SkillName } from "../skill/install.ts";
import { detectInstalledClients } from "../install/detect-agents.ts";
import { installAgentHooks } from "../install/agent-hooks.ts";
import { installPackageScript } from "../install/package-script.ts";
import { rememberClients } from "../install/prefs.ts";
import { runDeslop } from "../deslop/index.ts";
import { renderDeslop } from "../report/deslop.ts";
import { fixSource, FIXABLE_DIAGNOSTICS } from "../fix/index.ts";
import { fixDiffForFile } from "../fix/diff.ts";
import { writeConventions, CONVENTION_TARGETS } from "../core/conventions.ts";
import { RATCHET_FILENAME, buildRatchet, compareToRatchet, readRatchet, writeRatchet } from "../core/ratchet.ts";
import { extractRoutes, buildApiSurface, diffApiSurface, type RouteEntry } from "../core/api-surface.ts";
import { buildSbom } from "../core/sbom.ts";
import { buildModernizationReport } from "../core/modernization.ts";
import { buildObservabilityReport } from "../core/observability.ts";
import { buildDataAccessMap } from "../core/data-map.ts";
import { buildSchemaDriftReport } from "../core/schema-drift.ts";
import { buildQueueTopology } from "../core/queue-topology.ts";
import { buildApiSemverReport, type ApiSemverReport } from "../core/api-semver.ts";
import { buildOpenApiDocument } from "../core/openapi.ts";
import { buildArchitectureReport } from "../core/architecture.ts";
import { buildChurnReport, weightByChurn } from "../core/churn.ts";
import { buildReviewRouting } from "../core/review-routing.ts";
import { buildReadinessReport, collectReadinessEvidence } from "../core/readiness.ts";
import { buildChangeShapeReport } from "../core/change-shape.ts";
import { buildI18nReport } from "../core/i18n.ts";
import { buildNodeUpgradeReport, UPGRADE_TARGETS } from "../core/node-upgrade.ts";
import { buildSupplyChainReport } from "../core/supply-chain.ts";
import { buildPackageApiReport } from "../core/package-api.ts";
import { buildExportsCheckReport } from "../core/exports-map.ts";
import { buildAiAttributionReport } from "../core/ai-attribution.ts";
import { explainDrift } from "../core/drift.ts";
import { buildFindingBlameReport } from "../core/finding-blame.ts";
import { buildImpactGraph, computeImpact } from "../core/impact.ts";
import { collectAttackPaths } from "../core/attack-paths.ts";
import { loadCodeowners, groupByOwner, scorePrRisk } from "../core/ownership.ts";
import { scanGitHistoryForSecrets } from "../core/git-history-secrets.ts";
import { parseSource } from "../core/parse.ts";
import { attachParents } from "../core/walk.ts";
import { createLocator } from "../core/location.ts";
import { relative, sep } from "node:path";
import { runAgentFix } from "../agent/fix.ts";
import { lintSource } from "../core/scan.ts";
import { shouldEnableDiagnostic, discoverProject } from "../core/project.ts";
import { createTypeSource } from "../core/type-source.ts";
import { BUILTIN_IGNORES, createCheckoutFilter, loadConfig, loadConfigWithSource, effectiveSetting, type LoadedConfig } from "../core/config.ts";
import type { NodeDoctorConfig } from "../core/config.ts";
import { startMcpServer } from "../mcp/server.ts";
import { startLanguageServer } from "../lsp/server.ts";
import type { Finding } from "../core/types.ts";
import {
  ScopeError,
  changedLineIndex,
  hasGitScopeSelector,
  isOnChangedLine,
  resolveDiffScope,
} from "../core/diff-scope.ts";
import type { DiffScope } from "../core/diff-scope.ts";
import { execGit } from "../core/git-exec.ts";
import { noticeOnce } from "../core/notice.ts";
import { isInside, leadsOutside, writeInside, writeReport } from "../core/safe-fs.ts";
import { guardTerminal } from "../report/printable.ts";

/** Clickable OSC-8 links only in known-capable interactive terminals. */
const HYPERLINK_TERMS = new Set(["iTerm.app", "WezTerm", "vscode", "Hyper", "ghostty", "rio"]);
const supportsHyperlinks = (args: ParsedArgs): boolean => {
  if (args.json || args.scoreOnly) return false;
  if (process.env.FORCE_HYPERLINK) return true;
  if (!process.stdout.isTTY || process.env.CI) return false;
  return HYPERLINK_TERMS.has(process.env.TERM_PROGRAM ?? "");
};

/** A memoized synchronous source reader for verbose code frames. */
const makeSourceReader = (): ((f: Finding) => string | undefined) => {
  const cache = new Map<string, string | undefined>();
  return (f) => {
    if (!cache.has(f.filePath)) {
      try {
        cache.set(f.filePath, readFileSync(f.filePath, "utf8"));
      } catch {
        cache.set(f.filePath, undefined);
      }
    }
    return cache.get(f.filePath);
  };
};

/**
 * Resolve the directory to scan and the config to use, honoring a `rootDir`
 * config redirect (resolved against the config file's own location).
 */
/** A scan target that is not a readable directory. Never a silent clean result. */
export class ScanTargetError extends Error {
  readonly target: string;
  constructor(target: string) {
    super(`"${target}" is not a directory`);
    this.name = "ScanTargetError";
    this.target = target;
  }
}

const resolveScanTarget = async (
  args: ParsedArgs,
): Promise<{ dir: string; config: NodeDoctorConfig }> => {
  const cliDir = resolve(args.positionals[0] ?? ".");
  // A path that does not exist must never resolve to a clean scan. Without
  // this, `node-doctor /typo` globbed nothing, analyzed nothing, and printed
  // 100/100 healthy with exit 0 — the most dangerous output the tool can make.
  if (!existsSync(cliDir) || !statSync(cliDir).isDirectory()) {
    throw new ScanTargetError(args.positionals[0] ?? ".");
  }
  const loaded = await loadConfigWithSource(cliDir, args.config ? resolve(args.config) : undefined);
  return { dir: redirectedRoot(loaded, args.config !== undefined) ?? cliDir, config: loaded.config };
};

/**
 * The folder a config's `rootDir` points to, or null. A config found in the
 * repository may only point inside its own folder; one the user named with
 * `--config` is the user's word and may point anywhere.
 */
const redirectedRoot = (loaded: LoadedConfig, namedByUser: boolean): string | null => {
  if (!loaded.config.rootDir || !loaded.sourcePath) return null;
  const home = dirname(loaded.sourcePath);
  const redirected = resolve(home, loaded.config.rootDir);
  if (!namedByUser && !isInside(home, redirected)) {
    noticeOnce(`config rootDir "${loaded.config.rootDir}" leads outside ${home} — ignoring. Pass --config to allow it.`);
    return null;
  }
  if (existsSync(redirected) && statSync(redirected).isDirectory()) return redirected;
  noticeOnce(`config rootDir "${loaded.config.rootDir}" is not a directory — ignoring.`);
  return null;
};

const readRepoUrl = async (): Promise<string | undefined> => {
  try {
    const raw = await readFile(new URL("../../package.json", import.meta.url), "utf8");
    const pkg = JSON.parse(raw) as { repository?: { url?: string } | string; bugs?: { url?: string } | string };
    const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    const bugs = typeof pkg.bugs === "string" ? pkg.bugs : pkg.bugs?.url;
    return repo ?? bugs;
  } catch {
    return undefined;
  }
};

const readVersion = async (): Promise<string> => {
  try {
    const raw = await readFile(new URL("../../package.json", import.meta.url), "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
};

const useColor = (args: ParsedArgs): boolean => {
  if (args.json) return false;
  // Explicit --color / --no-color wins over auto-detection and NO_COLOR.
  if (args.color !== undefined) return args.color;
  return !process.env.NO_COLOR && !!process.stdout.isTTY;
};

const blockingExit = (findings: Finding[], blocking: string): number => {
  if (blocking === "none") return 0;
  if (blocking === "warning") return findings.length > 0 ? 1 : 0;
  return findings.some((d) => d.severity === "error") ? 1 : 0;
};

const gitFiles = async (dir: string, subcommand: string[]): Promise<string[]> => {
  try {
    const { stdout } = await execGit(subcommand, { cwd: dir, maxBuffer: 16 * 1024 * 1024 });
    return stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
};

/** True when a scoped subset (not a full scan) is requested. */
const hasScopeSelector = (args: ParsedArgs): boolean =>
  args.staged || args.diff !== undefined || !!args.only || !!args.changedFilesFrom;

/**
 * `path`, written below `dir` when it is in there by way of a link: `/tmp/app/a.js`
 * for a scan of `/private/tmp/app`. Reports and the diff name files by that path.
 */
const belowDir = (dir: string, path: string): string => {
  const isBelow = (rel: string): boolean => rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  if (isBelow(relative(dir, path))) return path;
  const real = relative(realpathSync(dir), join(realpathSync(dirname(path)), basename(path)));
  return isBelow(real) ? join(dir, real) : path;
};

/**
 * The files a run is limited to, without those a full scan ignores: a committed bundle in
 * `dist/` is no more the user's code when it is part of a change. `--only` can still name
 * such a folder (`dist/**`), because then nothing else matches.
 */
const selectFiles = async (dir: string, changed: string[], glob: string | undefined, config: NodeDoctorConfig): Promise<string[]> => {
  const fg = (await import("fast-glob")).default;
  const options = { cwd: dir, absolute: true, dot: true, onlyFiles: true, followSymbolicLinks: false, suppressErrors: true };
  const ignore = [...BUILTIN_IGNORES, ...(config.ignore ?? [])];
  const literal = changed.map((f) => fg.escapePath(relative(dir, f).split(sep).join("/")));
  const files = literal.length > 0 ? await fg(literal, { ...options, ignore }) : [];
  if (glob) {
    let matched = await fg([glob], { ...options, ignore });
    // Only a pattern that names something can mean an ignored folder. `**/*.mjs` does not mean `node_modules`.
    if (matched.length === 0 && glob.split("/").some((part) => part !== "." && !fg.isDynamicPattern(part))) matched = await fg([glob], options);
    matched = matched.filter(createCheckoutFilter(dir).keep);
    // `**` means the source tree, and a full scan does not read source in `.cache/` or
    // `.storybook/` either. A pattern that writes the dot asks for it.
    const hidden = /(?:^|\/)\.(?!\.?\/)/;
    const wantsHidden = hidden.test(glob);
    const inHidden = (f: string): boolean => hidden.test(relative(dir, f).split(sep).join("/"));
    files.push(...matched.map((f) => belowDir(dir, f)).filter((f) => wantsHidden || !SOURCE_EXT.test(f) || !inHidden(f)));
  }
  return [...new Set(files)];
};

/**
 * Resolve the scope of a run: which files, and which of their lines are new.
 *
 * The git-backed selectors (`--diff`, `--staged`, `--changed-files-from`) are
 * answered by `core/diff-scope.ts`, which fails LOUDLY — an unreachable base, a
 * shallow clone, or a directory that is not a repository throws rather than
 * degrading to an empty list. That distinction is the whole point: an empty list
 * used to mean "scan everything", so a broken base silently reviewed the entire
 * project and a docs-only branch failed on findings it never touched.
 *
 * `--only` is a plain glob over the file system and needs no repository.
 */
const resolveScope = async (
  args: ParsedArgs,
  dir: string,
  config: NodeDoctorConfig = {},
): Promise<{ only: string[] | undefined; scope: DiffScope | null }> => {
  const scope = await resolveDiffScope(
    {
      diff: args.diff === undefined ? undefined : args.diff === "" ? true : args.diff,
      staged: args.staged,
      changedFilesFrom: args.changedFilesFrom,
      includeUntracked: args.includeUntracked,
      lineScope: args.scope === "lines",
    },
    dir,
  );

  if (scope === null && !args.only) {
    if (args.includeUntracked) {
      process.stderr.write("node-doctor: --include-untracked needs a scope (--staged/--diff/--only); ignoring.\n");
    }
    return { only: undefined, scope: null };
  }

  return { only: await selectFiles(dir, scope?.files.map((f) => f.absPath) ?? [], args.only, config), scope };
};

/** The source files in scope, for the commands that follow imports from them. */
const resolveOnly = async (args: ParsedArgs, dir: string, config?: NodeDoctorConfig): Promise<string[] | undefined> =>
  (await resolveScope(args, dir, config)).only?.filter((f) => SOURCE_EXT.test(f));

/**
 * Changed line ranges per file (normalized path → [start,end] inclusive), from
 * `git diff -U0`. Returns undefined when no base ref is available, so callers can
 * degrade to file-level scope. Used by `--scope lines`.
 */
const changedLineRanges = async (
  args: ParsedArgs,
  dir: string,
): Promise<Map<string, Array<[number, number]>> | undefined> => {
  const diffArgs = args.staged
    ? ["diff", "--cached", "-U0", "--diff-filter=d"]
    : args.diff
      ? ["diff", "-U0", "--diff-filter=d", `${args.diff}...HEAD`]
      : ["diff", "-U0", "--diff-filter=d", "HEAD"];

  let stdout: string;
  try {
    ({ stdout } = await execGit(diffArgs, { cwd: dir, maxBuffer: 32 * 1024 * 1024 }));
  } catch {
    return undefined;
  }

  const ranges = new Map<string, Array<[number, number]>>();
  let current: string | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("+++ ")) {
      // "+++ b/path" or "+++ /dev/null"
      const p = line.slice(4).trim();
      current = p === "/dev/null" ? null : p.replace(/^[ab]\//, "");
      continue;
    }
    if (line.startsWith("@@") && current) {
      // @@ -old +newStart[,newCount] @@
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (m) {
        const start = Number(m[1]);
        const count = m[2] === undefined ? 1 : Number(m[2]);
        if (count > 0) {
          const list = ranges.get(current) ?? [];
          list.push([start, start + count - 1]);
          ranges.set(current, list);
        }
      }
    }
  }
  return ranges;
};

const inChangedRanges = (finding: Finding, ranges: Map<string, Array<[number, number]>>): boolean => {
  const list = ranges.get(finding.normalizedFilePath);
  if (!list) return false;
  return list.some(([lo, hi]) => finding.line >= lo && finding.line <= hi);
};

const HELP = `node.doctor — deterministic static analysis for Node.js backends

Usage:
  node-doctor [directory] [options]      Scan a directory (default: cwd)
  node-doctor diagnostics [--json] [--category <c>] [--tag <t>] [--framework <f>] [--configured]
                                         List diagnostics + effective severity/source
  node-doctor delta --baseline <f> --current <f> [--blocking <level>]
  node-doctor install [--client <name>|all] [--skill improve-node]
                                         Install an agent skill (defaults to detected clients)
  node-doctor install --git-hook [kind]  Install an advisory git hook (pre-commit | pre-push)
  node-doctor install --agent-hooks      Install post-edit hooks (Claude Code / Cursor)
  node-doctor install --package-script   Add a "doctor" script to package.json
  node-doctor ci                         Scaffold a GitHub Actions workflow
  node-doctor conventions [dir]          Write CLAUDE.md/AGENTS.md from the detected stack
  node-doctor ratchet init|check         Lock current debt; fail only on new findings
  node-doctor surface [--json-out f]     Map every route + its auth posture
  node-doctor surface --baseline <f>     Diff the API surface; fail on breaking changes
  node-doctor sbom [--framework spdx]    Emit a CycloneDX (or SPDX) SBOM
  node-doctor modernize [dir]            Score how far the code is from current practice
  node-doctor observability [dir]        Score per-route observability ("could you debug this at 3am?")
  node-doctor data-map [dir]             Map which routes touch which DB entities, and how (read/write/delete)
  node-doctor schema-drift [dir]         Prisma schema vs code: unknown-field drift + dead models\n  node-doctor queues [dir]               Queue/topic topology: publishers, consumers, orphans, dead consumers\n  node-doctor semver [--baseline <f>]    Package-export surface; diff a baseline and lint version bumps\n  node-doctor openapi [dir]              Generate an OpenAPI 3.1 spec from the actual routes\n  node-doctor architecture [dir]         Import cycles, layer violations, hub modules\n  node-doctor churn [dir]                Churn hotspots from git; re-ranks findings by where risk concentrates\n  node-doctor review <files…>|--diff     Who should review this, and how hard, from the blast radius
  node-doctor readiness [dir]            Can this ship? Shutdown, probes, timeouts, limits — from evidence
  node-doctor change-shape [--diff <b>]  Edits whose SHAPE deserves a second look (auth one-liners, unpinned deps)
  node-doctor i18n [dir]                 Locale integrity: missing keys, broken placeholders, dead translations
  node-doctor node-upgrade [--target N]  What breaks on a Node upgrade, and what the runtime now ships natively
  node-doctor supply-chain [dir]         What runs at install time, and what did not come from the registry
  node-doctor api-check [dir]            Members called on a package that the package does not export
  node-doctor exports-check [dir]        Package exports map vs the files on disk: dead targets, ESM/CJS mismatches
  node-doctor ai-attribution [dir]      Which findings sit on lines from commits that declared AI assistance
  node-doctor drift --baseline <f> --current <f>   Why two reports differ: the code, or the tool?
  node-doctor blame [dir]               How old is each finding, and who last touched the line?
  node-doctor context [dir] [--write]    Find files an AI agent must not read; --write fences them off
  node-doctor deslop [directory]         Dead-code scan (unused files/exports/deps)
  node-doctor explain <diagnostic-id>          Explain a diagnostic and its fix
  node-doctor explain <file>:<line>      Why a diagnostic fired at a location
  node-doctor init [directory]           Scaffold a node-doctor.config.js
  node-doctor mcp                        Run as an MCP server (stdio) for agents
  node-doctor lsp                        Run as a language server (stdio) for editors
  node-doctor fix [directory]            Scan, then hand the findings to an AI agent to fix
  node-doctor version                    Print version + platform + Node runtime

Options:
  --json                 Emit the JSON report to stdout
  --json-compact         Emit the JSON report unindented (implies --json)
  --json-out <path>      Write the JSON report to a file
  --sarif-out <path>     Write a SARIF 2.1.0 report to a file
  --html-out <path>      Write a self-contained HTML report to a file
  --md-out <path>        Write a Markdown summary to a file (for a PR comment)
  --annotations          Emit GitHub Actions annotation lines
  --score                Print only the health score (quiet, for badges/CI)
  --fix                  Apply safe autofixes (e.g. node: protocol imports)
  --fix-diff             Print those autofixes as a unified diff instead of writing
  --write                (context) generate .aiignore / .cursorignore / Claude deny rules
  --dead-code            Also run the dead-code scan and fold it into the report
  --cache                Reuse unchanged files between runs (content-hash cache)
  --watch                Re-scan on file changes (implies --cache)
  --audit                Report findings even where inline-suppressed (audit mode)
  --max-duration <sec>   Stop scanning after N seconds (results become advisory)
  --no-parallel          Analyze files serially (default: bounded concurrency pool)
  --no-secrets           Skip the whole-tree secret/config-file scan (.env, YAML, keys)
  --history              Also scan git history for secrets that were committed
  --owners               Group findings by CODEOWNERS team
  --risk                 (delta) print a PR risk score
  --project <name|path>  (monorepo) scan only matching workspace project(s)
  --no-workspaces        (monorepo) scan the root as a single project
  --yes, -y              (fix) launch the agent without the menu
  --agent <name>         (fix) claude · codex · cursor
  --print                (fix) print the agent prompt instead of launching
  --auto-approve         (fix) let the agent edit and run commands without asking
  --review               (fix) agent asks before each edit (the default)
  --verify               (fix) re-scan after the agent and gate on the result
  --verbose, -v          Show every diagnostic and every site
  --blocking <level>     Exit policy: error (default), warning, none
  --category <name>      Show only a category (repeatable; display-only)
  --no-warnings          Show only error-severity findings (display-only)
  --ignore-tag <tag>     Disable a diagnostic family (repeatable)
  --only <glob>          Scan only files matching a glob
  --diff [base]          Scan only files changed vs base (default HEAD)
  --staged               Scan only staged files
  --scope <lines|files>  With --diff/--staged, gate only on changed lines
  --changed-files-from <f>  Read a newline-delimited changed-file list (CI)
  --include-untracked    Include untracked files in a scoped scan
  --color / --no-color   Force or disable ANSI color
  --config <path>        Use a specific config file
  --help, -h             Show this help
  --version, -V          Show the version
`;

interface DiagnosticRow {
  id: string;
  title: string;
  category: string;
  severity: "off" | "warn" | "error";
  defaultSeverity: string;
  source: "default" | "config";
  scope: "file" | "project" | "text";
  defaultEnabled: boolean;
  tags: string[];
  requires: string[];
  requiresAny: string[];
  disabledWhen: string[];
}

/** `node-doctor diagnostics` — the catalog, with config-aware effective severity + filters. */
const runDiagnostics = async (args: ParsedArgs): Promise<number> => {
  // Writing verbs edit the config in place: `diagnostics set|enable|disable|…`.
  const action = parseConfigAction(args.positionals);
  if (action) {
    if ("error" in action) {
      process.stderr.write(`node-doctor: ${action.error}\n`);
      return 2;
    }
    const result = await applyConfigActions(resolve("."), [action]);
    for (const m of result.messages) process.stderr.write(`  ${result.ok ? "✓" : "✗"} ${m}\n`);
    if (result.printBlock) process.stdout.write(`\n${result.printBlock}\n`);
    if (result.ok && result.path) process.stderr.write(`  → wrote ${result.path}\n`);
    return result.exitCode;
  }

  const dir = resolve(args.positionals[0] ?? ".");
  const config = await loadConfig(dir, args.config ? resolve(args.config) : undefined);

  const catalog = [
    ...DIAGNOSTICS.map((d) => ({ d, scope: (d.scope ?? "file") as DiagnosticRow["scope"] })),
    ...ALL_TEXT_DIAGNOSTICS.map((d) => ({ d, scope: "text" as DiagnosticRow["scope"] })),
  ];
  let rows: DiagnosticRow[] = catalog
    .sort((a, b) => (a.d.id < b.d.id ? -1 : 1))
    .map(({ d, scope }) => {
      const setting = effectiveSetting(d.id, d.severity, config);
      return {
        id: d.id,
        title: d.title,
        category: d.category,
        severity: setting,
        defaultSeverity: d.severity,
        source: config.diagnostics?.[d.id] ? "config" : "default",
        scope,
        defaultEnabled: d.defaultEnabled !== false,
        tags: d.tags ?? [],
        requires: d.requires ?? [],
        requiresAny: d.requiresAny ?? [],
        disabledWhen: d.disabledWhen ?? [],
      };
    });

  // Filters (all narrow the list; none change what a scan runs).
  if (args.categories.length > 0) {
    const set = new Set(args.categories);
    rows = rows.filter((r) => set.has(r.category));
  }
  if (args.tags.length > 0) {
    rows = rows.filter((r) => args.tags.some((t) => r.tags.includes(t)));
  }
  if (args.framework) {
    // A version-qualified token belongs to its framework: `--framework express`
    // must surface the `express:5` rules too, or the count disagrees with the docs.
    const matchesFramework = (token: string): boolean =>
      token === args.framework || token.startsWith(`${args.framework}:`);
    rows = rows.filter((r) => r.requires.some(matchesFramework) || r.requiresAny.some(matchesFramework));
  }
  if (args.configured) {
    rows = rows.filter((r) => r.source === "config");
  }

  if (args.json) {
    process.stdout.write(
      (args.jsonCompact ? JSON.stringify(rows) : JSON.stringify(rows, null, 2)) + "\n",
    );
    return 0;
  }

  const glyph = (s: string): string => (s === "off" ? "∅" : s === "error" ? "✖" : "⚠");
  for (const r of rows) {
    const gates: string[] = [];
    if (r.requires.length) gates.push(`requires ${r.requires.join(", ")}`);
    if (r.requiresAny.length) gates.push(`requires one of ${r.requiresAny.join(", ")}`);
    if (r.disabledWhen.length) gates.push(`off when ${r.disabledWhen.join(", ")}`);
    if (!r.defaultEnabled) gates.push("opt-in");
    if (r.scope === "project") gates.push("cross-file");
    if (r.scope === "text") gates.push("text-scan");
    if (r.source === "config") gates.push(`${r.severity} via config`);
    const gate = gates.length ? ` · ${gates.join(" · ")}` : "";
    process.stdout.write(`${glyph(r.severity)} node-doctor/${r.id}\n`);
    process.stdout.write(`    ${r.title}\n`);
    process.stdout.write(`    ${r.category}${gate}\n\n`);
  }
  process.stdout.write(`${rows.length} diagnostic${rows.length === 1 ? "" : "s"}\n`);
  return 0;
};

const SOURCE_GLOB = "**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}";

/** Apply safe autofixes to the source tree; returns files changed + edits made. */
/**
 * Apply the safe autofixes. In `diff` mode nothing is written — the change is
 * emitted as a unified diff instead (§54), so an agent can apply a patch rather
 * than re-derive the edit from prose, and a human can review before committing.
 */
const applyFixes = async (
  dir: string,
  config: NodeDoctorConfig,
  only?: string[],
  mode: "write" | "diff" = "write",
): Promise<{ files: number; edits: number; diff: string }> => {
  const fg = (await import("fast-glob")).default;
  // The files a scan reads: not a path the config ignores, nor another branch's checkout.
  const ignore = [...BUILTIN_IGNORES, ...(config.ignore ?? [])];
  const targets =
    only ??
    (await fg([SOURCE_GLOB], { cwd: dir, ignore, absolute: true, suppressErrors: true, followSymbolicLinks: false })).filter(
      createCheckoutFilter(dir).keep,
    );
  let files = 0;
  let edits = 0;
  const patches: string[] = [];
  // Sorted so the emitted patch is deterministic across runs and machines.
  for (const f of targets.slice().sort()) {
    if (!SOURCE_EXT.test(f)) continue;
    let src: string;
    try {
      src = await readFile(f, "utf8");
    } catch {
      continue;
    }
    if (mode === "diff") {
      const { diff, applied } = fixDiffForFile(f, src, new Set(FIXABLE_DIAGNOSTICS), { rootDirectory: dir });
      if (applied > 0 && diff) {
        patches.push(diff);
        files += 1;
        edits += applied;
      }
      continue;
    }
    const { fixed, applied } = fixSource(f, src, new Set(FIXABLE_DIAGNOSTICS));
    if (applied > 0 && fixed !== src) {
      if (leadsOutside(dir, f)) {
        noticeOnce(`not fixing ${f}: it is a link to a file outside ${dir}.`);
        continue;
      }
      await writeFile(f, fixed);
      files += 1;
      edits += applied;
    }
  }
  return { files, edits, diff: patches.join("") };
};

/** Display-only filters (category, warnings). They never change score or gating. */
const visibleFindings = (args: ParsedArgs, findings: Finding[]): Finding[] =>
  findings.filter((f) => (args.categories.length === 0 || args.categories.includes(f.category)) && (args.warnings || f.severity === "error"));

/** SARIF, HTML and Markdown files: always the complete, canonical report. */
const writeArtifacts = async (args: ParsedArgs, report: ScanReport, version: string): Promise<void> => {
  if (args.sarifOut) await writeReport(resolve(args.sarifOut), toSarif(report, { version }) + "\n");
  if (args.htmlOut) await writeReport(resolve(args.htmlOut), toHtml(report, { version }));
  if (args.mdOut) await writeReport(resolve(args.mdOut), renderReportMarkdown(report));
};

/**
 * Annotations land after the closing brace of the JSON — measured, JSON.parse then fails
 * at the first `::`. Refuse the combination and name the flag that does what was meant.
 */
const refusesJsonWithAnnotations = (args: ParsedArgs): boolean => {
  if (!args.json || !args.annotations) return false;
  process.stderr.write(
    "node-doctor: --json and --annotations both write to stdout, which produces unparseable output. " +
      "Use --json-out <path> with --annotations.\n",
  );
  return true;
};

/** §89 — route findings to the team that owns the file. */
const printOwners = async (args: ParsedArgs, dir: string, shown: Finding[]): Promise<void> => {
  if (!args.owners || args.json || shown.length === 0) return;
  const rules = await loadCodeowners(dir);
  if (rules.length === 0) {
    process.stderr.write("  (no CODEOWNERS file found — nothing to route)\n");
    return;
  }
  process.stdout.write("\n  By owner\n");
  for (const group of groupByOwner(shown, rules)) {
    process.stdout.write(`    ${group.owner.padEnd(24)} ${group.findings.length} finding(s)\n`);
  }
  process.stdout.write("\n");
};

/**
 * §68 — history secrets are reported alongside the scan, not scored (they are historical
 * facts about the repo, not defects in the current tree).
 */
const printHistorySecrets = async (args: ParsedArgs, dir: string): Promise<void> => {
  if (!args.history) return;
  const historic = await scanGitHistoryForSecrets(dir);
  if (historic.length === 0 || args.json) return;
  process.stdout.write(`\n  Git history — ${historic.length} secret(s) committed in the past:\n`);
  for (const h of historic.slice(0, 20)) {
    process.stdout.write(
      `    ${h.commit}  ${h.label}  ${h.file}${h.removedFromHead ? "  (deleted from HEAD — ROTATE IT)" : ""}\n`,
    );
  }
  process.stdout.write("    A deleted secret is still in history and in every clone. Rotate, do not just delete.\n");
};

/** Time budget exhausted: results are advisory, not a clean bill of health. */
const warnStoppedEarly = (args: ParsedArgs, project: ScanReport["project"]): void => {
  if (args.maxDuration === undefined || project.complete) return;
  process.stderr.write(
    `  ⚠ stopped early after the ${args.maxDuration}s budget — ${project.analyzedFileCount} file(s) analyzed; results are advisory.\n`,
  );
};

const runWorkspaceScan = async (
  args: ParsedArgs,
  version: string,
  dir: string,
  config: NodeDoctorConfig,
): Promise<number> => {
  const spinner = !args.json && !args.scoreOnly ? startSpinner("scanning workspace…") : { stop: () => {} };
  let report: Awaited<ReturnType<typeof scanWorkspaces>>;
  try {
    report = await scanWorkspaces(dir, {
      config,
      ignoredTags: new Set(args.ignoreTags),
      cache: args.cache,
      parallel: args.parallel,
      secrets: args.secrets,
      respectInlineDisables: !args.audit,
      deadlineEpochMs: args.maxDuration !== undefined ? Date.now() + args.maxDuration * 1000 : undefined,
      projectFilter: args.projectFilter,
    });
  } finally {
    spinner.stop();
  }

  if (report.projects.length === 0) {
    process.stderr.write(
      args.projectFilter.length > 0
        ? `node-doctor: no workspace project matched ${args.projectFilter.map((s) => `"${s}"`).join(", ")}.\n`
        : "node-doctor: no workspace projects found.\n",
    );
    return 2;
  }

  const all = workspaceFindings(report);
  // One list of files for the outputs that know nothing of packages. These flags used to
  // be accepted here and do nothing.
  const flat = flattenWorkspace(report);
  const shown = visibleFindings(args, flat.findings);

  if (args.jsonOut) {
    await writeReport(resolve(args.jsonOut), (args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  }
  await writeArtifacts(args, flat, version);
  if (refusesJsonWithAnnotations(args)) return 2;

  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else if (args.scoreOnly) {
    process.stdout.write(`${report.score.score}\n`);
  } else {
    const visible = report.projects.map((p) => ({ ...p, report: { ...p.report, findings: visibleFindings(args, p.report.findings) } }));
    process.stdout.write(
      renderWorkspaceReport(
        { ...report, projects: visible },
        { verbose: args.verbose, color: useColor(args), version, hyperlinks: supportsHyperlinks(args), sourceFor: args.verbose ? makeSourceReader() : undefined },
      ) + "\n",
    );
  }

  if (args.annotations) process.stdout.write(toAnnotations(flat) + "\n");
  await printOwners(args, dir, shown);
  await printHistorySecrets(args, dir);
  warnStoppedEarly(args, flat.project);
  const unsupported = [args.typed && "--typed", args.deadCode === true && "--dead-code", args.risk && "--risk"].filter(Boolean);
  if (unsupported.length > 0) {
    process.stderr.write(
      `node-doctor: ${unsupported.join(", ")} did nothing: a workspace scan does not support it. Name one package's folder, or pass --no-workspaces.\n`,
    );
  }

  if (!args.json && !args.scoreOnly && process.stdout.isTTY && all.length > 0) {
    process.stderr.write("  → Fix these with an AI agent:  node-doctor fix\n\n");
  }

  return blockingExit(all, args.blocking);
};

const runScan = async (args: ParsedArgs, version: string): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const { only, scope } = await resolveScope(args, dir, config);

  // A selector that matched nothing reviews nothing. Saying so explicitly is the
  // difference between "this change is clean" and the old silent full scan.
  if (only?.length === 0 && !args.json && !args.scoreOnly) {
    process.stderr.write(
      args.only
        ? `node-doctor: --only "${args.only}" matches no file — nothing to review.${existsSync(resolve(dir, args.only)) ? ` For everything in a folder, write "${args.only.replace(/\/+$/, "")}/**".` : ""}\n`
        : `node-doctor: no changed source files in scope (${scope!.describe}) — nothing to review.\n`,
    );
  }
  for (const drifted of scope?.driftWarnings ?? []) {
    process.stderr.write(
      `node-doctor: ${drifted} has unstaged edits — --staged numbers lines from the index but analyses the ` +
        "working tree, so a finding in this file may be attributed to the wrong line.\n",
    );
  }

  // Monorepo: when the root declares workspaces and this isn't a scoped/targeted
  // scan, scan every member project and aggregate a worst-of report.
  if (args.workspaces && only === undefined && !args.fix && !args.fixDiff && (await isWorkspaceRoot(dir))) {
    return await runWorkspaceScan(args, version, dir, config);
  }

  if (args.fixDiff) {
    // Patch mode: emit the diff on stdout and stop — never write, never scan.
    const { files, edits, diff } = await applyFixes(dir, config, only, "diff");
    // As bytes when piped, so `git apply` gets the patch exactly.
    if (diff) process.stdout.write(process.stdout.isTTY ? diff : Buffer.from(diff));
    process.stderr.write(
      edits > 0
        ? `node-doctor --fix-diff: ${edits} safe edit(s) across ${files} file(s) — apply with \`git apply\`.\n`
        : "node-doctor --fix-diff: nothing mechanically fixable.\n",
    );
    return 0;
  }
  if (args.fix) {
    const { files, edits } = await applyFixes(dir, config, only);
    process.stderr.write(`node-doctor --fix: applied ${edits} safe edit(s) across ${files} file(s).\n`);
  }

  // §46 — type-aware diagnostics. Built before the scan so a missing or
  // unusable compiler fails the run with an actionable message, rather than
  // producing a report that is quietly missing every typed finding.
  let typeSource;
  if (args.typed) {
    const result = await createTypeSource(dir);
    if (!result.ok) {
      process.stderr.write(`node-doctor --typed: ${result.failure.reason}\n  ${result.failure.remedy}\n`);
      return 2;
    }
    typeSource = result.source;
  }

  const ruleErrors: string[] = [];
  const spinner = !args.json && !args.scoreOnly ? startSpinner("scanning…") : { stop: () => {} };
  let report: ScanReport;
  try {
    report = await scanProject({
      rootDirectory: dir,
      config,
      typeSource,
      ignoredTags: new Set(args.ignoreTags),
      only,
      cache: args.cache,
      parallel: args.parallel,
      secrets: args.secrets,
      respectInlineDisables: !args.audit,
      deadlineEpochMs: args.maxDuration !== undefined ? Date.now() + args.maxDuration * 1000 : undefined,
      onRuleError: (id, err) =>
        ruleErrors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`),
    });
  } finally {
    spinner.stop();
  }

  // Optional dead-code scan folded into this run.
  const dead = args.deadCode === true ? await runDeslop(dir) : undefined;

  // Scope gating: `--scope lines` narrows the gated set to findings on changed
  // lines (falls back to the file set with a warning when no base is available).
  let gated = report.findings;
  if (args.scope === "lines") {
    if (scope === null) {
      process.stderr.write("node-doctor: --scope lines needs --diff or --staged; gating on every finding.\n");
    } else {
      // The ranges come from the SAME comparison that chose the files, so a
      // finding's line and the bytes it was found in cannot disagree.
      const index = changedLineIndex(scope);
      gated = report.findings.filter((f) => isOnChangedLine(index, f.normalizedFilePath, f.line));
      const hidden = report.findings.length - gated.length;
      if (hidden > 0 && !args.json && !args.scoreOnly) {
        process.stderr.write(
          `node-doctor: ${hidden} pre-existing finding(s) on unchanged lines are not gated (--scope lines).\n`,
        );
      }
    }
  }

  const shown = visibleFindings(args, gated);

  // The scoped report is what stdout/annotations reflect; file artifacts stay full.
  const scopedReport: ScanReport = args.scope === "lines" ? { ...report, findings: gated } : report;

  // File artifacts are always the complete, canonical report.
  if (args.jsonOut) await writeReport(resolve(args.jsonOut), toJson(report) + "\n");
  await writeArtifacts(args, report, version);
  if (refusesJsonWithAnnotations(args)) return 2;

  if (args.json) {
    const payload = dead ? { ...scopedReport, deadCode: dead } : scopedReport;
    process.stdout.write(
      (args.jsonCompact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)) + "\n",
    );
  } else if (args.scoreOnly) {
    process.stdout.write(`${report.score.score}\n`);
  } else {
    const displayReport: ScanReport = { ...report, findings: shown };
    process.stdout.write(
      renderReport(displayReport, {
        verbose: args.verbose,
        color: useColor(args),
        version,
        hyperlinks: supportsHyperlinks(args),
        sourceFor: args.verbose ? makeSourceReader() : undefined,
      }) + "\n",
    );
    if (dead) process.stdout.write(renderDeslop(dead, { color: useColor(args) }) + "\n");
    if (args.verbose && ruleErrors.length > 0) {
      process.stderr.write(`\n  ${ruleErrors.length} diagnostic error(s) (skipped):\n`);
      for (const e of ruleErrors) process.stderr.write(`     ${e}\n`);
    }
  }

  if (args.annotations) process.stdout.write(toAnnotations(scopedReport) + "\n");

  await printOwners(args, dir, shown);

  // §90 — PR risk for the change under review. Only meaningful with a diff scope:
  // without one, "introduced" would be the whole codebase, which is not a PR risk.
  // Never silently ignored — that is what `--risk` did before, and a flag that does
  // nothing is worse than one that fails.
  if (args.risk) {
    if (args.diff === undefined && !args.staged) {
      process.stderr.write(
        "node-doctor: --risk scores the change under review, so it needs a diff scope.\n" +
          "  Use `--risk --diff [base]` or `--risk --staged`, or score two reports with\n" +
          "  `node-doctor delta --baseline <f> --current <f> --risk`.\n",
      );
      return 2;
    }
    const risk = scorePrRisk(shown, new Set(shown.map((f) => f.normalizedFilePath)).size);
    if (!args.json) {
      process.stdout.write(`\n  PR risk: ${risk.level.toUpperCase()} (${risk.score})\n`);
      for (const reason of risk.reasons) process.stdout.write(`    · ${reason}\n`);
      process.stdout.write("\n");
    }
  }

  await printHistorySecrets(args, dir);
  warnStoppedEarly(args, report.project);

  // In an interactive terminal, point the user at the agent-fix flow.
  if (!args.json && !args.scoreOnly && process.stdout.isTTY && shown.length > 0) {
    process.stderr.write("  → Fix these with an AI agent:  node-doctor fix\n\n");
  }

  return blockingExit(gated, args.blocking);
};

const runWatch = async (args: ParsedArgs, version: string): Promise<number> => {
  const dir = resolve(args.positionals[0] ?? ".");
  // Force the content-hash cache on so re-scans only re-analyze changed files.
  const watchArgs: ParsedArgs = { ...args, cache: true, watch: false };

  await runScan(watchArgs, version);
  process.stderr.write("\nnode-doctor: watching for changes — Ctrl-C to stop.\n");

  const { watch } = await import("node:fs");
  let timer: ReturnType<typeof setTimeout> | null = null;
  const rescan = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      process.stderr.write("\n─── re-scan ───\n");
      void runScan(watchArgs, version).catch(() => {});
    }, 200);
  };
  try {
    watch(dir, { recursive: true }, (_event, filename) => {
      if (filename && SOURCE_EXT.test(String(filename))) rescan();
    });
  } catch {
    process.stderr.write("node-doctor: recursive watch is not supported here; watch mode unavailable.\n");
    return 0;
  }
  // Runs until interrupted.
  return new Promise<number>(() => {});
};

/** A report from `--json-out`. That of a workspace holds one report per package, and is read as one. */
const readSavedReport = async (path: string): Promise<ScanReport> => {
  const report = JSON.parse(await readFile(resolve(path), "utf8")) as unknown;
  return isWorkspaceReport(report) ? flattenWorkspace(report) : (report as ScanReport);
};

const runDelta = async (args: ParsedArgs): Promise<number> => {
  if (!args.baseline || !args.current) {
    process.stderr.write("node-doctor delta: --baseline and --current are required\n");
    return 2;
  }
  let baseline: ScanReport;
  let current: ScanReport;
  try {
    baseline = await readSavedReport(args.baseline);
    current = await readSavedReport(args.current);
  } catch (err) {
    process.stderr.write(`node-doctor delta: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  const { introduced, resolved } = computeDelta(baseline, current);
  if (args.mdOut) {
    await writeReport(
      resolve(args.mdOut),
      renderDeltaMarkdown(introduced, resolved, { headScore: current.score ? { score: current.score.score, label: current.score.label } : undefined }),
    );
  }
  // Computed before the emit: a second top-level write would make `--json` output
  // unparseable, and `jq` exits 0 on two documents, so the CI gate reads garbage.
  const risk = args.risk
    ? scorePrRisk(introduced, new Set(introduced.map((f) => f.normalizedFilePath)).size)
    : undefined;

  if (args.json) {
    process.stdout.write(JSON.stringify(risk ? { introduced, resolved, risk } : { introduced, resolved }, null, 2) + "\n");
  } else {
    process.stdout.write(
      renderDelta(introduced, resolved, { color: useColor(args), hyperlinks: supportsHyperlinks(args) }) + "\n",
    );
    if (risk) {
      process.stdout.write(`\n  PR risk: ${risk.level.toUpperCase()} (${risk.score})\n`);
      for (const reason of risk.reasons) process.stdout.write(`    · ${reason}\n`);
      process.stdout.write("\n");
    }
  }
  return deltaHasBlocking(introduced, args.blocking) ? 1 : 0;
};

const runGitHook = async (args: ParsedArgs): Promise<number> => {
  const cwd = resolve(args.positionals[0] ?? ".");
  try {
    const result = await installGitHook({ cwd, hook: args.gitHookKind });
    process.stdout.write(`  ✓ ${result.action} ${result.hook} hook → ${result.path}\n`);
    process.stderr.write(
      result.hook === "pre-push"
        ? "  It runs `node-doctor --blocking error` over the whole project (advisory — never blocks the push).\n"
        : "  It runs `node-doctor --staged --blocking warning` (advisory — never blocks the commit).\n",
    );
    return 0;
  } catch (err) {
    process.stderr.write(`node-doctor install --git-hook: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
};

const runCi = async (args: ParsedArgs): Promise<number> => {
  // `ci install` is the documented spelling, and the verb is documentary — but
  // it was being read as the TARGET DIRECTORY, so the documented command wrote
  // the workflow to ./install/.github/workflows/, reported success, and left a
  // file GitHub never reads. Drop the verb before resolving the directory.
  const positional = args.positionals[0] === "install" ? args.positionals[1] : args.positionals[0];
  const cwd = resolve(positional ?? ".");
  const result = await installCiWorkflow(cwd);
  if (result.action === "skipped") {
    process.stderr.write(`node-doctor ci: ${result.path} already exists — leaving it untouched.\n`);
    return 1;
  }
  process.stdout.write(`  ✓ wrote ${result.path}\n`);
  process.stderr.write("  It runs the baseline delta on every PR and reports only introduced findings.\n");
  return 0;
};

const runAgentHooks = async (args: ParsedArgs): Promise<number> => {
  const cwd = resolve(args.positionals[0] ?? ".");
  const { written } = await installAgentHooks(cwd);
  for (const w of written) process.stdout.write(`  ✓ ${w}\n`);
  process.stderr.write("  Post-edit hooks installed — the agent gets node.doctor feedback as it edits.\n");
  return 0;
};

const runPackageScript = async (args: ParsedArgs): Promise<number> => {
  const cwd = resolve(args.positionals[0] ?? ".");
  try {
    const r = await installPackageScript({ cwd });
    process.stdout.write(
      r.scriptAdded
        ? `  ✓ added "${r.scriptName}": "node-doctor" to ${r.packageJson}\n`
        : `  · "${r.scriptName}" script already present in ${r.packageJson}\n`,
    );
    return 0;
  } catch (err) {
    process.stderr.write(`node-doctor install --package-script: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
};

const runInstall = async (args: ParsedArgs): Promise<number> => {
  if (args.gitHook) return await runGitHook(args);
  if (args.agentHooks) return await runAgentHooks(args);
  if (args.packageScript) return await runPackageScript(args);

  const targetDir = resolve(args.positionals[0] ?? ".");
  const skill: SkillName = args.skill === "improve-node" ? "improve-node" : "node-doctor";

  // Resolve clients: explicit --client wins; "all" forces every known client;
  // otherwise default to the clients detected in this project/machine, else all.
  let client: string | undefined = args.client;
  let clients: string[] | undefined;
  if (client === "all") {
    client = undefined;
  } else if (!client) {
    const detected = detectInstalledClients(targetDir).map((c) => c.id);
    if (detected.length > 0) clients = detected;
  }

  let result;
  try {
    result = await installSkill({ client, clients, skill, targetDir });
  } catch (err) {
    process.stderr.write(`node-doctor install: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  if (result.written.length === 0) {
    process.stderr.write(
      `node-doctor install: no known client path was writable.\n` +
        `Known clients: ${[...CLIENTS.keys()].join(", ")}\n`,
    );
    return 2;
  }
  for (const w of result.written) process.stdout.write(`  ✓ installed ${skill} skill → ${w}\n`);
  // Remember the resolved client selection to pre-fill next time (never read by a scan).
  await rememberClients(client ? [client] : (clients ?? [...CLIENTS.keys()]));
  return 0;
};

const runDeslopCommand = async (args: ParsedArgs): Promise<number> => {
  const dir = resolve(args.positionals[0] ?? ".");
  const result = await runDeslop(dir);
  if (args.jsonOut) await writeReport(resolve(args.jsonOut), JSON.stringify(result, null, 2) + "\n");
  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(renderDeslop(result, { color: useColor(args) }) + "\n");
  }
  const total =
    result.unusedFiles.length +
    result.unusedExports.length +
    result.unusedDependencies.length +
    result.undeclaredDependencies.length;
  // deslop is informational by default; only `--blocking warning` makes it fail.
  return args.blocking === "warning" && total > 0 ? 1 : 0;
};

const CONFIG_TEMPLATE = `// node-doctor.config.js — see https://github.com/DhiravPatel/node_doctor
export default {
  // Override a diagnostic's severity, or turn it off entirely.
  diagnostics: {
    // "no-query-in-loop": "off",
    // "require-fetch-timeout": "error", // upgrade a warning to an error
    // "prefer-node-protocol-imports": "warn", // enable an opt-in diagnostic
  },

  // Disable whole diagnostic families (see \`node-doctor diagnostics\` for tags).
  ignoreTags: [
    // "maintainability",
  ],

  // Skip paths (in addition to the built-in node_modules/dist/build/... ignores).
  ignore: [
    // "**/legacy/**",
    // "**/*.generated.ts",
  ],

  // Default exit policy: "error" | "warning" | "none".
  blocking: "error",
};
`;

const runExplain = async (args: ParsedArgs): Promise<number> => {
  const target = args.positionals[0];
  if (!target) {
    process.stderr.write("usage: node-doctor explain <diagnostic-id> | <file>:<line>\n");
    return 2;
  }

  const bareId = target.replace(/^node-doctor\//, "");
  const fileLine = /^(.+):(\d+)$/.exec(target);

  // file:line mode (unless it is actually a known diagnostic id).
  if (fileLine && !DIAGNOSTICS_BY_ID.has(bareId)) {
    const file = resolve(fileLine[1]!);
    const line = Number(fileLine[2]);
    const project = await discoverProject(dirname(file));
    const caps = project.capabilities;
    let src: string;
    try {
      src = await readFile(file, "utf8");
    } catch {
      process.stderr.write(`node-doctor explain: cannot read ${file}\n`);
      return 2;
    }
    const active = DIAGNOSTICS.filter((r) => shouldEnableDiagnostic(r, caps) && (r.scope ?? "file") === "file");
    const { findings } = lintSource({ filePath: file, sourceText: src, diagnostics: active, capabilities: caps });
    const here = findings.filter((d) => d.line === line);

    if (here.length === 0) {
      process.stdout.write(`No findings on ${fileLine[1]}:${line}.\n`);
      process.stdout.write(`${active.length} file-scope diagnostics were active for this project (${[...caps].sort().join(" ")}).\n`);
      process.stdout.write(`A clean line means "no detected defect", never "correct" — reason about the cross-file cases yourself.\n`);
      return 0;
    }
    const repoUrl = await readRepoUrl();
    for (const d of here) {
      process.stdout.write(`\n${d.severity === "error" ? "✖" : "⚠"} node-doctor/${d.diagnostic}  (${d.category})\n`);
      process.stdout.write(`  ${d.title}\n`);
      const frame = renderCodeFrame({ sourceText: src, line: d.line, column: d.column, indent: "  " });
      if (frame) process.stdout.write(frame + "\n");
      process.stdout.write(`  Why it fired here: ${d.message}\n`);
      process.stdout.write(`  Fix: ${d.recommendation}\n`);
      const issueUrl = buildIssueUrl(d, repoUrl);
      if (issueUrl) process.stdout.write(`  False positive? Report it: ${issueUrl}\n`);
    }
    process.stdout.write("\n");
    return 0;
  }

  // diagnostic-id mode. Text (Phase C) diagnostics are not in the codegen
  // registry, but a report tells the reader to run `explain <id>` on whatever it
  // printed — answering "unknown diagnostic" for a finding we just emitted is a
  // dead end at exactly the moment someone is trying to understand a result.
  const diagnostic =
    DIAGNOSTICS_BY_ID.get(bareId) ?? ALL_TEXT_DIAGNOSTICS.find((d) => d.id === bareId);
  if (!diagnostic) {
    process.stderr.write(`node-doctor explain: unknown diagnostic "${target}". Run \`node-doctor diagnostics\` for the catalog.\n`);
    return 2;
  }
  const gate = [
    diagnostic.requires?.length ? `requires ${diagnostic.requires.join(", ")}` : "",
    diagnostic.requiresAny?.length ? `requires one of ${diagnostic.requiresAny.join(", ")}` : "",
    diagnostic.disabledWhen?.length ? `off on ${diagnostic.disabledWhen.join(", ")}` : "",
    "scope" in diagnostic && diagnostic.scope === "project" ? "project-scope (cross-file)" : "",
    "files" in diagnostic ? "text-scan (whole file, not source)" : "",
    diagnostic.defaultEnabled === false ? "opt-in" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  process.stdout.write(`\nnode-doctor/${diagnostic.id}\n`);
  process.stdout.write(`${diagnostic.title}\n`);
  process.stdout.write(`${diagnostic.category} · ${diagnostic.severity}${gate ? ` · ${gate}` : ""}\n`);
  process.stdout.write(`tags: ${(diagnostic.tags ?? []).join(", ") || "—"}\n\n`);
  process.stdout.write(`Fix: ${diagnostic.recommendation}\n\n`);
  return 0;
};

const runInit = async (args: ParsedArgs): Promise<number> => {
  const dir = resolve(args.positionals[0] ?? ".");
  const target = join(dir, "node-doctor.config.js");
  try {
    await readFile(target, "utf8");
    process.stderr.write(`node-doctor init: ${target} already exists — leaving it untouched.\n`);
    return 1;
  } catch {
    /* does not exist — create it */
  }
  await writeInside(dir, target, CONFIG_TEMPLATE);
  process.stdout.write(`  ✓ wrote ${target}\n`);
  return 0;
};

/** §50 — write a conventions file derived from the project's own detected stack. */
const runConventions = async (args: ParsedArgs): Promise<number> => {
  const dir = resolve(args.positionals[0] ?? ".");
  const targets = args.projectFilter.length > 0 ? args.projectFilter : undefined;
  const { written, skipped } = await writeConventions({
    rootDirectory: dir,
    targets,
    overwrite: args.overwrite,
  });
  for (const w of written) process.stdout.write(`  ✓ wrote ${w}\n`);
  for (const s of skipped) process.stdout.write(`  · exists, left alone: ${s}  (--overwrite to replace)\n`);
  if (written.length === 0 && skipped.length === 0) {
    process.stderr.write(
      `node-doctor conventions: no target matched. Known: ${CONVENTION_TARGETS.map((t) => t.id).join(", ")}\n`,
    );
    return 2;
  }
  return 0;
};

/** §87 — baseline ratchet: lock today's debt, fail only on new, tighten on improvement. */
const runRatchet = async (args: ParsedArgs, version: string): Promise<number> => {
  const sub = args.positionals[0] ?? "check";
  if (sub !== "init" && sub !== "check") {
    process.stderr.write(`node-doctor ratchet: unknown subcommand "${sub}". Use: init | check\n`);
    return 2;
  }
  const { dir, config } = await resolveScanTarget({ ...args, positionals: args.positionals.slice(1) });
  const ratchetPath = join(dir, RATCHET_FILENAME);
  const report = await scanProject({
    rootDirectory: dir,
    config,
    ignoredTags: new Set(args.ignoreTags),
    cache: args.cache,
    parallel: args.parallel,
    secrets: args.secrets,
  });

  if (sub === "init") {
    // Re-baselining replaces the ACCEPTED SET, but what this project has already
    // fixed is independent knowledge (§161) — dropping it would silently disarm
    // regression detection on every future run.
    const existing = await readRatchet(ratchetPath);
    const ratchet = buildRatchet(report, existing?.resolvedHistory ?? []);
    await writeRatchet(ratchetPath, ratchet);
    process.stdout.write(
      `  ✓ ratchet set at ${report.score.score}/100 with ${ratchet.accepted.length} accepted finding(s)\n` +
        `    ${ratchetPath}\n` +
        `    New findings will now fail; the accepted set can only shrink.\n`,
    );
    return 0;
  }

  const ratchet = await readRatchet(ratchetPath);
  if (!ratchet) {
    process.stderr.write(
      `node-doctor ratchet: no ratchet at ${ratchetPath}. Run \`node-doctor ratchet init\` first.\n`,
    );
    return 2;
  }
  // The CLI owns the clock (§161): the comparison itself stays pure, and the
  // date is what makes a regression message actionable ("fixed on 2026-03-11").
  const cmp = compareToRatchet(report, ratchet, { now: new Date().toISOString().slice(0, 10) });

  if (args.json) {
    process.stdout.write(
      (args.jsonCompact ? JSON.stringify(cmp) : JSON.stringify(cmp, null, 2)) + "\n",
    );
  } else {
    const p = useColor(args);
    process.stdout.write(
      `\n  Ratchet: ${cmp.passed ? "PASS" : "FAIL"}  ·  score ${cmp.scoreComparable ? `${ratchet.score} → ${report.score.score} (${cmp.scoreDelta >= 0 ? "+" : ""}${cmp.scoreDelta})` : `${report.score.score}`}\n` +
        (cmp.scoreComparable
          ? ""
          : "  ○ The score formula changed since this ratchet was set, so only new findings are judged.\n    Run `node-doctor ratchet init` to pin a new score floor.\n"),
    );
    if (cmp.resolved > 0) process.stdout.write(`  ✓ ${cmp.resolved} accepted finding(s) resolved\n`);
    if (cmp.resolved > 0 && !cmp.recordedResolutions) {
      process.stdout.write(
        "  ○ Not recorded as fixed: this scan ran a different ruleset or did not complete,\n" +
          "    so a finding being absent is not proof it was fixed.\n",
      );
    }
    if (cmp.regressed.length > 0) {
      process.stdout.write(
        `  ⟲ ${cmp.regressed.length} finding(s) REGRESSED — previously fixed, and back:\n`,
      );
      for (const r of cmp.regressed) {
        const when = r.previouslyResolvedAt ? ` (fixed ${r.previouslyResolvedAt})` : "";
        process.stdout.write(
          `      ${r.finding.diagnostic} · ${r.finding.normalizedFilePath ?? ""}:${r.finding.line}${when}\n`,
        );
      }
    }
    if (cmp.introduced.length > 0) {
      process.stdout.write(`  ✖ ${cmp.introduced.length} NEW finding(s) beyond the accepted baseline:\n`);
      process.stdout.write(
        renderReport({ ...report, findings: cmp.introduced }, { verbose: args.verbose, color: p, version }) + "\n",
      );
    } else if (!cmp.passed) {
      // The score-only regression case — say so, or the FAIL looks unexplained.
      process.stdout.write(
        `  ✖ No new findings, but the score fell below the ratchet floor (${ratchet.score}).\n`,
      );
    }
    process.stdout.write("\n");
  }

  if (cmp.tightened) {
    await writeRatchet(ratchetPath, cmp.tightened);
    process.stderr.write(`  ↓ ratchet tightened to ${cmp.tightened.score}/100 (${cmp.tightened.accepted.length} accepted)\n`);
  }
  return cmp.passed ? 0 : 1;
};

/**
 * §70/§78 — the attack-surface map and API breaking-change diff. Enumerates every
 * route with its guard chain; with --baseline it diffs against a saved surface.
 */
/**
 * §121 — exploitability proof: every source→sink attack path in the project.
 */
const runPaths = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const graph = await buildImpactGraph(dir, { config, parallel: args.parallel });
  const paths = await collectAttackPaths(graph, dir);
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(paths) : JSON.stringify(paths, null, 2)) + "\n");
    return 0;
  }
  process.stdout.write(renderAttackPaths(paths, { color: useColor(args) }));
  // Exit 1 when an exploitable path exists and CI is gating — a proven-reachable
  // injection is exactly what should fail a build.
  return paths.length > 0 && args.blocking !== "none" ? 1 : 0;
};

/**
 * §120 — blast radius of a change. Reuses `resolveOnly` so the same
 * `--diff`/`--staged`/`--only`/`--changed-files-from` plumbing every other scoped
 * command uses names the changed files; explicit positional paths also work.
 */
const runImpact = async (args: ParsedArgs): Promise<number> => {
  // Unlike `scan`, every positional here is a CHANGED FILE, not the scan root —
  // so the project is always analyzed from the working directory (honoring a
  // config `rootDir` redirect), and positionals feed the changed set.
  const loaded = await loadConfigWithSource(resolve("."), args.config ? resolve(args.config) : undefined);
  const dir = redirectedRoot(loaded, args.config !== undefined) ?? resolve(".");
  const config = loaded.config;

  // Changed files: a diff scope, or explicit positional paths/globs.
  let changed = (await resolveOnly(args, dir, config)) ?? [];
  if (args.positionals.length > 0) {
    const fg = (await import("fast-glob")).default;
    for (const p of args.positionals) {
      const matched = await fg([p], { cwd: dir, absolute: true, dot: false, followSymbolicLinks: false, suppressErrors: true });
      changed.push(...matched.filter((f) => SOURCE_EXT.test(f)));
    }
    changed = [...new Set(changed)];
  }
  if (changed.length === 0) {
    process.stderr.write(
      "node-doctor impact: name the changed files — a path, a glob, or a diff scope\n" +
        "  e.g. `node-doctor impact src/db/pool.ts`, `node-doctor impact --diff main`, or `--staged`.\n",
    );
    return 2;
  }

  const graph = await buildImpactGraph(dir, { config, parallel: args.parallel });
  const report = computeImpact(graph, changed);

  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
    return 0;
  }
  process.stdout.write(renderImpact(report, { color: useColor(args) }));
  return 0;
};

/**
 * §158 — agent context hygiene. Reports on-disk files an AI agent must never read
 * (secrets, keys, credentials, dumps) and which are not yet fenced off; `--write`
 * generates the ignore artifacts that keep them out. Exits 1 when files are
 * exposed and CI is gating — a live secret an agent can read is a real risk.
 */
const runContext = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const report = await scanAgentContext(dir, { config });

  if (args.write) {
    const { written, unchanged } = await applyContextHygiene(dir, report);
    for (const w of written) process.stdout.write(`  ✓ wrote ${w}\n`);
    for (const u of unchanged) process.stdout.write(`  · unchanged ${u}\n`);
    if (written.length === 0 && unchanged.length === 0) {
      process.stdout.write("  ✓ No sensitive files found — nothing to fence off.\n");
    }
    return 0;
  }

  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
    return 0;
  }

  process.stdout.write(renderContextHygiene(report, { color: useColor(args) }));
  return report.exposed.length > 0 && args.blocking !== "none" ? 1 : 0;
};

const runSurface = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const fg = (await import("fast-glob")).default;
  const files = (
    await fg([SOURCE_GLOB], {
      cwd: dir,
      ignore: [...BUILTIN_IGNORES, ...(config.ignore ?? [])],
      absolute: true,
      followSymbolicLinks: false, suppressErrors: true,
    })
  ).sort();

  const routes: RouteEntry[] = [];
  for (const file of files) {
    let src: string;
    try {
      src = await readFile(file, "utf8");
    } catch {
      continue;
    }
    // Cheap pre-filter: no route verb in the text, no need to parse. The `@`
    // alternative is not decoration — NestJS registers with DECORATORS
    // (`@Get(":id")`), which have no dot, so a dot-only filter skipped every
    // Nest controller before it was ever parsed and the surface reported zero
    // routes for the whole framework. `resource` is AdonisJS's expansion form.
    if (!/[.@](get|post|put|patch|delete|del|options|head|all|route|resource)\s*\(/i.test(src)) continue;
    const parsed = parseSource(file, src);
    if (parsed.parseFailed) continue;
    attachParents(parsed.program);
    routes.push(
      ...extractRoutes(parsed.program, relative(dir, file).split(sep).join("/"), createLocator(src)),
    );
  }
  const surface = buildApiSurface(routes);

  // --baseline <file>: diff instead of listing (§78).
  if (args.baseline) {
    let baselineRoutes: RouteEntry[];
    try {
      const raw = JSON.parse(await readFile(resolve(args.baseline), "utf8")) as { routes?: RouteEntry[] };
      baselineRoutes = raw.routes ?? [];
    } catch (err) {
      process.stderr.write(`node-doctor surface: cannot read baseline — ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
    const changes = diffApiSurface(baselineRoutes, surface.routes);
    const breaking = changes.filter((c) => c.breaking);
    if (args.json) {
      process.stdout.write((args.jsonCompact ? JSON.stringify({ changes }) : JSON.stringify({ changes }, null, 2)) + "\n");
    } else if (changes.length === 0) {
      process.stdout.write("\n  ✓ No API changes.\n\n");
    } else {
      process.stdout.write("\n");
      for (const c of changes) {
        process.stdout.write(`  ${c.breaking ? "✖ BREAKING" : "·         "}  ${c.route}  — ${c.detail}\n`);
      }
      process.stdout.write(`\n  ${breaking.length} breaking, ${changes.length - breaking.length} other.\n\n`);
    }
    return breaking.length > 0 && args.blocking !== "none" ? 1 : 0;
  }

  if (args.jsonOut) {
    await writeReport(resolve(args.jsonOut), JSON.stringify(surface, null, 2) + "\n");
  }
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(surface) : JSON.stringify(surface, null, 2)) + "\n");
    return 0;
  }

  const p = useColor(args);
  process.stdout.write(`\n  Attack surface — ${surface.routes.length} route(s), ${surface.unauthenticated.length} unauthenticated\n\n`);
  for (const r of surface.routes) {
    const mark = r.authenticated ? "🔒" : "🌐";
    process.stdout.write(
      `  ${mark} ${r.method.padEnd(7)}${r.path.padEnd(34)} ${r.middleware.join(" → ")}\n` +
        `       ${r.normalizedFilePath}:${r.line}\n`,
    );
  }
  if (surface.unauthenticated.length > 0) {
    process.stdout.write(
      `\n  ⚠ ${surface.unauthenticated.length} route(s) have no recognizable auth guard — confirm each is intentionally public.\n`,
    );
  }
  process.stdout.write("\n");
  void p;
  return 0;
};

/** §67 — emit a CycloneDX or SPDX SBOM for the dependency tree (offline). */
const runSbom = async (args: ParsedArgs): Promise<number> => {
  const dir = resolve(args.positionals[0] ?? ".");
  const format = args.framework === "spdx" ? "spdx" : "cyclonedx";
  try {
    const doc = await buildSbom(dir, { format });
    if (args.jsonOut) await writeReport(resolve(args.jsonOut), doc + "\n");
    else process.stdout.write(doc + "\n");
    return 0;
  } catch (err) {
    process.stderr.write(`node-doctor sbom: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
};

/** §85 — how far this codebase is from current practice, tracked separately from health. */
const runModernize = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const report = await scanProject({ rootDirectory: dir, config, parallel: args.parallel, secrets: false });

  // A workspace root's own manifest usually declares no `engines`, so scoring from
  // it alone reports "no engines.node declared" and silently drops the 25-point EOL
  // penalty even when every member targets an end-of-life Node. Take the OLDEST
  // major any member declares — that is the one the whole tree has to run on.
  let capabilities = report.project.capabilities;
  if (await isWorkspaceRoot(dir)) {
    const members = await discoverWorkspaces(dir);
    const selected = args.projectFilter.length > 0
      ? members.filter((m) => args.projectFilter.some((sel) => m.endsWith(sel) || basename(m) === sel))
      : members;
    const majors: number[] = [];
    for (const member of selected) {
      const caps = (await discoverProject(member)).capabilities;
      for (const c of caps) if (c.startsWith("node:")) majors.push(Number(c.slice(5)));
    }
    const oldest = majors.filter(Number.isFinite).sort((a, b) => a - b)[0];
    if (oldest !== undefined) {
      capabilities = [...capabilities.filter((c) => !c.startsWith("node:")), `node:${oldest}`];
    }
  }

  const mod = buildModernizationReport(report.findings, capabilities, report.project.totalLines, report.project.complete && report.project.parseFailures.length === 0);
  // Honest coverage: a parse failure is a gap, never a silent "current" (§5.6).
  const unparsed = report.project.parseFailures.length;
  if (args.json) {
    const out = { ...mod, parseFailures: unparsed, complete: report.project.complete };
    process.stdout.write((args.jsonCompact ? JSON.stringify(out) : JSON.stringify(out, null, 2)) + "\n");
    return 0;
  }
  process.stdout.write(`\n  Modernization: ${mod.score}/100 (${mod.label})\n\n`);
  for (const s of mod.signals) process.stdout.write(`    ${String(s.count).padStart(3)} × ${s.title}  (${s.diagnostic})\n`);
  if (mod.signals.length > 0) process.stdout.write("\n");
  for (const n of mod.notes) process.stdout.write(`    · ${n}\n`);
  if (unparsed > 0) {
    process.stdout.write(`    ⚠ ${unparsed} file(s) could not be parsed — this score is incomplete.\n`);
  }
  process.stdout.write("\n");
  return 0;
};

/**
 * §151 — the Observability Coverage Score: the observability equivalent of test
 * coverage, computed per route ("could you debug this at 3am?"). Informational,
 * like `modernize`/`impact` — it never gates a build.
 */
const runObservability = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const report = await buildObservabilityReport(dir, { config });

  if (args.jsonOut) {
    await writeReport(
      resolve(args.jsonOut),
      (args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n",
    );
  }
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
    return 0;
  }
  process.stdout.write(renderObservability(report, { color: useColor(args) }));
  return 0;
};

/**
 * §143 — the Data Access Map & Route → Entity Lineage: the matrix of which routes
 * touch which database entities (tables/models) and how (read/write/delete),
 * derived from the call graph + ORM detection. Informational — it never gates a
 * build.
 */
const runDataMap = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const map = await buildDataAccessMap(dir, { config });

  if (args.jsonOut) {
    await writeReport(
      resolve(args.jsonOut),
      (args.jsonCompact ? JSON.stringify(map) : JSON.stringify(map, null, 2)) + "\n",
    );
  }
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(map) : JSON.stringify(map, null, 2)) + "\n");
    return 0;
  }
  process.stdout.write(renderDataMap(map, { color: useColor(args) }));
  return 0;
};

const runSchemaDrift = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const report = await buildSchemaDriftReport(dir, { config });

  if (args.jsonOut) {
    await writeReport(
      resolve(args.jsonOut),
      (args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n",
    );
  }
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
    return report.drift.length > 0 ? 1 : 0;
  }
  process.stdout.write(renderSchemaDrift(report, { color: useColor(args) }));
  // Drift is a latent runtime error — surface it in the exit code; dead models are advisory.
  return report.drift.length > 0 ? 1 : 0;
};

const runQueues = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const report = await buildQueueTopology(dir, { config });

  if (args.jsonOut) {
    await writeReport(
      resolve(args.jsonOut),
      (args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n",
    );
  }
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
    return 0;
  }
  process.stdout.write(renderQueueTopology(report, { color: useColor(args) }));
  return 0;
};

const runSemver = async (args: ParsedArgs): Promise<number> => {
  const { dir } = await resolveScanTarget(args);

  // --baseline <file>: snapshot on first run, diff + lint after.
  let baseline: ApiSemverReport | undefined;
  let baselineMissing = false;
  if (args.baseline) {
    try {
      baseline = JSON.parse(await readFile(resolve(args.baseline), "utf8")) as ApiSemverReport;
    } catch {
      baselineMissing = true;
    }
  }

  const report = await buildApiSemverReport(dir, { baseline });

  if (args.baseline && baselineMissing) {
    await writeReport(resolve(args.baseline), JSON.stringify(report, null, 2) + "\n");
    process.stdout.write(
      `node-doctor semver: baseline written to ${args.baseline} (${report.packages.length} package(s)). ` +
        "Re-run after changes to lint version bumps.\n",
    );
    return 0;
  }

  if (args.jsonOut) {
    await writeReport(
      resolve(args.jsonOut),
      (args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n",
    );
  }
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
    return report.summary.breaking > 0 ? 1 : 0;
  }
  process.stdout.write(renderApiSemver(report, { color: useColor(args) }));
  return report.summary.breaking > 0 ? 1 : 0;
};

const runOpenApi = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const result = await buildOpenApiDocument(dir, { config });
  const json = args.jsonCompact
    ? JSON.stringify(result.document)
    : JSON.stringify(result.document, null, 2);

  // The spec IS the artifact: with `--json-out <f>` it is written there and the
  // terminal gets a coverage summary; otherwise it goes to stdout to be piped.
  if (args.jsonOut) {
    await writeReport(resolve(args.jsonOut), json + "\n");
    process.stdout.write(renderOpenApi(result, { color: useColor(args), writtenTo: args.jsonOut }));
    return 0;
  }
  process.stdout.write(json + "\n");
  return 0;
};

const runArchitecture = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const report = await buildArchitectureReport(dir, { config });

  if (args.jsonOut) {
    await writeReport(
      resolve(args.jsonOut),
      (args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n",
    );
  }
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else {
    process.stdout.write(renderArchitecture(report, { color: useColor(args) }));
  }
  // A cycle is a runtime hazard, not a style opinion — it fails the run.
  return report.summary.cycles > 0 ? 1 : 0;
};

const runChurn = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const churn = await buildChurnReport(dir);

  // Findings are re-ranked, never filtered: churn changes the ORDER risk is
  // presented in, and can never add or remove a claim (§160).
  const report = await scanProject({
    rootDirectory: dir,
    config,
    ignoredTags: new Set(args.ignoreTags),
    cache: args.cache,
    parallel: args.parallel,
    secrets: args.secrets,
  });
  const ranked = weightByChurn(report.findings, churn);

  if (args.json) {
    const payload = {
      ...churn,
      rankedFindings: ranked.map((r) => ({ churn: r.churn, finding: r.finding })),
    };
    process.stdout.write((args.jsonCompact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)) + "\n");
    return 0;
  }
  process.stdout.write(renderChurn(churn, ranked, { color: useColor(args) }));
  return 0;
};

const runReview = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget({ ...args, positionals: [] });

  // Same change-set resolution as `impact`: an explicit path list, or a diff
  // scope (--diff <base> / --staged). Reusing it keeps the two commands
  // answering questions about exactly the same set of files.
  let files = (await resolveOnly(args, dir, config)) ?? [];
  if (args.positionals.length > 0) {
    // `computeImpact` keys on ABSOLUTE paths, so positionals are globbed the
    // same way `impact` does it rather than passed through as written.
    const fg = (await import("fast-glob")).default;
    for (const pattern of args.positionals) {
      const matched = await fg([pattern], { cwd: dir, absolute: true, dot: false, followSymbolicLinks: false, suppressErrors: true });
      files.push(...matched.filter((f) => SOURCE_EXT.test(f)));
    }
    files = [...new Set(files)];
  }
  if (files.length === 0) {
    process.stderr.write(
      "node-doctor review: name the changed files — a path, a glob, or a diff scope\n" +
        "  e.g. `node-doctor review src/db/pool.ts`, `node-doctor review --diff main`, or `--staged`.\n",
    );
    return 2;
  }

  const routing = await buildReviewRouting(dir, files, { config });

  if (args.json) {
    process.stdout.write(
      (args.jsonCompact ? JSON.stringify(routing) : JSON.stringify(routing, null, 2)) + "\n",
    );
    return 0;
  }
  process.stdout.write(renderReviewRouting(routing, { color: useColor(args) }));
  return 0;
};

/**
 * §182 — operational readiness. Three passes over the tree, each answering a
 * different question the others cannot: the scan supplies the GAP evidence
 * (which rules fired), observability supplies the per-route checks, and the
 * evidence collector supplies APPLICABILITY (does this project bind a port, does
 * it ship manifests) — which no finding can establish, because a rule that finds
 * nothing and a rule with nothing to look at are indistinguishable from findings
 * alone. That distinction is the whole point of the report, so it is worth the
 * extra pass.
 */
const runReadiness = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);

  // A path that is not a directory would otherwise produce a full page of
  // confident negatives about a repository nobody ever read.
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    process.stderr.write(`node-doctor readiness: "${args.positionals[0] ?? "."}" is not a directory\n`);
    return 2;
  }

  // The dimensions are fed by opt-in diagnostics. Turn them on for this report
  // — but never override an explicit `"off"`: a user who disabled a rule has
  // said something, and the dimension then reports itself as UNPROVEN rather
  // than quietly passing.
  const READINESS_RULES = [
    "require-sigterm-handler",
    "no-liveness-check-with-dependency",
    "no-inverted-timeout-budget",
    "no-infinite-retry-without-backoff",
    "no-retry-amplification",
    "k8s-missing-resource-limits",
  ];
  const diagnostics: Record<string, string> = { ...(config.diagnostics ?? {}) };
  for (const id of READINESS_RULES) diagnostics[id] ??= "warn";
  const readinessConfig = { ...config, diagnostics } as typeof config;

  const selectedRules = new Set<string>();
  const report = await scanProject({
    rootDirectory: dir,
    config: readinessConfig,
    ignoredTags: new Set(args.ignoreTags),
    cache: args.cache,
    parallel: args.parallel,
    // Called once per phase (AST, then whole-tree text) — union them, or the
    // text-only rules would read as "never ran".
    onDiagnosticsSelected: (ids) => {
      for (const id of ids) selectedRules.add(id);
    },
  });

  const [observability, evidence] = await Promise.all([
    buildObservabilityReport(dir, { config }),
    collectReadinessEvidence(dir, { config }),
  ]);

  const out = buildReadinessReport({
    findings: report.findings,
    rulesRun: selectedRules,
    observability,
    evidence,
    complete: report.project.complete,
    parseFailures: report.project.parseFailures.length,
  });

  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(out) : JSON.stringify(out, null, 2)) + "\n");
    return 0;
  }
  process.stdout.write(renderReadiness(out, { color: useColor(args) }));
  // Advisory by design: this rolls up opt-in heuristics, and a heuristic must
  // never fail somebody's build on its own.
  return 0;
};

/**
 * §159 — the shape of the change, not the quality of the code. Emits no
 * `Finding`; a shape is a reason to look, never a claim that something is
 * wrong, and the exit code reflects that.
 */
const runChangeShape = async (args: ParsedArgs): Promise<number> => {
  const { dir } = await resolveScanTarget(args);
  const report = await buildChangeShapeReport(dir, {
    base: args.diff || undefined,
    staged: args.staged,
  });

  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
    return report.available ? 0 : 2;
  }
  process.stdout.write(renderChangeShape(report, { color: useColor(args) }));
  // A diff that could not be read is a tool error; a clean diff is not.
  return report.available ? 0 : 2;
};

/**
 * §181 — locale integrity. Self-gating: a project with no locale files gets a
 * clean empty report rather than an error, because "this project does not
 * translate" is a perfectly good answer.
 */
const runI18n = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  // Without this, a typo'd path asserts "this project does not appear to be
  // translated" about a directory nobody ever read.
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    process.stderr.write(`node-doctor i18n: "${args.positionals[0] ?? "."}" is not a directory\n`);
    return 2;
  }
  const report = await buildI18nReport(dir, { config });

  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else {
    process.stdout.write(renderI18n(report, { color: useColor(args) }));
  }
  // A missing key or a broken placeholder is a user-visible defect and gates.
  // An unused key is housekeeping and does not.
  return report.summary.missing + report.summary.mismatched > 0 ? 1 : 0;
};

/**
 * §83 — what breaks on a Node upgrade, and what the target runtime now ships
 * natively. The "breaks" half is read out of a real scan rather than guessed:
 * only `no-deprecated-node-api` entries whose status is end-of-life count, and
 * that table is verified against Node's own deprecation list.
 */
const runNodeUpgrade = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    process.stderr.write(`node-doctor node-upgrade: "${args.positionals[0] ?? "."}" is not a directory\n`);
    return 2;
  }

  const requested = args.target === undefined ? undefined : Number(args.target);
  if (requested !== undefined && (!Number.isInteger(requested) || requested < 14 || requested > 99)) {
    process.stderr.write(`node-doctor node-upgrade: --target must be a Node major, e.g. ${UPGRADE_TARGETS.join(" / ")}\n`);
    return 2;
  }

  const report = await scanProject({
    rootDirectory: dir,
    config,
    ignoredTags: new Set(args.ignoreTags),
    cache: args.cache,
    parallel: args.parallel,
    secrets: false,
  });

  const out = await buildNodeUpgradeReport(dir, {
    config,
    target: requested,
    findings: report.findings,
  });

  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(out) : JSON.stringify(out, null, 2)) + "\n");
  } else {
    process.stdout.write(renderNodeUpgrade(out, { color: useColor(args) }));
  }
  // A removed API is a real break at the target version; a redundant dependency
  // is an opportunity and never gates.
  return out.breaks.length > 0 ? 1 : 0;
};

/**
 * §69 — what runs at install time, and what did not come from the registry.
 * Reports facts and makes no accusation: a postinstall script is how `esbuild`
 * fetches its binary, and "this package is malicious" is not a claim static
 * analysis can make. Always exits 0.
 */
const runSupplyChain = async (args: ParsedArgs): Promise<number> => {
  const { dir } = await resolveScanTarget(args);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    process.stderr.write(`node-doctor supply-chain: "${args.positionals[0] ?? "."}" is not a directory\n`);
    return 2;
  }
  const report = await buildSupplyChainReport(dir);
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else {
    process.stdout.write(renderSupplyChain(report, { color: useColor(args) }));
  }
  return 0;
};

/**
 * §206 — a member used on a package that the package does not export. In
 * JavaScript that is not a compile error: the import is `undefined` and the
 * failure is a TypeError on the first request that reaches the line.
 */
const runApiCheck = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const report = await buildPackageApiReport(dir, { config });
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else {
    process.stdout.write(renderPackageApi(report, { color: useColor(args) }));
  }
  // A name the package does not export is a runtime TypeError waiting to happen.
  return report.unknownMembers.length > 0 ? 1 : 0;
};

/**
 * §185 — the `exports` map, checked against the files on disk.
 *
 * Exit 1 on any finding: every one of them is an import that throws for a
 * consumer and resolves fine for the author, which is exactly the class of
 * break that ships.
 */
const runExportsCheck = async (args: ParsedArgs): Promise<number> => {
  const { dir, config } = await resolveScanTarget(args);
  const report = await buildExportsCheckReport(dir, { config });
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else {
    process.stdout.write(renderExportsCheck(report, { color: useColor(args) }));
  }
  return report.findings.length > 0 ? 1 : 0;
};

/**
 * §42 — finding blame. Scans first, then blames only the files that carry
 * findings; blaming a whole tree costs minutes for a number nobody reads.
 */
const runBlame = async (args: ParsedArgs): Promise<number> => {
  const { dir } = await resolveScanTarget(args);
  const scan = await scanProject({
    rootDirectory: dir,
    ignoredTags: new Set(args.ignoreTags),
    parallel: args.parallel,
    configPath: args.config ? resolve(args.config) : undefined,
  });
  const report = await buildFindingBlameReport(dir, {
    now: Date.now(),
    findings: scan.findings.map((f) => ({
      diagnostic: f.diagnostic,
      normalizedFilePath: f.normalizedFilePath ?? "",
      line: f.line,
      severity: f.severity,
    })),
  });
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else {
    process.stdout.write(renderFindingBlame(report, { color: useColor(args) }));
  }
  // Age describes findings; it does not add any. Never a gate on its own.
  return 0;
};

/**
 * §104 — why two reports differ. Reads only the two artifacts, so it answers the
 * question offline, after the fact, from whatever CI kept.
 */
const runDrift = async (args: ParsedArgs): Promise<number> => {
  const baselinePath = args.baseline;
  const currentPath = args.current;
  if (!baselinePath || !currentPath) {
    process.stderr.write("node-doctor drift: --baseline <file> and --current <file> are both required\n");
    return 2;
  }
  let baseline: ScanReport;
  let current: ScanReport;
  try {
    baseline = await readSavedReport(baselinePath);
    current = await readSavedReport(currentPath);
  } catch (error) {
    process.stderr.write(`node-doctor drift: ${(error as Error).message}\n`);
    return 2;
  }
  const report = explainDrift(baseline, current);
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else {
    process.stdout.write(renderDrift(report, { color: useColor(args) }));
  }
  // A report about provenance, not a gate. It never fails a build on its own.
  return 0;
};

/**
 * §110 — AI attribution. Scans first so the report can lead with the
 * intersection of findings and AI-assisted lines, which is the whole point;
 * blame then runs only over the files that carry findings.
 */
const runAiAttribution = async (args: ParsedArgs): Promise<number> => {
  const { dir } = await resolveScanTarget(args);
  const scan = await scanProject({
    rootDirectory: dir,
    ignoredTags: new Set(args.ignoreTags),
    parallel: args.parallel,
    configPath: args.config ? resolve(args.config) : undefined,
  });
  const report = await buildAiAttributionReport(dir, {
    findings: scan.findings.map((f) => ({
      diagnostic: f.diagnostic,
      normalizedFilePath: f.normalizedFilePath ?? "",
      line: f.line,
      severity: f.severity,
    })),
  });
  if (args.json) {
    process.stdout.write((args.jsonCompact ? JSON.stringify(report) : JSON.stringify(report, null, 2)) + "\n");
  } else {
    process.stdout.write(renderAiAttribution(report, { color: useColor(args) }));
  }
  // Attribution is a report, not a gate: it describes provenance rather than
  // asserting a defect, so it never fails a build on its own.
  return 0;
};

const runFix = async (args: ParsedArgs, version: string): Promise<number> => {
  const dir = resolve(args.positionals[0] ?? ".");
  const { only } = await resolveScope(args, dir, await loadConfig(dir, args.config ? resolve(args.config) : undefined));
  // The exact scan the verification pass must repeat, so before/after are comparable.
  const scanOptions = {
    rootDirectory: dir,
    ignoredTags: new Set(args.ignoreTags),
    only,
    parallel: args.parallel,
    secrets: args.secrets,
    configPath: args.config ? resolve(args.config) : undefined,
  };
  const report = await scanProject({ ...scanOptions, cache: args.cache });

  // Show the findings first (unless we're only emitting the prompt for piping).
  if (!args.print) {
    process.stdout.write(renderReport(report, { verbose: args.verbose, color: useColor(args), version }) + "\n");
  }

  // Write the full report so the agent can read every finding.
  let reportPath: string | undefined;
  try {
    // A private folder: a fixed name in a shared /tmp could be planted by another user.
    reportPath = join(await mkdtemp(join(tmpdir(), "node-doctor-")), "report.json");
    await writeFile(reportPath, toJson(report) + "\n", { mode: 0o600 });
  } catch {
    reportPath = undefined;
  }

  return runAgentFix(report, {
    agent: args.agent,
    yes: args.yes,
    print: args.print,
    autoApprove: args.autoApprove && !args.review,
    cwd: dir,
    reportPath,
    verify: args.verify,
    // Re-scan with the cache OFF so the verification sees the agent's edits.
    rescan: () => scanProject({ ...scanOptions, cache: false }),
  });
};

/** Commands whose stdout is a protocol, not text. */
const PROTOCOL_COMMANDS = new Set(["mcp", "lsp"]);

export const main = async (argv: string[]): Promise<number> => {
  hardenProcess();
  const release = argv.some((a) => PROTOCOL_COMMANDS.has(a)) ? null : guardTerminal();
  try {
    return await runCommand(argv);
  } finally {
    release?.();
  }
};

const runCommand = async (argv: string[]): Promise<number> => {
  const args = parseArgs(argv);
  const version = await readVersion();

  if (args.version) {
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.errors.length > 0) {
    if (args.json) {
      process.stdout.write(toJsonError(new Error(args.errors.join("; ")), { compact: args.jsonCompact }) + "\n");
    } else {
      for (const e of args.errors) process.stderr.write(`node-doctor: ${e}\n`);
      process.stderr.write(`Run \`node-doctor --help\` for usage.\n`);
    }
    return 2;
  }

  try {
    switch (args.command) {
      case "version":
        process.stdout.write(`node-doctor/${version} ${process.platform}-${process.arch} node-${process.version}\n`);
        return 0;
      case "diagnostics":
        return await runDiagnostics(args);
      case "delta":
        return await runDelta(args);
      case "install":
        return await runInstall(args);
      case "deslop":
        return await runDeslopCommand(args);
      case "explain":
        return await runExplain(args);
      case "init":
        return await runInit(args);
      case "modernize":
        return await runModernize(args);
      case "observability":
        return await runObservability(args);
      case "schema-drift":
        return await runSchemaDrift(args);
      case "queues":
        return await runQueues(args);
      case "semver":
        return await runSemver(args);
      case "openapi":
        return await runOpenApi(args);
      case "architecture":
        return await runArchitecture(args);
      case "churn":
        return await runChurn(args);
      case "api-check":
        return await runApiCheck(args);
      case "exports-check":
        return await runExportsCheck(args);
      case "ai-attribution":
        return await runAiAttribution(args);
      case "drift":
        return await runDrift(args);
      case "blame":
        return await runBlame(args);
      case "supply-chain":
        return await runSupplyChain(args);
      case "node-upgrade":
        return await runNodeUpgrade(args);
      case "i18n":
        return await runI18n(args);
      case "change-shape":
        return await runChangeShape(args);
      case "readiness":
        return await runReadiness(args);
      case "review":
        return await runReview(args);
      case "data-map":
        return await runDataMap(args);
      case "lsp":
        await startLanguageServer();
        return 0;
      case "mcp":
        await startMcpServer();
        return 0;
      case "conventions":
        return await runConventions(args);
      case "sbom":
        return await runSbom(args);
      case "surface":
        return await runSurface(args);
      case "impact":
        return await runImpact(args);
      case "paths":
        return await runPaths(args);
      case "context":
        return await runContext(args);
      case "ratchet":
        return await runRatchet(args, version);
      case "ci":
        return await runCi(args);
      case "fix":
        return await runFix(args, version);
      case "scan":
      default:
        return args.watch ? await runWatch(args, version) : await runScan(args, version);
    }
  } catch (err) {
    // A scope that cannot be built is a usage or repository-state error, and it
    // must STOP the run. Degrading to a full scan was how an unreachable base ref
    // or a shallow clone silently reviewed the whole project and gated a pull
    // request on findings it never touched.
    if (err instanceof ScopeError) {
      if (args.json) process.stdout.write(toJsonError(err, { compact: args.jsonCompact }) + "\n");
      else process.stderr.write(`node-doctor: ${err.message}\n`);
      return 2;
    }
    // A bad scan target is a usage error, not a crash — no stack, just the fact.
    if (err instanceof ScanTargetError) {
      if (args.json) process.stdout.write(toJsonError(err, { compact: args.jsonCompact }) + "\n");
      else process.stderr.write(`node-doctor: ${err.target} is not a directory\n`);
      return 2;
    }
    // In JSON mode, always emit a well-formed error report so CI consumers can parse it.
    if (args.json) {
      process.stdout.write(toJsonError(err, { compact: args.jsonCompact }) + "\n");
    } else {
      process.stderr.write(`node-doctor: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    }
    return 2;
  }
};

// Allow direct execution (`node src/cli/run.ts`) as well as being imported by the
// bin shim. When imported, `process.argv[1]` is the shim, so this stays inert.
const invokedDirectly = (): boolean => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};

if (invokedDirectly()) {
  main(process.argv.slice(2)).then(
    (code) => exitAfterFlush(code),
    (err) => {
      process.stderr.write(`node-doctor: ${err instanceof Error ? err.stack : String(err)}\n`);
      return exitAfterFlush(2);
    },
  );
}
