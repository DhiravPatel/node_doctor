/**
 * Monorepo / npm-workspace support: discover every member package, scan each as
 * its own project (through a bounded concurrency pool), score them separately,
 * and aggregate a worst-of summary. Config is merged additively — a member's
 * config layers over the workspace-root config.
 *
 * What belongs to no member is read by the text rules only and reported as the
 * project "(root)": GitHub workflows can live nowhere else, and the Dockerfile
 * often does. The JavaScript there is build and release scripting, which the rules
 * about a server misjudge.
 *
 * Zero-config: a plain single package has no `workspaces` field, so discovery
 * returns nothing and the caller falls back to a single scan.
 */

import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join, dirname, basename, resolve, relative, sep } from "node:path";
import fg from "fast-glob";
import { scanProject, sortFindings, type PreparedFile, type ScanReport, type ScanProjectOptions } from "./scan.ts";
import { createCheckoutFilter, loadConfig, mergeConfig, type NodeDoctorConfig } from "./config.ts";
import { calculateScore, type ScoreResult } from "./score.ts";
import { mapPool } from "./pool.ts";
import type { ModuleFacts } from "./graph.ts";
import { noticeOnce } from "./notice.ts";
import { readText, isInside } from "./safe-fs.ts";
import { repositoryGlobs } from "./repo-globs.ts";

/** Extract `packages:` globs from a pnpm-workspace.yaml (small, tolerant parser). */
const parsePnpmPackages = (yaml: string): string[] => {
  const unquote = (glob: string): string => glob.trim().replace(/^["']|["']$/g, "");
  const lines = yaml.split("\n").map((line) => line.replace(/#.*$/, ""));

  // `packages: ["apps/*", "libs/*"]`, over one line or several.
  const flow = lines.findIndex((line) => /^packages\s*:\s*\[/.test(line));
  if (flow !== -1) {
    const list = lines.slice(flow).join("\n");
    const end = list.indexOf("]");
    return end === -1 ? [] : list.slice(list.indexOf("[") + 1, end).split(",").map(unquote).filter((glob) => glob !== "");
  }

  const globs: string[] = [];
  let inPackages = false;
  for (const line of lines) {
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      const item = /^\s*-\s*(.+?)\s*$/.exec(line);
      if (item) {
        globs.push(unquote(item[1]!));
      } else if (/^\S/.test(line)) {
        inPackages = false; // dedented to a new top-level key
      }
    }
  }
  return globs;
};

/** The workspace globs declared at `rootDir` (package.json `workspaces` + pnpm). */
export const discoverWorkspaceGlobs = async (rootDir: string): Promise<string[]> => {
  const globs: string[] = [];
  try {
    const pkg = JSON.parse(await readText(join(rootDir, "package.json"))) as {
      workspaces?: string[] | { packages?: string[] };
    };
    const ws = pkg.workspaces;
    if (Array.isArray(ws)) globs.push(...ws.filter((s): s is string => typeof s === "string"));
    else if (ws && Array.isArray(ws.packages)) globs.push(...ws.packages.filter((s): s is string => typeof s === "string"));
  } catch {
    /* no/invalid package.json */
  }
  try {
    globs.push(...parsePnpmPackages(await readText(join(rootDir, "pnpm-workspace.yaml"))));
  } catch {
    /* no pnpm-workspace.yaml */
  }
  return repositoryGlobs([...new Set(globs)], "the workspace list");
};

export const isWorkspaceRoot = async (rootDir: string): Promise<boolean> =>
  (await discoverWorkspaceGlobs(rootDir)).length > 0;

/** `!apps/old` as a glob for everything inside that folder. */
const negatedFolders = (globs: readonly string[]): string[] =>
  globs.filter((g) => g.startsWith("!")).map((g) => `${g.slice(1).replace(/\/+$/, "")}/**`);

/** The real folder behind `path`, still written below `rootDir` when it is in there: git knows its files by that name. */
const throughLinks = (rootDir: string, path: string): string => {
  const target = realpathSync(path);
  return isInside(rootDir, target) ? resolve(rootDir, relative(realpathSync(rootDir), target)) : target;
};

/** Globs, relative to `root`, for the packages that lie below it. Each is scanned on its own. */
const nestedPackages = (root: string, all: readonly string[]): string[] =>
  all
    .map((other) => relative(root, other))
    .filter((path) => path !== "" && path !== ".." && !path.startsWith(`..${sep}`))
    .map((path) => `${fg.escapePath(path.split(sep).join("/"))}/**`);

/** Every member package root (a directory containing package.json), sorted. */
export const discoverWorkspaces = async (rootDir: string): Promise<string[]> => {
  const globs = await discoverWorkspaceGlobs(rootDir);
  if (globs.length === 0) return [];

  const folders = globs.filter((g) => !g.startsWith("!")).map((g) => g.replace(/\/+$/, ""));
  const options = {
    cwd: rootDir,
    absolute: true,
    ignore: ["**/node_modules/**", ...negatedFolders(globs)],
    suppressErrors: true,
    followSymbolicLinks: false,
  };
  const matches = await fg(folders.map((g) => `${g}/package.json`), { ...options, onlyFiles: true });

  // `packages/shared -> ../libs/shared`: npm and pnpm install it, and the pattern above
  // stops at the link. The link itself matches, and is asked for its package.json.
  const entries = await fg(folders, { ...options, onlyFiles: false, objectMode: true });
  const linked = entries
    .filter((e) => e.dirent.isSymbolicLink() && existsSync(join(e.path, "package.json")))
    .map((e) => throughLinks(rootDir, e.path))
    .filter((target) => target !== resolve(rootDir));

  const { keep } = createCheckoutFilter(rootDir);
  const found = matches.map((m) => throughLinks(rootDir, dirname(m)));
  const members = [...new Set([...found, ...linked])].filter((m) => keep(join(m, "package.json"))).sort();
  const outside = members.filter((m) => !isInside(rootDir, m));
  if (outside.length > 0) noticeOnce(`not scanning ${outside.length} workspace member(s) outside ${rootDir}: ${outside.slice(0, 3).join(", ")}. Scan them by path.`);
  return members.filter((m) => !outside.includes(m));
};

const readPackageName = async (dir: string): Promise<string> => {
  try {
    const pkg = JSON.parse(await readText(join(dir, "package.json"))) as { name?: string };
    if (typeof pkg.name === "string" && pkg.name.length > 0) return pkg.name;
  } catch {
    /* fall through */
  }
  return basename(dir);
};

/** The name under which findings outside every package are reported. */
export const ROOT_PROJECT = "(root)";

export interface WorkspaceProjectReport {
  /** The package's name, or `(root)` for the files that belong to no package. */
  name: string;
  packageRoot: string;
  /** Repo-relative, forward-slash root path. */
  normalizedRoot: string;
  report: ScanReport;
}

export interface WorkspaceReport {
  schemaVersion: number;
  multiProject: true;
  rootDirectory: string;
  /** Every package, then `(root)` when something was found outside all of them. */
  projects: WorkspaceProjectReport[];
  /** Worst (lowest) package score — the headline for the whole workspace. `(root)` holds no source lines to score by and is left out. */
  score: ScoreResult;
  worstProject: string | null;
  projectCount: number;
  totalFindings: number;
}

export interface ScanWorkspacesOptions extends Omit<ScanProjectOptions, "rootDirectory"> {
  /** Select member projects by name, basename, or path (repeatable). */
  projectFilter?: string[];
  /** Max projects scanned concurrently (default: 4). */
  projectConcurrency?: number;
}

/** Does a member match one of the --project selectors? */
const matchesFilter = (name: string, normalizedRoot: string, packageRoot: string, rootDir: string, selectors: string[]): boolean =>
  selectors.some((sel) => {
    if (sel === name || sel === basename(packageRoot)) return true;
    if (normalizedRoot === sel.replace(/\/+$/, "")) return true;
    return packageRoot === resolve(rootDir, sel);
  });

/**
 * §96 — cross-package reachability.
 *
 * A member scanned on its own cannot know that `packages/db`'s synchronous read
 * sits on a request path, because the handler that reaches it lives in
 * `apps/api`. This second pass rebuilds the project graph over *every* member's
 * facts, so reachability crosses the package boundary.
 *
 * Two deliberate bounds keep the cost honest:
 *  - Only members that another member imports are re-analyzed. A leaf app gains
 *    nothing — its own handlers were already in its own graph.
 *  - Findings are deduplicated by finding `id` (path + position + rule), so what survives is exactly the
 *    set that needed the cross-package edge to be seen at all.
 *
 * A cross-package finding is attributed to the package that *contains* it, not
 * the one that reaches it: that is the team who has to fix the code.
 */
const addCrossPackageFindings = async (
  projects: WorkspaceProjectReport[],
  allRoots: readonly string[],
  workspacePackages: Map<string, string>,
  factsByRoot: Map<string, ModuleFacts[]>,
  preparedByRoot: ReadonlyMap<string, readonly PreparedFile[]>,
  rootConfig: NodeDoctorConfig,
  options: ScanWorkspacesOptions,
): Promise<void> => {
  if (projects.length < 2) return;

  // Member-level import edges: who imports whom, by package name.
  const importsOf = new Map<string, Set<string>>();
  for (const [ownerRoot, facts] of factsByRoot) {
    const targets = new Set<string>();
    for (const f of facts) {
      for (const imp of f.imports.values()) {
        for (const [name, targetRoot] of workspacePackages) {
          if (targetRoot === ownerRoot) continue;
          if (imp.source === name || imp.source.startsWith(name + "/")) targets.add(targetRoot);
        }
      }
    }
    importsOf.set(ownerRoot, targets);
  }

  const importedRoots = new Set<string>();
  for (const targets of importsOf.values()) for (const t of targets) importedRoots.add(t);
  if (importedRoots.size === 0) return;

  /**
   * Every member that reaches `root` through the member graph. Only these can
   * contribute a handler whose request path ends inside `root`, so widening
   * `external` to the whole monorepo buys nothing and costs a full graph
   * traversal per member — the cost grows with member count independently of
   * tree size.
   */
  const transitiveImportersOf = (root: string): string[] => {
    const found = new Set<string>();
    const queue = [root];
    while (queue.length > 0) {
      const target = queue.shift()!;
      for (const [owner, targets] of importsOf) {
        if (!targets.has(target) || found.has(owner)) continue;
        found.add(owner);
        queue.push(owner);
      }
    }
    found.delete(root);
    return [...found].sort();
  };

  await mapPool([...importedRoots].sort(), options.projectConcurrency ?? 4, async (root) => {
    const project = projects.find((p) => p.packageRoot === root);
    const own = factsByRoot.get(root);
    if (!project || !own || own.length === 0) return;

    // Sorted, not Map order: factsByRoot is populated from a concurrency pool, so
    // its insertion order is scan-completion order — pure I/O timing. That order
    // reaches the graph, and the taint hop trail baked into a message, so leaving
    // it unsorted makes evidenceKey differ run to run and CI report a pre-existing
    // finding as newly introduced.
    const external: ModuleFacts[] = [];
    for (const otherRoot of transitiveImportersOf(root)) {
      external.push(...(factsByRoot.get(otherRoot) ?? []));
    }
    if (external.length === 0) return;

    const projectConfig = await loadConfig(root);
    const report = await scanProject({
      ...options,
      rootDirectory: root,
      config: mergeConfig(rootConfig, projectConfig),
      exclude: nestedPackages(root, allRoots),
      only: own.map((f) => f.filePath).sort(),
      workspacePackages,
      externalModuleFacts: external,
      onModuleFacts: undefined, // facts are already captured; do not re-notify the caller
      // Only a project rule can find more now that the importers are known.
      alreadyChecked: preparedByRoot.get(root),
      // Phase C re-runs nothing new, and a partial file list must never rewrite
      // the member's cache.
      secrets: false,
      cache: false,
    });

    // `id`, not `evidenceKey`: evidenceKey is deliberately position-independent, so
    // two byte-identical boilerplate sites in one package collide and the second is
    // silently dropped. `id` carries normalizedFilePath::line:column, which is the
    // "same site, same rule" test this pass actually wants.
    const seen = new Set(project.report.findings.map((f) => f.id));
    const fresh = report.findings.filter((f) => !seen.has(f.id));
    if (fresh.length === 0) return;

    project.report.findings = sortFindings([...project.report.findings, ...fresh]);
    project.report.score = calculateScore(project.report.findings, {
      totalLines: project.report.project.totalLines,
    });
  });
};

/**
 * What the text rules find in files that belong to no package, or null when that is
 * nothing. A folder the workspace list negates is left out: the project said it is not
 * part of the workspace.
 */
const scanOutsideMembers = async (
  rootDirectory: string,
  config: NodeDoctorConfig,
  allRoots: readonly string[],
  options: ScanWorkspacesOptions,
): Promise<ScanReport | null> => {
  if (options.secrets === false) return null;
  const report = await scanProject({
    ...options,
    rootDirectory,
    config,
    textOnly: true,
    exclude: [...nestedPackages(rootDirectory, allRoots), ...negatedFolders(await discoverWorkspaceGlobs(rootDirectory))],
    onModuleFacts: undefined,
    // It has no source file, and an empty cache folder in the root would help nobody.
    cache: false,
  });
  report.project.name = ROOT_PROJECT;
  // An unfinished scan that found nothing is still worth a line.
  return report.findings.length > 0 || !report.project.complete ? report : null;
};

/**
 * Scan every workspace member (optionally filtered) and aggregate a worst-of
 * report. Each member's config layers over the workspace-root config.
 */
export const scanWorkspaces = async (rootDirectory: string, options: ScanWorkspacesOptions = {}): Promise<WorkspaceReport> => {
  const rootConfig: NodeDoctorConfig = options.config ?? (await loadConfig(rootDirectory, options.configPath));

  const allRoots = await discoverWorkspaces(rootDirectory);
  // Built from every member, not just the selected ones: --project narrows what
  // is scanned, but a selected package must still resolve its siblings by name.
  const workspacePackages = new Map<string, string>();
  for (const root of allRoots) workspacePackages.set(await readPackageName(root), root);

  let roots = allRoots;
  const filtered = options.projectFilter !== undefined && options.projectFilter.length > 0;
  if (filtered) {
    const named = await mapPool(roots, 8, async (r) => ({ r, name: await readPackageName(r) }));
    roots = named
      .filter(({ r, name }) =>
        matchesFilter(name, relative(rootDirectory, r).split(sep).join("/"), r, rootDirectory, options.projectFilter!),
      )
      .map(({ r }) => r);
  }

  // §96 — Phase A facts per member, kept for the cross-package pass below.
  const factsByRoot = new Map<string, ModuleFacts[]>();
  const preparedByRoot = new Map<string, readonly PreparedFile[]>();

  const projects = await mapPool(roots, options.projectConcurrency ?? 4, async (root): Promise<WorkspaceProjectReport> => {
    const projectConfig = await loadConfig(root);
    const report = await scanProject({
      ...options,
      rootDirectory: root,
      config: mergeConfig(rootConfig, projectConfig),
      exclude: nestedPackages(root, allRoots),
      workspacePackages,
      onModuleFacts: (facts, prepared) => {
        factsByRoot.set(root, facts);
        preparedByRoot.set(root, prepared);
      },
    });
    return {
      name: await readPackageName(root),
      packageRoot: root,
      normalizedRoot: relative(rootDirectory, root).split(sep).join("/") || ".",
      report,
    };
  });

  await addCrossPackageFindings(projects, allRoots, workspacePackages, factsByRoot, preparedByRoot, rootConfig, options);

  // Worst-of: the lowest project score is the workspace headline.
  let worst: WorkspaceProjectReport | null = null;
  for (const p of projects) {
    if (!worst || p.report.score.score < worst.report.score.score) worst = p;
  }

  // A root that is itself a member has been scanned already, except for the other members.
  if (!filtered && projects.length > 0 && !allRoots.some((r) => relative(rootDirectory, r) === "")) {
    const outside = await scanOutsideMembers(rootDirectory, rootConfig, allRoots, options);
    if (outside) {
      // Its own score is on the lines of the whole workspace: with none of its own, one
      // Dockerfile would make it 0.
      outside.score = calculateScore(outside.findings, { totalLines: projects.reduce((sum, p) => sum + p.report.project.totalLines, 0) });
      projects.push({ name: ROOT_PROJECT, packageRoot: rootDirectory, normalizedRoot: ".", report: outside });
    }
  }

  const score: ScoreResult = worst ? worst.report.score : calculateScore([], { totalLines: 0 });

  return {
    schemaVersion: projects[0]?.report.schemaVersion ?? 2,
    multiProject: true,
    rootDirectory,
    projects,
    score,
    worstProject: worst ? worst.name : null,
    projectCount: projects.length,
    totalFindings: projects.reduce((sum, p) => sum + p.report.findings.length, 0),
  };
};

/** All findings across every member and the root (for CI gating). */
export const workspaceFindings = (report: WorkspaceReport): ScanReport["findings"] =>
  report.projects.flatMap((p) => p.report.findings);

/** Was this JSON written by a scan of a whole workspace? */
export const isWorkspaceReport = (report: unknown): report is WorkspaceReport =>
  (report as Partial<WorkspaceReport> | null)?.multiProject === true && Array.isArray((report as WorkspaceReport).projects);

const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * The workspace as one report, with every path relative to the workspace root. SARIF,
 * Markdown, HTML, annotations and the baseline delta describe one list of files, and two
 * packages may each have a `Dockerfile`.
 */
export const flattenWorkspace = (workspace: WorkspaceReport): ScanReport => {
  const under = <T extends { normalizedFilePath: string }>(root: string, item: T): T =>
    root === "." ? item : { ...item, normalizedFilePath: `${root}/${item.normalizedFilePath}` };
  const each = <T>(pick: (p: WorkspaceProjectReport) => readonly T[]): T[] => workspace.projects.flatMap((p) => [...pick(p)]);
  const unique = (values: string[]): string[] => [...new Set(values)].sort();

  // `(root)` comes and goes with its findings, so it must not look like a changed ruleset.
  const packages = workspace.projects.filter((p) => p.name !== ROOT_PROJECT).map((p) => p.report);
  const first = packages[0]!;
  const ruleset = unique(packages.flatMap((r) => r.provenance.ruleset ?? []));
  const configs = unique(packages.map((r) => r.provenance.configHash));
  const capabilities = unique(packages.flatMap((r) => r.project.capabilities));
  const thirdPartyFiles = each((p) => (p.report.project.thirdPartyFiles ?? []).map((f) => (p.normalizedRoot === "." ? f : `${p.normalizedRoot}/${f}`)));

  return {
    schemaVersion: workspace.schemaVersion,
    provenance: {
      toolVersion: first.provenance.toolVersion,
      rulesetHash: shortHash(ruleset.join("\n")),
      ruleset,
      configHash: configs.length === 1 ? configs[0]! : shortHash(configs.join("\n")),
      capabilities,
    },
    project: {
      name: `${basename(workspace.rootDirectory)} (${packages.length} packages, worst score)`,
      rootDirectory: workspace.rootDirectory,
      capabilities,
      analyzedFileCount: workspace.projects.reduce((sum, p) => sum + p.report.project.analyzedFileCount, 0),
      totalLines: workspace.projects.reduce((sum, p) => sum + p.report.project.totalLines, 0),
      files: each((p) => (p.report.project.files ?? []).map((f) => under(p.normalizedRoot, f))),
      complete: workspace.projects.every((p) => p.report.project.complete),
      parseFailures: each((p) => p.report.project.parseFailures.map((f) => under(p.normalizedRoot, f))),
      suppressedKeys: unique(each((p) => p.report.project.suppressedKeys ?? [])),
      ...(thirdPartyFiles.length > 0 ? { thirdPartyFiles } : {}),
    },
    diagnosticsRun: Math.max(...packages.map((r) => r.diagnosticsRun)),
    diagnosticsAvailable: first.diagnosticsAvailable,
    findings: sortFindings(
      each((p) => p.report.findings.map((f) => (p.normalizedRoot === "." ? f : { ...under(p.normalizedRoot, f), id: `${p.normalizedRoot}/${f.id}` }))),
    ),
    score: workspace.score,
  };
};
