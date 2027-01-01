/**
 * The orchestrator: discover → select diagnostics → Phase A (per-file) → Phase B
 * (project) → assign ids → sort → score. Also the single-file `lintSource`
 * entry used by editors and unit tests.
 *
 * Invariants enforced here:
 *  - Diagnostic isolation: a diagnostic that throws in `create` or a visitor is skipped,
 *    never crashes the scan (§5.4).
 *  - Determinism: identical input → byte-identical output; findings sorted by
 *    severity, file, line, column, diagnostic id (§5.3).
 *  - Honest coverage: a parse failure is a gap, never a silent "clean" (§5.6).
 */

import { createHash } from "node:crypto";
import { relative, sep, join } from "node:path";
import { cpus } from "node:os";
import fg from "fast-glob";

import type { AstNode, Category, Finding, Diagnostic, DiagnosticContext, Severity, Confidence } from "./types.ts";
import { PLUGIN, confidenceOf } from "./types.ts";
import { parseSource, type ParseOutput } from "./parse.ts";
import { attachParents, walk } from "./walk.ts";
import { resolveScopes } from "./scope.ts";
import { computeTaint } from "./taint.ts";
import { collectRequestHandlers } from "./request-path.ts";
import { createLocator, type Locator } from "./location.ts";
import { discoverProject, shouldEnableDiagnostic, capabilitiesSatisfied } from "./project.ts";
import { loadConfig, BUILTIN_IGNORES, createCheckoutFilter, effectiveSetting, settingsForFile, type NodeDoctorConfig, looksVendoredLibrary } from "./config.ts";
import { classifyFileContext, isRelaxedInContext, type FileContext } from "./file-context.ts";
import { extractImportSpecifiers, findClientOnlyModules, type ModuleRecord } from "./client-modules.ts";
import { createImportResolver } from "./module-resolution.ts";
import { createBrowserPackageLookup } from "./browser-package.ts";
import { runTextScan, selectTextDiagnostics } from "./text-scan.ts";
import { ALL_TEXT_DIAGNOSTICS } from "../diagnostics/text-diagnostics.ts";
import { parseDirectives, applySuppressions, suppressionNearMiss } from "./suppress.ts";
import { calculateScore, type ScoreResult } from "./score.ts";
import { collectModuleFacts, buildProjectGraph, type ModuleFacts, type ProjectGraph, type WorkspacePackages } from "./graph.ts";
import { findUncalled, isPartOfWorkspace, type SourceTree } from "./uncalled.ts";
import { findRefuted, importClosure, type ReportedNode } from "./refute.ts";
import type { TypeSource } from "./type-source.ts";
import { summarizeEffects } from "./effects.ts";
import {
  loadCache,
  saveCache,
  hashContent,
  computeProbe,
  CACHE_DIR_NAME,
  CACHE_VERSION,
  type CacheStore,
} from "./cache.ts";
import { DIAGNOSTICS } from "./registry.ts";
import { toolVersion } from "./version.ts";
import { readText, leadsOutside } from "./safe-fs.ts";
import { noticeOnce } from "./notice.ts";

/** The size a scan is scored at when it read no source, only files such as a Dockerfile. */
const LINES_WITHOUT_SOURCE = 1000;

/** Every text-scan diagnostic: committed secrets + infrastructure config. */


/**
 * 3 — `project.files` (per-file line counts) was added so a consumer can compute
 * a per-module density. Additive: every v2 consumer still reads a v3 report.
 */
export const SCHEMA_VERSION = 3;

/** JSON with deterministic key order — so a config hash is stable across runs. */
const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
};

const SOURCE_GLOB = "**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}";
/** The same files by name. Everything else is read by the text rules only. */
export const SOURCE_FILE = /\.(js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i;

/** The synthetic finding raised for a suppression that lacks a reason. */
const SUPPRESSION_META = {
  ruleId: "suppression-without-reason",
  title: "Suppression comment without a reason",
  category: "Maintainability" as Category,
  severity: "warn" as Severity,
  recommendation:
    "Add a reason after `--`, e.g. `// node-doctor-disable-next-line <diagnostic> -- why this is safe`. A false positive is a bug in the diagnostic and should be reported, not silently suppressed.",
  message: "This node-doctor suppression has no reason — every suppression must justify itself.",
  tags: ["suppression"],
};

export interface ParseFailure {
  filePath: string;
  normalizedFilePath: string;
  message: string;
}

/**
 * Provenance (§104): everything that determines a scan's output, so "why did
 * this pass yesterday and fail today" is answerable from the artifact alone.
 * Two reports with identical provenance and identical sources are byte-identical.
 */
export interface Provenance {
  /** node.doctor version that produced the report. */
  toolVersion: string;
  /** Hash of the active diagnostic set (ids + effective severities). */
  rulesetHash: string;
  /**
   * The exact `id:severity` list `rulesetHash` is computed from, sorted. Present
   * so the artifact is self-describing: `node-doctor drift` can then say WHICH
   * rule was added, removed, or re-graded, rather than only that the set moved.
   */
  ruleset: string[];
  /** Hash of the resolved configuration. */
  configHash: string;
  /** Sorted capability tokens that gated the run. */
  capabilities: string[];
}

export interface ScanReport {
  schemaVersion: number;
  provenance: Provenance;
  project: {
    name: string;
    rootDirectory: string;
    capabilities: string[];
    analyzedFileCount: number;
    totalLines: number;
    /**
     * Per-file line counts, in sorted path order (schema v3).
     *
     * The project total alone makes a per-module density impossible to compute:
     * a consumer can group findings by directory but has no denominator, so
     * "which module is worst" cannot be answered from the report. Emitting the
     * counts costs one line per file and keeps that analysis client-side rather
     * than forcing a command for it.
     */
    files: Array<{ normalizedFilePath: string; lines: number }>;
    complete: boolean;
    parseFailures: ParseFailure[];
    /** Files left out because they read as committed third-party or built code. Absent when there are none. */
    thirdPartyFiles?: string[];
    /** Evidence keys silenced by inline `node-doctor-disable` directives. */
    suppressedKeys: string[];
  };
  diagnosticsRun: number;
  diagnosticsAvailable: number;
  findings: Finding[];
  score: ScoreResult;
}

interface PendingFinding {
  ruleId: string;
  title: string;
  category: Category;
  severity: Severity;
  recommendation: string;
  tags: string[];
  filePath: string;
  normalizedFilePath: string;
  line: number;
  column: number;
  message: string;
  confidence: Confidence;
  suppressionHint?: string;
  /** The enclosing function that nothing calls (uncalled.ts). */
  uncalled?: string;
  /** Normalized source text of the triggering node — the delta evidence. */
  evidenceText?: string;
  /** The triggering node, for rules that take a second look once the project is known. */
  node?: ReportedNode;
}

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warn: 1 };

const normalizePath = (rootDirectory: string, filePath: string): string => {
  const rel = relative(rootDirectory, filePath) || filePath;
  return rel.split(sep).join("/");
};

/** Bigger than this, a JSON or HTML file is data. */
const LARGEST_OTHER_FILE = 1_000_000;

/** The offset at which each line starts. */
const lineStarts = (text: string): number[] => {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
};

const countLines = (text: string): number => (text.length === 0 ? 0 : text.split("\n").length);

/** Deterministic, stable finding id (§5.5) — positional, used for display + dedupe. */
const makeId = (d: PendingFinding): string => {
  const hash = createHash("sha256")
    .update(`${d.normalizedFilePath}|${d.line}|${d.column}|${d.ruleId}|${d.message}`)
    .digest("hex")
    .slice(0, 8);
  return `${d.normalizedFilePath}::${d.line}:${d.column}::${PLUGIN}/${d.ruleId}::${hash}`;
};

/**
 * Length-prefixed join: unambiguous without a control-character separator, so
 * no field can forge a boundary and the source stays plain text.
 */
const evidenceInput = (ruleId: string, message: string, evidenceText: string): string =>
  `${ruleId.length}:${ruleId}|${message.length}:${message}|${evidenceText.length}:${evidenceText}`;

/**
 * A position-independent identity for a finding: the diagnostic + message +
 * the code that triggered it, normalized. Two scans agree on this key even when
 * the code moved to a different line or file — so a baseline delta reports only
 * findings the change truly *introduced*, not ones a line shift renumbered.
 */
export const makeEvidenceKey = (ruleId: string, message: string, evidenceText: string): string =>
  createHash("sha256").update(evidenceInput(ruleId, message, evidenceText)).digest("hex").slice(0, 16);

const finalize = (p: PendingFinding): Finding => ({
  id: makeId(p),
  filePath: p.filePath,
  normalizedFilePath: p.normalizedFilePath,
  line: p.line,
  column: p.column,
  plugin: PLUGIN,
  diagnostic: p.ruleId,
  title: p.title,
  category: p.category,
  severity: p.severity,
  message: p.message,
  recommendation: p.recommendation,
  tags: p.tags,
  confidence: p.confidence,
  evidenceKey: makeEvidenceKey(p.ruleId, p.message, p.evidenceText ?? ""),
  ...(p.suppressionHint ? { suppressionHint: p.suppressionHint } : {}),
  ...(p.uncalled ? { uncalled: p.uncalled } : {}),
});

/** The stable sort that makes output byte-identical across runs. */
export const sortFindings = (findings: Finding[]): Finding[] =>
  findings.slice().sort((a, b) => {
    const s = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (s !== 0) return s;
    if (a.normalizedFilePath !== b.normalizedFilePath) {
      return a.normalizedFilePath < b.normalizedFilePath ? -1 : 1;
    }
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    if (a.diagnostic !== b.diagnostic) return a.diagnostic < b.diagnostic ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

interface AnalyzeOptions {
  typeSource?: TypeSource;
  filePath: string;
  normalizedFilePath: string;
  sourceText: string;
  diagnostics: Diagnostic[];
  capabilities: Set<string>;
  effectiveSeverity: Map<string, Severity>;
  runScope: "file" | "project";
  graph?: import("./graph.ts").ProjectGraph;
  onRuleError?: (ruleId: string, err: unknown) => void;
  /** The file's role, when the caller knows it. Read from its path and text otherwise. */
  context?: FileContext;
  /** Cache hit: parse for facts but reuse these pending findings (skip diagnostics). */
  cachedPending?: PendingFinding[];
  /** §161 — suppressed evidence keys from the cache entry, when this is a hit. */
  cachedSuppressedKeys?: string[];
  /** When false, inline disable directives are ignored (audit mode). */
  respectInlineDisables?: boolean;
  /** What the file phase already worked out about this very text. */
  prepared?: PreparedFile;
}

/** One file, parsed and resolved. The project phase takes it as it is instead of parsing again. */
export interface PreparedFile {
  comments: ParseOutput["comments"];
  parseFailed: boolean;
  errors: string[];
  facts: ModuleFacts;
}

interface AnalyzeResult {
  pending: PendingFinding[];
  /**
   * §161 — evidence keys of findings an inline directive suppressed here. A
   * suppressed finding disappears from `findings` exactly like a fixed one, so
   * without this the ratchet records it as "fixed" and later reports a false
   * regression when the directive is removed.
   */
  suppressedKeys: string[];
  prepared: PreparedFile;
  totalLines: number;
}

const prepareFile = (filePath: string, normalizedFilePath: string, sourceText: string): PreparedFile => {
  const { program, comments, parseFailed, errors } = parseSource(filePath, sourceText);
  attachParents(program);
  const scope = resolveScopes(program);
  const facts = collectModuleFacts(filePath, normalizedFilePath, program, scope, collectRequestHandlers(program, scope), sourceText, computeTaint(program, scope));
  return { comments, parseFailed, errors, facts };
};

/** Parse one file, run the given diagnostics against it, apply inline suppressions. */
const analyzeFile = (opts: AnalyzeOptions): AnalyzeResult => {
  const { filePath, normalizedFilePath, sourceText, diagnostics, capabilities, effectiveSeverity } = opts;
  const prepared = opts.prepared ?? prepareFile(filePath, normalizedFilePath, sourceText);
  const { program, scope, handlers, taintedBindings: tainted } = prepared.facts;

  // Cache hit: we still parse (the project graph needs the AST + facts), but the
  // file-scope diagnostic results are reused rather than recomputed.
  if (opts.cachedPending) {
    return {
      pending: opts.cachedPending,
      // Content-addressed: an unchanged file has unchanged directives, so the
      // cached suppression set is still exactly right.
      suppressedKeys: opts.cachedSuppressedKeys ?? [],
      prepared,
      totalLines: countLines(sourceText),
    };
  }

  const locate: Locator = createLocator(sourceText);

  const pending: PendingFinding[] = [];
  const enterMap = new Map<string, Array<[string, (n: AstNode) => void]>>();
  const exitMap = new Map<string, Array<[string, (n: AstNode) => void]>>();

  const makeContext = (diagnostic: Diagnostic): DiagnosticContext => ({
    filePath,
    normalizedFilePath,
    sourceText,
    program,
    comments: prepared.comments,
    taintedBindings: tainted,
    capabilities,
    hasCapability: (token) => capabilities.has(token),
    scope,
    requestHandlers: handlers,
    runScope: opts.runScope,
    typeSource: opts.typeSource,
    graph: opts.graph,
    effectsOf: opts.graph ? (fn) => opts.graph!.effectsOf(fn) : (fn) => summarizeEffects(fn),
    report: (node, message, overrides) => {
      const offset = typeof node?.start === "number" ? node.start : 0;
      const end = typeof node?.end === "number" ? node.end : offset;
      const { line, column } = locate(offset);
      const severity = effectiveSeverity.get(diagnostic.id) ?? overrides?.severity ?? diagnostic.severity;
      const tags = (overrides?.tags ?? diagnostic.tags ?? []).slice().sort();
      // The triggering code, normalized — position-independent delta evidence.
      const evidenceText = sourceText.slice(offset, end).replace(/\s+/g, " ").trim().slice(0, 200);
      pending.push({
        ruleId: diagnostic.id,
        title: diagnostic.title,
        category: diagnostic.category,
        severity,
        recommendation: overrides?.recommendation ?? diagnostic.recommendation,
        tags,
        filePath,
        normalizedFilePath,
        line,
        column,
        message: overrides?.message ?? message,
        // Derived from the diagnostic itself, not the config-overridden severity:
        // downgrading a severity doesn't make the analyzer less certain.
        confidence: confidenceOf(diagnostic),
        evidenceText,
        ...(diagnostic.refute && node ? { node: { start: node.start, end: node.end, type: node.type } } : {}),
      });
    },
  });

  for (const diagnostic of diagnostics) {
    let visitors: Record<string, (n: AstNode) => void>;
    try {
      visitors = diagnostic.create(makeContext(diagnostic));
    } catch (err) {
      opts.onRuleError?.(diagnostic.id, err);
      continue;
    }
    for (const [key, fn] of Object.entries(visitors)) {
      if (typeof fn !== "function") continue;
      const isExit = key.endsWith(":exit");
      const type = isExit ? key.slice(0, -":exit".length) : key;
      const map = isExit ? exitMap : enterMap;
      const list = map.get(type) ?? [];
      list.push([diagnostic.id, fn]);
      map.set(type, list);
    }
  }

  const dispatch = (list: Array<[string, (n: AstNode) => void]> | undefined, node: AstNode): void => {
    if (!list) return;
    for (const [ruleId, fn] of list) {
      try {
        fn(node);
      } catch (err) {
        opts.onRuleError?.(ruleId, err);
      }
    }
  };

  // Leaving the program is simply the last step; only an exit further in has to be
  // met on the way, and a walk without one can read the file's node list.
  const atEnd = exitMap.get("Program");
  exitMap.delete("Program");
  walk(program, {
    enter: (node) => dispatch(enterMap.get(node.type), node),
    ...(exitMap.size > 0 ? { exit: (node: AstNode) => dispatch(exitMap.get(node.type), node) } : {}),
  });
  dispatch(atEnd, program);

  // Inline suppression (per file, using this file's comments). We track by index
  // so identical (diagnostic, line) findings are handled independently.
  //
  // Audit mode (respectInlineDisables === false) ignores all disable directives
  // so suppressed issues surface — nothing is filtered out and no reason-less
  // meta-finding is raised.
  let finalPending: PendingFinding[];
  const suppressedKeys: string[] = [];
  if (opts.respectInlineDisables === false) {
    finalPending = pending.slice();
  } else {
    const directives = parseDirectives(prepared.comments, locate);
    const wrapped = pending.map((p, index) => ({ diagnostic: p.ruleId, line: p.line, index }));
    const { kept, reasonMissing } = applySuppressions(wrapped, directives);
    const keptIndices = new Set(kept.map((k) => k.index));
    finalPending = pending.filter((_, i) => keptIndices.has(i));
    // Record what the directives silenced, keyed exactly as `finalize` will key
    // the surviving findings, so the ratchet can match them.
    for (const [i, p] of pending.entries()) {
      if (!keptIndices.has(i)) suppressedKeys.push(makeEvidenceKey(p.ruleId, p.message, p.evidenceText ?? ""));
    }

    // Near-miss hints: a finding that fired despite an almost-right disable comment.
    if (directives.length > 0) {
      for (const p of finalPending) {
        const hint = suppressionNearMiss({ diagnostic: p.ruleId, line: p.line }, directives);
        if (hint) p.suppressionHint = hint;
      }
    }

    // Reason-less suppression meta-findings.
    for (const missing of reasonMissing) {
      finalPending.push({
        confidence: "high" as Confidence, // a reason-less directive is a fact, not a heuristic
        ruleId: SUPPRESSION_META.ruleId,
        title: SUPPRESSION_META.title,
        category: SUPPRESSION_META.category,
        severity: SUPPRESSION_META.severity,
        recommendation: SUPPRESSION_META.recommendation,
        tags: SUPPRESSION_META.tags.slice().sort(),
        filePath,
        normalizedFilePath,
        line: missing.line,
        column: missing.column,
        message: SUPPRESSION_META.message,
      });
    }
  }

  // Auto-relax: drop diagnostics that are noise in this file's role (e.g. a
  // stray console.log is fine in a test or CLI script).
  const context =
    finalPending.length === 0 ? "source" : (opts.context ?? classifyFileContext(normalizedFilePath, sourceText));
  const relaxedPending =
    context === "source" ? finalPending : finalPending.filter((p) => !isRelaxedInContext(p.ruleId, context));

  return {
    pending: relaxedPending,
    suppressedKeys,
    prepared,
    totalLines: countLines(sourceText),
  };
};

// ---------------------------------------------------------------------------
// Public: lintSource (single source string, file-scope diagnostics)
// ---------------------------------------------------------------------------

export interface LintSourceOptions {
  /** Called when a rule throws. Without a handler the error is swallowed and the
   *  file is reported clean — see the note in `lintSource`. */
  onRuleError?: (ruleId: string, err: unknown) => void;
  filePath: string;
  sourceText: string;
  diagnostics?: Diagnostic[];
  capabilities?: Set<string>;
  /** Type answers for `requiresTypes` diagnostics (the LSP and tests pass a stub). */
  typeSource?: TypeSource;
}

export interface LintSourceResult {
  findings: Finding[];
  parseFailed: boolean;
  errors: string[];
}

/** Lint a single source string with no filesystem access. */
export const lintSource = (options: LintSourceOptions): LintSourceResult => {
  const capabilities = options.capabilities ?? new Set(["node"]);
  // Honor capability gating here, not just in scanProject's selector: a caller
  // that hands `lintSource` its own diagnostic list — the ESLint/oxlint adapters,
  // a custom host — must not run a rule whose `requires`/`disabledWhen` are unmet,
  // or a capability-gated rule (e.g. an Express-only route rule) fires on the
  // wrong stack (a Fastify project) straight through the adapter surface.
  const diagnostics = (options.diagnostics ?? DIAGNOSTICS).filter(
    (r) => (r.scope ?? "file") === "file" && capabilitiesSatisfied(r, capabilities),
  );
  const effectiveSeverity = new Map<string, Severity>();
  const normalizedFilePath = options.filePath.split(sep).join("/");

  const result = analyzeFile({
    filePath: options.filePath,
    normalizedFilePath,
    sourceText: options.sourceText,
    diagnostics,
    capabilities,
    effectiveSeverity,
    runScope: "file",
    typeSource: options.typeSource,
    // Forward rule crashes instead of dropping them. Without this a rule that
    // throws (e.g. a stack overflow walking pathologically nested input) is
    // swallowed by the per-node try/catch and the file is reported CLEAN — a
    // false "nothing wrong here", which is the one output this project treats
    // as unacceptable.
    onRuleError: options.onRuleError,
  });

  // Helpers in this same file can be read here too.
  const refutable = new Map(diagnostics.filter((d) => d.refute).map((d) => [d.id, d]));
  const refuted = result.pending.some((p) => refutable.has(p.ruleId))
    ? findRefuted(result.pending, refutable, buildProjectGraph([result.prepared.facts]), options.onRuleError)
    : new Set<PendingFinding>();
  const findings = sortFindings(result.pending.filter((p) => !refuted.has(p)).map(finalize));
  return { findings, parseFailed: result.prepared.parseFailed, errors: result.prepared.errors };
};

// ---------------------------------------------------------------------------
// Public: scanProject (full directory scan)
// ---------------------------------------------------------------------------

export interface ScanProjectOptions {
  rootDirectory: string;
  /** Diagnostic families to skip (from `--ignore-tag`). */
  ignoredTags?: Set<string>;
  /**
   * Explicit absolute file list (diff/staged mode) instead of globbing. It limits what is
   * reported by every rule: name the Dockerfile too, or no rule reports on it.
   */
  only?: string[];
  /** Globs, relative to the root, that another scan covers. */
  exclude?: readonly string[];
  /**
   * Run the text rules only, on files of this checkout: the root of a monorepo, whose
   * packages are scanned on their own.
   */
  textOnly?: boolean;
  /** Pre-loaded config (else loaded from disk). */
  config?: NodeDoctorConfig;
  /** Explicit config file path. */
  configPath?: string;
  /** Collect diagnostic-execution errors here (verbose reporting). */
  onRuleError?: (ruleId: string, err: unknown) => void;
  /**
   * Called with the ids of diagnostics actually SELECTED to run, after config,
   * capability gating, opt-in status and tag filters have all been applied.
   * Called once for the AST phase and once for the whole-tree text phase — a
   * consumer should union the two. A report that aggregates rule results needs
   * this: "the rule found nothing" and "the rule never ran" are different
   * answers, and only the selector knows which one happened.
   */
  onDiagnosticsSelected?: (ruleIds: readonly string[]) => void;
  /** Enable the content-hash cache (reuse unchanged files between runs). */
  cache?: boolean;
  /** Cache directory (default: `<root>/.node-doctor-cache`). */
  cacheDir?: string;
  /** When false, inline disable directives are ignored (audit mode). */
  respectInlineDisables?: boolean;
  /**
   * Absolute wall-clock deadline (epoch ms). Files not yet analyzed when the
   * deadline passes are skipped; the report is marked `complete: false`. Files
   * are processed in sorted order so truncation is deterministic.
   */
  deadlineEpochMs?: number;
  /** Analyze files with a bounded concurrency pool (default true). */
  parallel?: boolean;
  /** Run the whole-tree secret/config-file text scan (default true). */
  secrets?: boolean;
  /**
   * Type answers for `requiresTypes` diagnostics. Absent means those
   * diagnostics are not selected at all — never that they ran and found nothing.
   */
  typeSource?: TypeSource;
  /**
   * Workspace member name → source root (§96). With this set, a bare import of a
   * sibling package resolves into the graph instead of dead-ending.
   */
  workspacePackages?: WorkspacePackages;
  /**
   * Module facts from sibling workspace packages. They join the Phase B graph so
   * reachability can cross a package boundary, but they are never analyzed here —
   * findings stay attributed to files inside this project.
   */
  externalModuleFacts?: ModuleFacts[];
  /** Receives this project's Phase A module facts (the workspace scanner reuses them). */
  onModuleFacts?: (facts: ModuleFacts[], prepared: readonly PreparedFile[]) => void;
  /**
   * Files an earlier scan of this project already prepared and ran the file rules on.
   * Only the project rules run on them, so the report holds nothing else about them.
   */
  alreadyChecked?: readonly PreparedFile[];
}

/** Pool size: 1 when parallel is off, else CPU count (or NODE_DOCTOR_CONCURRENCY), capped by file count. */
const resolveConcurrency = (parallel: boolean | undefined, fileCount: number): number => {
  if (parallel === false) return 1;
  const envRaw = Number(process.env.NODE_DOCTOR_CONCURRENCY);
  const fromEnv = Number.isInteger(envRaw) && envRaw > 0 ? envRaw : undefined;
  const cpu = Math.max(1, cpus().length || 4);
  return Math.max(1, Math.min(fromEnv ?? cpu, Math.max(1, fileCount)));
};

const selectDiagnostics = (
  capabilities: Set<string>,
  config: NodeDoctorConfig,
  ignoredTags: Set<string>,
  hasTypes = false,
): { diagnostics: Diagnostic[]; effectiveSeverity: Map<string, Severity> } => {
  const diagnostics: Diagnostic[] = [];
  const effectiveSeverity = new Map<string, Severity>();
  const allIgnoredTags = new Set([...(config.ignoreTags ?? []), ...ignoredTags]);

  for (const diagnostic of DIAGNOSTICS) {
    if (!capabilitiesSatisfied(diagnostic, capabilities)) continue;

    const setting = effectiveSetting(diagnostic.id, diagnostic.severity, config);
    // A per-path override can re-enable a globally-off diagnostic for some files.
    const overrideEnables = (config.overrides ?? []).some((o) => {
      const s = o.diagnostics[diagnostic.id];
      return s === "warn" || s === "error";
    });
    if (setting === "off" && !overrideEnables) continue;

    const explicitlyConfigured = !!config.diagnostics?.[diagnostic.id] || overrideEnables;
    // Opt-in diagnostics run only when config (or an override) explicitly enables them.
    if (diagnostic.defaultEnabled === false && !explicitlyConfigured) continue;
    // A type-aware diagnostic without a type source is not selected at all.
    // Running it and reporting nothing would look identical to a clean result.
    if (diagnostic.requiresTypes && !hasTypes) continue;
    if (diagnostic.defaultEnabled !== false && !shouldEnableDiagnostic(diagnostic, capabilities) && !explicitlyConfigured) {
      continue;
    }

    const tags = diagnostic.tags ?? [];
    if (tags.some((t) => allIgnoredTags.has(t))) continue;

    diagnostics.push(diagnostic);
    // Only what the project chose. A severity set for every rule would silence a rule's own
    // say on one finding ("this one is only a warning"), which `report` lets it have.
    if (explicitlyConfigured) effectiveSeverity.set(diagnostic.id, setting === "warn" ? "warn" : "error");
  }
  return { diagnostics, effectiveSeverity };
};

/** Scan a directory. Returns the same report shape as `--json`. */
export const scanProject = async (options: ScanProjectOptions): Promise<ScanReport> => {
  const { rootDirectory } = options;
  const project = await discoverProject(rootDirectory);
  const config = options.config ?? (await loadConfig(rootDirectory, options.configPath));
  const ignoredTags = options.ignoredTags ?? new Set<string>();

  const { diagnostics, effectiveSeverity } = options.textOnly
    ? { diagnostics: [], effectiveSeverity: new Map<string, Severity>() }
    : selectDiagnostics(project.capabilities, config, ignoredTags, options.typeSource !== undefined);
  options.onDiagnosticsSelected?.(diagnostics.map((d) => d.id));

  // A crashed rule reports nothing, which looks exactly like a clean file. Whoever runs the
  // scan has to hear of it, asked for or not.
  const crashed = new Set<string>();
  const onRuleError = (ruleId: string, err: unknown): void => {
    crashed.add(ruleId);
    options.onRuleError?.(ruleId, err);
  };

  const fileDiagnostics = diagnostics.filter((r) => (r.scope ?? "file") === "file");
  const projectDiagnostics = diagnostics.filter((r) => r.scope === "project");

  const checkouts = createCheckoutFilter(rootDirectory, options.textOnly);

  // Resolve the file set.
  //
  // An EMPTY `only` is a scope that matched nothing, and it must scan nothing.
  // Reading it as "no filter" was the fail-open behind every scoped-run defect:
  // a docs-only branch, nothing staged, or an empty CI changed-file list each
  // produced `[]`, fell through to the glob below, and gated the pull request on
  // pre-existing findings it never touched. `undefined` means "no selector was
  // given", which is the only case a full scan is correct for.
  const globSourceFiles = async (): Promise<string[]> =>
    (
      await fg([SOURCE_GLOB], {
        cwd: rootDirectory,
        ignore: [...BUILTIN_IGNORES, ...(config.ignore ?? []), ...(options.exclude ?? [])],
        absolute: true,
        dot: false,
        followSymbolicLinks: false,
        suppressErrors: true,
      })
    )
      .filter(checkouts.keep)
      .sort();
  /** What may name a function without being source code: a template, a workflow, a manifest. */
  const globOtherFiles = async (): Promise<string[]> =>
    (
      await fg(["**/*.{json,yml,yaml,toml,html,ejs,hbs,pug,vue,svelte,astro,graphql,gql,sh,mdx}", "**/{Procfile,Makefile,Dockerfile}"], {
        cwd: rootDirectory,
        // Notes an assistant keeps about the code name every function in it.
        ignore: [...BUILTIN_IGNORES, "**/.claude/**", "**/package-lock.json", "**/pnpm-lock.yaml"],
        absolute: true,
        dot: true,
        followSymbolicLinks: false,
        suppressErrors: true,
        stats: true,
      })
    )
      .filter((f) => (f.stats?.size ?? 0) <= LARGEST_OTHER_FILE)
      .map((f) => f.path)
      .sort();
  const files: string[] = options.textOnly
    ? []
    : options.only !== undefined
      ? options.only.filter((f) => SOURCE_FILE.test(f) && !leadsOutside(rootDirectory, f)).sort()
      : await globSourceFiles();

  const pending: PendingFinding[] = [];
  const moduleRecords = new Map<string, ModuleRecord>();
  const parseFailures: ParseFailure[] = [];
  const thirdPartyFiles: string[] = [];
  const prepared: PreparedFile[] = [];
  let totalLines = 0;
  let analyzedFileCount = 0;
  const fileLines: Array<{ normalizedFilePath: string; lines: number }> = [];
  const suppressedKeys = new Set<string>();

  // Content-hash cache setup.
  const cacheDir = options.cacheDir ?? join(rootDirectory, CACHE_DIR_NAME);
  const cacheEnabled = options.cache === true;
  const cache: CacheStore = cacheEnabled ? await loadCache(cacheDir) : { version: CACHE_VERSION, files: {} };
  const probe = cacheEnabled ? computeProbe(fileDiagnostics, effectiveSeverity, project.capabilities) : "";
  // The workspace pass needs this project's facts even when this project runs no
  // project-scope diagnostic of its own — a cache hit must not swallow them.
  const refutable = new Map(fileDiagnostics.filter((d) => d.refute).map((d) => [d.id, d]));
  const needFacts = projectDiagnostics.length > 0 || refutable.size > 0 || options.onModuleFacts !== undefined;
  // MUST be CACHE_VERSION, not a literal: `loadCache` rejects any other value,
  // so a hardcoded 1 here meant every --cache run wrote a store the next run
  // silently discarded. The cache had not hit since CACHE_VERSION became 2.
  const nextCache: CacheStore = { version: CACHE_VERSION, files: {} };

  const recordParseFailure = (filePath: string, normalizedFilePath: string, message: string): void => {
    parseFailures.push({ filePath, normalizedFilePath, message });
  };

  const deadline = options.deadlineEpochMs;
  let timedOut = false;

  interface FileResult {
    filePath: string;
    normalizedFilePath: string;
    pending: PendingFinding[];
    /** §161 — evidence keys silenced by inline directives in this file. */
    suppressedKeys: string[];
    prepared?: PreparedFile;
    parseFailureMessage?: string;
    thirdParty?: boolean;
    totalLines: number;
    cacheEntry?: CacheStore["files"][string];
    /** The file's own context and runtime imports, for the client-only-module pass. */
    module?: ModuleRecord;
  }

  const inBrowserPackage = createBrowserPackageLookup(rootDirectory);
  const alreadyChecked = new Map((options.alreadyChecked ?? []).map((p) => [p.facts.filePath, p]));

  // Analyze one file → a self-contained result (no shared-state mutation), so the
  // pool can run reads concurrently and we fan results in deterministically.
  const processFile = async (filePath: string): Promise<FileResult> => {
    const normalizedFilePath = normalizePath(rootDirectory, filePath);
    let sourceText: string;
    try {
      sourceText = await readText(filePath);
    } catch (err) {
      return {
        filePath,
        normalizedFilePath,
        pending: [],
        suppressedKeys: [],
        totalLines: 0,
        parseFailureMessage: err instanceof Error ? err.message : "unreadable file",
      };
    }

    // A vendored third-party library checked into the repo is not the developer's
    // code, and a finding inside one is unactionable: the fix is to upgrade the
    // dependency, not to edit the file. `node_modules` and `*.min.js` are already
    // ignored; a committed copy of jQuery under `webroot/` or `public/js/` is
    // invisible to both. Measured: one CakePHP app reported 1,871 findings, ALL
    // of them from vendored copies, and none from its own code.
    if (looksVendoredLibrary(sourceText, normalizedFilePath)) {
      return { filePath, normalizedFilePath, pending: [], suppressedKeys: [], totalLines: 0, thirdParty: true };
    }

    const browserPackage = await inBrowserPackage(filePath);
    const module: ModuleRecord = {
      filePath,
      context: classifyFileContext(normalizedFilePath, sourceText, browserPackage),
      specifiers: extractImportSpecifiers(sourceText),
    };
    const checked = alreadyChecked.get(filePath);
    if (checked) {
      return { filePath, normalizedFilePath, pending: [], suppressedKeys: [], totalLines: countLines(sourceText), prepared: checked, module };
    }
    // The nearest manifest is an input that neither the content hash nor the
    // project capabilities cover, so it is part of what must match.
    const hash = cacheEnabled ? hashContent(browserPackage ? `browser\n${sourceText}` : sourceText) : "";
    const hit = cacheEnabled ? cache.files[normalizedFilePath] : undefined;
    const isHit = !!hit && hit.hash === hash && hit.probe === probe;

    // Fast path: cache hit and no project pass needed — skip parsing entirely.
    if (isHit && !needFacts) {
      return {
        filePath,
        normalizedFilePath,
        pending: hit!.pending as PendingFinding[],
        suppressedKeys: hit!.suppressedKeys ?? [],
        totalLines: hit!.totalLines,
        parseFailureMessage: hit!.parseFailed ? (hit!.errors[0] ?? "parse error") : undefined,
        cacheEntry: hit!,
        module,
      };
    }

    let failed = false;
    const result = analyzeFile({
      filePath,
      normalizedFilePath,
      sourceText,
      diagnostics: fileDiagnostics,
      capabilities: project.capabilities,
      effectiveSeverity,
      runScope: "file",
      context: module.context,
      typeSource: options.typeSource,
      onRuleError: (ruleId, err) => {
        failed = true;
        onRuleError(ruleId, err);
      },
      respectInlineDisables: options.respectInlineDisables,
      // Cache hit but the project pass needs the AST: reuse diagnostic results, still parse.
      cachedPending: isHit ? (hit!.pending as PendingFinding[]) : undefined,
      cachedSuppressedKeys: isHit ? (hit!.suppressedKeys ?? []) : undefined,
    });

    return {
      filePath,
      normalizedFilePath,
      pending: result.pending,
      suppressedKeys: result.suppressedKeys,
      // Without a project pass the tree can be freed as soon as its file is done.
      prepared: needFacts ? result.prepared : undefined,
      totalLines: result.totalLines,
      parseFailureMessage: result.prepared.parseFailed ? (result.prepared.errors[0] ?? "parse error") : undefined,
      module,
      // Kept, the missing findings would stay missing without a word on the next run.
      cacheEntry: cacheEnabled && !failed
        ? {
            hash,
            probe,
            pending: result.pending,
            suppressedKeys: result.suppressedKeys,
            totalLines: result.totalLines,
            parseFailed: result.prepared.parseFailed,
            errors: result.prepared.errors,
          }
        : undefined,
    };
  };

  // Phase A — bounded-concurrency pool over the sorted file list. Reads overlap;
  // the deadline stops scheduling new files (files complete in flight).
  const results: (FileResult | null)[] = new Array(files.length).fill(null);
  const concurrency = resolveConcurrency(options.parallel, files.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (deadline !== undefined && Date.now() > deadline) {
        timedOut = true;
        return;
      }
      const i = cursor++;
      if (i >= files.length) return;
      results[i] = await processFile(files[i]!);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  // Deterministic fan-in in sorted file order.
  for (const r of results) {
    if (!r) continue;
    analyzedFileCount += 1;
    totalLines += r.totalLines;
    fileLines.push({ normalizedFilePath: r.normalizedFilePath, lines: r.totalLines });
    pending.push(...r.pending);
    if (r.module) moduleRecords.set(r.filePath, r.module);
    for (const key of r.suppressedKeys) suppressedKeys.add(key);
    if (r.prepared) prepared.push(r.prepared);
    if (r.thirdParty) thirdPartyFiles.push(r.normalizedFilePath);
    if (r.parseFailureMessage !== undefined) {
      recordParseFailure(r.filePath, r.normalizedFilePath, r.parseFailureMessage);
    }
    if (cacheEnabled && r.cacheEntry) nextCache.files[r.normalizedFilePath] = r.cacheEntry;
  }

  if (cacheEnabled) await saveCache(cacheDir, nextCache);
  const moduleFactsList = prepared.map((p) => p.facts);
  options.onModuleFacts?.(moduleFactsList, prepared);

  // Phase B — project pass (only if project-scope diagnostics are active).
  const external = options.externalModuleFacts ?? [];
  let projectGraph: ProjectGraph | null = null;
  const graphOf = (extra: readonly ModuleFacts[] = []): ProjectGraph =>
    buildProjectGraph([...moduleFactsList, ...external, ...extra], options.workspacePackages);
  if (projectDiagnostics.length > 0) {
    const graph = (projectGraph = graphOf());
    for (const file of prepared) {
      const { facts } = file;
      const result = analyzeFile({
        filePath: facts.filePath,
        normalizedFilePath: facts.normalizedFilePath,
        sourceText: facts.sourceText,
        prepared: file,
        diagnostics: projectDiagnostics,
        capabilities: project.capabilities,
        effectiveSeverity,
        runScope: "project",
        graph,
        typeSource: options.typeSource,
        onRuleError,
        respectInlineDisables: options.respectInlineDisables,
      });
      pending.push(...result.pending);
    }
  }

  // The second look: a rule that knew a helper only by name can now read it.
  const doubtful = pending.filter((p) => p.node && refutable.has(p.ruleId));
  if (doubtful.length > 0) {
    let graph = projectGraph;
    if (options.only !== undefined) {
      const known = new Set(moduleFactsList.map((f) => f.filePath));
      const read = async (filePath: string): Promise<string | null> => readText(filePath).catch(() => null);
      const unchanged = await importClosure(
        [...new Set(doubtful.map((p) => p.filePath))],
        createImportResolver(rootDirectory, new Set(await globSourceFiles())),
        read,
        known,
      );
      if (unchanged.size > 0) graph = graphOf([...unchanged].map(([filePath, text]) => prepareFile(filePath, normalizePath(rootDirectory, filePath), text).facts));
    }
    const refuted = findRefuted(doubtful, refutable, graph ?? graphOf(), onRuleError);
    if (refuted.size > 0) {
      const kept = pending.filter((p) => !refuted.has(p));
      pending.length = 0;
      for (const p of kept) pending.push(p);
    }
  }

  // A plain module that only browser code imports runs in the browser, so the
  // rules about a long-lived server process do not apply to it (client-modules.ts).
  // The importers have to come from the whole package, not the scanned subset: a
  // diff-scoped run that saw only the client importers would promote a module a
  // server file also imports. Skipped entirely when no finding could be affected.
  const candidates = pending.filter(
    (p) => isRelaxedInContext(p.ruleId, "browser") && moduleRecords.get(p.filePath)?.context === "source",
  );
  if (candidates.length > 0) {
    const allFiles = options.only !== undefined ? await globSourceFiles() : files;
    const records: ModuleRecord[] = [];
    for (const filePath of allFiles) {
      let record = moduleRecords.get(filePath);
      if (!record) {
        let sourceText: string;
        try {
          sourceText = await readText(filePath);
        } catch {
          continue;
        }
        const context: FileContext = classifyFileContext(
          normalizePath(rootDirectory, filePath),
          sourceText,
          await inBrowserPackage(filePath),
        );
        record = { filePath, context, specifiers: extractImportSpecifiers(sourceText) };
      }
      // A test imports the module to exercise it; it ships nowhere.
      if (record.context !== "test") records.push(record);
    }
    const clientOnly = findClientOnlyModules(records, createImportResolver(rootDirectory, new Set(allFiles)));
    if (clientOnly.size > 0) {
      const drop = new Set(candidates.filter((p) => clientOnly.has(p.filePath)));
      if (drop.size > 0) {
        const kept = pending.filter((p) => !drop.has(p));
        pending.length = 0;
        pending.push(...kept);
      }
    }
  }

  // Real, and harmful the day somebody calls it: kept, but never as urgent as what runs now.
  // A secret in the source is out whether or not the code around it runs. One that is logged is not.
  const inFunctions = pending.filter((p) => (!p.tags.includes("secrets") || p.tags.includes("crypto") || p.tags.includes("logging")) && SOURCE_FILE.test(p.filePath));
  if (inFunctions.length > 0) {
    const trees = new Map<string, SourceTree>([...moduleFactsList, ...(options.alreadyChecked ?? []).map((p) => p.facts)].map((f) => [f.filePath, f]));
    const offsets = new Map<string, number[]>();
    const offsetOf = (p: PendingFinding): number => {
      let starts = offsets.get(p.filePath);
      if (!starts) offsets.set(p.filePath, (starts = lineStarts(trees.get(p.filePath)?.sourceText ?? "")));
      return (starts[p.line - 1] ?? 0) + p.column - 1;
    };
    const placed = inFunctions.map((pendingFinding) => ({ pendingFinding, filePath: pendingFinding.filePath, offset: offsetOf(pendingFinding) }));
    const textsOf = async function* (paths: readonly string[]): AsyncGenerator<{ filePath: string; text: string }> {
      for (const filePath of paths) {
        const text = trees.get(filePath)?.sourceText ?? (await readText(filePath).catch(() => null));
        if (text !== null) yield { filePath, text };
      }
    };
    const uncalled = await findUncalled(placed, {
      trees,
      sources: async function* () {
        yield* textsOf(options.only !== undefined ? await globSourceFiles() : files);
      },
      parse: (filePath, text) => {
        const { program } = parseSource(filePath, text);
        attachParents(program);
        return program;
      },
      others: async function* () {
        for await (const { text } of textsOf(await globOtherFiles())) yield text;
      },
      isShared: (options.workspacePackages?.size ?? 0) > 1 || (await isPartOfWorkspace(rootDirectory)),
    });
    for (const [{ pendingFinding }, name] of uncalled) {
      pendingFinding.uncalled = name;
      pendingFinding.confidence = "low";
      if (!effectiveSeverity.has(pendingFinding.ruleId)) pendingFinding.severity = "warn";
    }
  }

  // Per-path overrides: re-severity or drop findings for files matching an
  // `overrides[].files` glob. Applied as a post-pass so it re-severities or
  // silences diagnostics that already ran (it cannot enable a globally-off one).
  let effectivePending = pending;
  if ((config.overrides?.length ?? 0) > 0) {
    const perFile = new Map<string, ReturnType<typeof settingsForFile>>();
    effectivePending = [];
    for (const p of pending) {
      let settings = perFile.get(p.normalizedFilePath);
      if (!settings) {
        settings = settingsForFile(config, p.normalizedFilePath);
        perFile.set(p.normalizedFilePath, settings);
      }
      const s = settings[p.ruleId];
      if (s === "off") continue;
      effectivePending.push(s === "warn" || s === "error" ? { ...p, severity: s } : p);
    }
  }

  const astFindings = effectivePending.map(finalize);

  // Phase C — whole-tree text scan (secrets in .env / config / CI files).
  let textFindings: Finding[] = [];
  const activeText =
    options.secrets === false
      ? []
      : selectTextDiagnostics(ALL_TEXT_DIAGNOSTICS, config, ignoredTags, project.capabilities);
  const textDiagnosticsRun = activeText.length;
  // The hook reports the text phase too: a consumer asking "did the k8s
  // resource-limits rule run?" must not be told "no" because that rule happens
  // to be a text diagnostic rather than an AST one.
  options.onDiagnosticsSelected?.(activeText.map((d) => d.id));
  {
    if (activeText.length > 0) {
      textFindings = await runTextScan(rootDirectory, {
        textDiagnostics: activeText,
        config,
        ignoredTags,
        capabilities: project.capabilities,
        deadlineEpochMs: options.deadlineEpochMs,
        only: options.only,
        exclude: options.exclude,
        keep: checkouts.keep,
        onTimeout: () => {
          timedOut = true;
        },
      });
    }
  }
  if (options.textOnly) {
    // `eslint.config.js` and `.eslintrc.js` belong at a root and are nobody's application.
    const unread = (await globSourceFiles()).filter((f) => !/\.config\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/.test(f));
    if (unread.length > 0) {
      const names = unread.map((f) => relative(rootDirectory, f).split(sep).join("/"));
      noticeOnce(
        `${unread.length} source file(s) belong to no workspace package and were not checked: ${names.slice(0, 3).join(", ")}${unread.length > 3 ? ", …" : ""}. ` +
          "Scan the whole folder as one project with --no-workspaces.",
      );
    }
  }
  if (!options.textOnly && checkouts.left.size > 0) {
    const left = [...checkouts.left].sort();
    noticeOnce(
      `not scanning ${left.length} git worktree(s) inside ${rootDirectory}: ${left.slice(0, 3).join(", ")}${left.length > 3 ? ", …" : ""}. ` +
        "Each one is a second copy of this code. Scan it by path.",
    );
  }

  if (crashed.size > 0) {
    noticeOnce(`${crashed.size} check(s) crashed on part of ${rootDirectory} and reported nothing there: ${[...crashed].sort().join(", ")}. This is a bug in node-doctor; --verbose shows the error.`);
  }

  // Provenance (§104): the inputs that determine this output. The ruleset is
  // recorded as the very list the hash is computed from, so the two can never
  // disagree — and so `node-doctor drift` can name the rule that changed rather
  // than only reporting that something did.
  const ruleset = [
    ...diagnostics.map((d) => `${d.id}:${effectiveSeverity.get(d.id) ?? d.severity}`),
    ...activeText.map((d) => `${d.id}:${effectiveSeverity.get(d.id) ?? d.severity}`),
  ].sort();
  const rulesetHash = createHash("sha256").update(ruleset.join("\n")).digest("hex").slice(0, 16);
  const configHash = createHash("sha256").update(stableStringify(config)).digest("hex").slice(0, 16);
  const provenance: Provenance = {
    toolVersion: toolVersion(),
    rulesetHash,
    ruleset,
    configHash,
    capabilities: [...project.capabilities].sort(),
  };

  const findings = sortFindings([...astFindings, ...textFindings]);
  // With no source to spread them over, one Dockerfile finding would make the score 0.
  const score = calculateScore(findings, { totalLines: totalLines || LINES_WITHOUT_SOURCE });

  return {
    schemaVersion: SCHEMA_VERSION,
    provenance,
    project: {
      name: project.name,
      rootDirectory,
      capabilities: [...project.capabilities].sort(),
      analyzedFileCount,
      files: fileLines,
      totalLines,
      complete: parseFailures.length === 0 && !timedOut,
      // §161 — findings an inline directive silenced. They are absent from
      // `findings` exactly like a fixed finding, so the ratchet needs them to
      // avoid recording a suppression as a repair.
      suppressedKeys: [...suppressedKeys].sort(),
      parseFailures: parseFailures.sort((a, b) =>
        a.normalizedFilePath < b.normalizedFilePath ? -1 : a.normalizedFilePath > b.normalizedFilePath ? 1 : 0,
      ),
      ...(thirdPartyFiles.length > 0 ? { thirdPartyFiles: thirdPartyFiles.sort() } : {}),
    },
    diagnosticsRun: diagnostics.length + textDiagnosticsRun,
    diagnosticsAvailable: DIAGNOSTICS.length + ALL_TEXT_DIAGNOSTICS.length,
    findings,
    score,
  };
};
