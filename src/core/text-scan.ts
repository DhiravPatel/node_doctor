/**
 * Whole-tree text scan (Phase C): a second file walk over NON-source files —
 * `.env*`, `*.pem`/`*.key`, YAML/CI configs, Dockerfiles, `*.tfvars`, lockfiles —
 * for committed secrets and misconfigurations that never appear in the ESTree
 * AST. Findings flow through the same `Finding` pipeline and reporters.
 *
 * Two guards keep it precise and cheap: a per-bucket **size cap** (a secret is
 * never in an 8 MB blob) and a **committed-files-only** gate for leaked key
 * material, so a gitignored local `.env` is never flagged.
 */

import { relative, sep } from "node:path";
import { createHash } from "node:crypto";
import fg from "fast-glob";
import { PLUGIN, confidenceOf, type Category, type Severity, type Finding, type Confidence } from "./types.ts";
import { classifyFileContext, isRelaxedInContext } from "./file-context.ts";
import { BUILTIN_IGNORES, createCheckoutFilter, effectiveSetting, settingsForFile, globToRegExp, type NodeDoctorConfig } from "./config.ts";
import { execGit } from "./git-exec.ts";
import { readText } from "./safe-fs.ts";

const DEFAULT_MAX_BYTES = 512 * 1024;

export interface TextScanContext {
  filePath: string;
  normalizedFilePath: string;
  content: string;
  /** Is this file git-tracked? */
  committed: boolean;
  report(finding: { line: number; column?: number; message: string; recommendation?: string }): void;
}

export interface TextDiagnostic {
  id: string;
  title: string;
  severity: Severity;
  category: Category;
  tags?: string[];
  requires?: string[];
  /** AT LEAST ONE of these must be present — the family gate. See `Diagnostic`. */
  requiresAny?: string[];
  disabledWhen?: string[];
  /** false → opt-in only. Default true. */
  defaultEnabled?: boolean;
  /** How certain this diagnostic is (see `confidenceOf` for the default). */
  confidence?: Confidence;
  recommendation: string;
  /** Glob patterns (relative to root) selecting candidate files. */
  files: string[];
  /** Skip files larger than this many bytes (default 512 KiB). */
  maxBytes?: number;
  /** Only scan git-tracked files (leaked-secret gate). */
  committedFilesOnly?: boolean;
  scan(ctx: TextScanContext): void;
}

/** Identity function that validates a text diagnostic's shape at load. */
export const defineTextDiagnostic = (d: TextDiagnostic): TextDiagnostic => {
  if (!d || typeof d.id !== "string" || typeof d.scan !== "function" || !Array.isArray(d.files)) {
    throw new TypeError("defineTextDiagnostic: expected { id, files, scan, … }");
  }
  return d;
};

const makeId = (normalizedFilePath: string, line: number, column: number, ruleId: string, message: string): string => {
  const hash = createHash("sha256")
    .update(`${normalizedFilePath}|${line}|${column}|${ruleId}|${message}`)
    .digest("hex")
    .slice(0, 8);
  return `${normalizedFilePath}::${line}:${column}::${PLUGIN}/${ruleId}::${hash}`;
};

/** git-tracked files as normalized relative paths (empty when not a git repo). */
const trackedFiles = async (rootDirectory: string): Promise<Set<string>> => {
  try {
    // `-z`: without it a name with a letter outside ASCII comes back quoted, and a key
    // committed under `clés/` did not count as committed.
    const { stdout } = await execGit(["ls-files", "-z"], {
      cwd: rootDirectory,
      maxBuffer: 64 * 1024 * 1024,
    });
    return new Set(stdout.split("\0").filter((path) => path !== ""));
  } catch {
    return new Set();
  }
};

const capabilityOk = (d: TextDiagnostic, capabilities: Set<string>): boolean => {
  if (d.requires && !d.requires.every((r) => capabilities.has(r))) return false;
  if (d.requiresAny?.length && !d.requiresAny.some((r) => capabilities.has(r))) return false;
  if (d.disabledWhen && d.disabledWhen.some((t) => capabilities.has(t))) return false;
  return true;
};

export interface RunTextScanOptions {
  textDiagnostics: TextDiagnostic[];
  config?: NodeDoctorConfig;
  ignoredTags?: Set<string>;
  capabilities?: Set<string>;
  deadlineEpochMs?: number;
  /**
   * Report only on these files (absolute paths): the ones a scoped run selected. The
   * whole tree is still listed, so a file is chosen exactly as in a full scan.
   */
  only?: readonly string[];
  /** Globs left to another scan, relative to the root (a monorepo's packages). */
  exclude?: readonly string[];
  /** False for a file inside a checkout that is not part of this scan. */
  keep?: (filePath: string) => boolean;
  /** Called when the deadline cut the scan short. */
  onTimeout?: () => void;
}

/** The active text diagnostics after config + capability + tag gating. */
export const selectTextDiagnostics = (
  all: TextDiagnostic[],
  config: NodeDoctorConfig,
  ignoredTags: Set<string>,
  capabilities: Set<string>,
): TextDiagnostic[] => {
  const allIgnored = new Set([...(config.ignoreTags ?? []), ...ignoredTags]);
  return all.filter((d) => {
    if (effectiveSetting(d.id, d.severity, config) === "off") return false;
    if (d.defaultEnabled === false && !config.diagnostics?.[d.id]) return false;
    if (!capabilityOk(d, capabilities)) return false;
    if ((d.tags ?? []).some((t) => allIgnored.has(t))) return false;
    return true;
  });
};

/** Run the text scan over `rootDirectory`, returning findings (unsorted). */
export const runTextScan = async (rootDirectory: string, options: RunTextScanOptions): Promise<Finding[]> => {
  const config = options.config ?? {};
  const ignoredTags = options.ignoredTags ?? new Set<string>();
  const capabilities = options.capabilities ?? new Set(["node"]);

  const enabled = selectTextDiagnostics(options.textDiagnostics, config, ignoredTags, capabilities);
  const toRelative = (filePath: string): string => relative(rootDirectory, filePath).split(sep).join("/");
  const selected = options.only ? new Set(options.only.map(toRelative)) : null;
  if (enabled.length === 0 || selected?.size === 0) return [];

  // Precompile each diagnostic's file matchers.
  const matchers = enabled.map((d) => ({ d, res: d.files.map((g) => globToRegExp(g)) }));

  const patterns = [...new Set(enabled.flatMap((d) => d.files))];
  const matches = await fg(patterns, {
    cwd: rootDirectory,
    absolute: true,
    dot: true,
    ignore: [...BUILTIN_IGNORES, ...(config.ignore ?? []), ...(options.exclude ?? [])],
    onlyFiles: true,
    suppressErrors: true,
    followSymbolicLinks: false,
  });

  const keep = options.keep ?? createCheckoutFilter(rootDirectory).keep;

  const needTracked = enabled.some((d) => d.committedFilesOnly);
  const tracked = needTracked ? await trackedFiles(rootDirectory) : new Set<string>();

  const findings: Finding[] = [];
  const seen = new Set<string>();

  for (const filePath of matches.sort()) {
    if (options.deadlineEpochMs !== undefined && Date.now() > options.deadlineEpochMs) {
      options.onTimeout?.();
      break;
    }
    const normalizedFilePath = toRelative(filePath);
    if (selected && !selected.has(normalizedFilePath)) continue;
    if (!keep(filePath)) continue;
    const committed = tracked.has(normalizedFilePath);

    const applicable = matchers.filter(
      ({ d, res }) => res.some((re) => re.test(normalizedFilePath)) && (!d.committedFilesOnly || committed),
    );
    if (applicable.length === 0) continue;

    let content: string;
    try {
      content = await readText(filePath);
    } catch {
      continue;
    }
    const byteLength = Buffer.byteLength(content);
    const perFile = settingsForFile(config, normalizedFilePath);
    const contentLines = content.split("\n");
    const context = classifyFileContext(normalizedFilePath, content);

    for (const { d } of applicable) {
      if (byteLength > (d.maxBytes ?? DEFAULT_MAX_BYTES)) continue;
      if (isRelaxedInContext(d.id, context)) continue;
      const setting = perFile[d.id] ?? effectiveSetting(d.id, d.severity, config);
      if (setting === "off") continue;

      const ctx: TextScanContext = {
        filePath,
        normalizedFilePath,
        content,
        committed,
        report: ({ line, column = 1, message, recommendation }) => {
          const id = makeId(normalizedFilePath, line, column, d.id, message);
          if (seen.has(id)) return;
          seen.add(id);
          const evidenceText = (contentLines[line - 1] ?? "").slice(0, 2_000).replace(/\s+/g, " ").trim().slice(0, 200);
          findings.push({
            id,
            filePath,
            normalizedFilePath,
            line,
            column,
            plugin: PLUGIN,
            diagnostic: d.id,
            title: d.title,
            category: d.category,
            severity: setting === "warn" ? "warn" : "error",
            message,
            recommendation: recommendation ?? d.recommendation,
            tags: (d.tags ?? []).slice().sort(),
            confidence: confidenceOf(d),
            evidenceKey: createHash("sha256").update(`${d.id} ${message} ${evidenceText}`).digest("hex").slice(0, 16),
          });
        },
      };
      try {
        d.scan(ctx);
      } catch {
        /* isolate a throwing text diagnostic */
      }
    }
  }
  return findings;
};
