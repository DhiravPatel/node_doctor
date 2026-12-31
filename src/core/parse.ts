/**
 * The parser wrapper around oxc-parser.
 *
 *  - Chooses the right `lang`/`sourceType` from the file extension.
 *  - Returns the ESTree program plus a normalized list of parse errors.
 *  - Never throws on malformed input — a parse failure is a **coverage gap**,
 *    not a crash. Callers must treat `parseFailed: true` as "we could not read
 *    this file", never as "clean".
 */

import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { parseSync } from "oxc-parser";
import type { AstNode } from "./types.ts";

export interface ParseOutput {
  /** ESTree Program (possibly partial on error). */
  program: AstNode;
  /** oxc module record (static imports/exports), or undefined. */
  module: unknown;
  /** Comment nodes ({ type, value, start, end }). */
  comments: Array<{ type: string; value: string; start: number; end: number }>;
  /** True if any hard parse error occurred. */
  parseFailed: boolean;
  /** Human-readable parse error messages. */
  errors: string[];
  /** The chosen oxc `lang`. */
  lang: "js" | "jsx" | "ts" | "tsx";
}

/**
 * Map a file extension to oxc's `lang`. TypeScript files never allow JSX angle
 * syntax (it's a type assertion), so `.ts` must parse as `ts`. Plain `.js` is
 * parsed as `jsx` so a stray React file in a backend repo does not hard-fail.
 */
export const langForPath = (filePath: string): "js" | "jsx" | "ts" | "tsx" => {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return "ts";
  if (lower.endsWith(".jsx")) return "jsx";
  return "jsx"; // .js/.mjs/.cjs — jsx is a safe superset of plain JS
};

export const sourceTypeForPath = (filePath: string): "module" | "script" | "unambiguous" => {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".mjs") || lower.endsWith(".mts")) return "module";
  if (lower.endsWith(".cjs") || lower.endsWith(".cts")) return "script";
  return "unambiguous";
};

interface OxcError {
  severity?: string;
  message?: string;
  labels?: Array<{ start?: number }>;
}

const formatOxcError = (error: OxcError | string | null): string => {
  if (!error) return "parse error";
  if (typeof error === "string") return error;
  const msg = error.message || "parse error";
  const label = Array.isArray(error.labels) ? error.labels[0] : undefined;
  if (label && typeof label.start === "number") {
    return `${msg} (at offset ${label.start})`;
  }
  return msg;
};

/**
 * Any reported "Error" is a hard failure for coverage accounting; the caller still
 * gets the partial program.
 */
const hardErrorsOf = (errors: unknown): OxcError[] =>
  (Array.isArray(errors) ? (errors as OxcError[]) : []).filter((e) => !e || e.severity === undefined || e.severity === "Error");

/**
 * The nesting depth past which the native parser overflows its stack. A stack
 * overflow inside `parseSync` is a SIGSEGV — the process dies with no output,
 * taking the whole scan with it, and no `try`/`catch` can intercept it. So the
 * depth is measured cheaply on the raw text FIRST and such a file is declared a
 * parse failure, which is the honest answer anyway: we did not analyze it.
 *
 * Empirically the native limit sits near 5,000; 1,500 is far below anything
 * hand-written and still below the cliff for machine-generated output.
 */
const MAX_NESTING_DEPTH = 1500;

/**
 * Does the source nest brackets deeper than the parser can survive?
 *
 * This runs BEFORE parsing, so it cannot ask the AST — it counts characters.
 * To keep the count honest it skips the places brackets are not structure:
 * string and template literals, and both comment forms. Regex literals are not
 * skipped, because telling `/[(]/` from a division without a parser is exactly
 * the ambiguity that needs one; a file would need 1,500 net-unbalanced brackets
 * inside regexes to be mismeasured, which does not happen in practice.
 *
 * The error direction is the safe one anyway: over-counting declares a file
 * unparseable, which costs coverage on that file and never invents a finding.
 */
const exceedsNestingLimit = (sourceText: string): boolean => {
  let depth = 0;
  /**
   * For every template literal whose `${…}` hole we are currently inside, the
   * bracket depth the hole opened at. Returning to that depth means the hole
   * closed and template TEXT resumes — which is how nested templates stay
   * balanced instead of drifting.
   */
  const holeDepths: number[] = [];
  let inTemplateText = false;

  for (let i = 0; i < sourceText.length; i++) {
    const c = sourceText[i]!;

    if (inTemplateText) {
      if (c === "\\") {
        i++;
      } else if (c === "`") {
        inTemplateText = false;
      } else if (c === "$" && sourceText[i + 1] === "{") {
        holeDepths.push(depth);
        depth++;
        if (depth > MAX_NESTING_DEPTH) return true;
        inTemplateText = false;
        i++;
      }
      continue;
    }

    // Comments hold no structure.
    if (c === "/" && sourceText[i + 1] === "/") {
      const nl = sourceText.indexOf("\n", i + 2);
      if (nl === -1) return false;
      i = nl;
      continue;
    }
    if (c === "/" && sourceText[i + 1] === "*") {
      const end = sourceText.indexOf("*/", i + 2);
      if (end === -1) return false;
      i = end + 1;
      continue;
    }

    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      for (; i < sourceText.length; i++) {
        const s = sourceText[i]!;
        if (s === "\\") i++;
        else if (s === quote || s === "\n") break; // unterminated: let the parser judge
      }
      continue;
    }
    if (c === "`") {
      inTemplateText = true;
      continue;
    }

    if (c === "(" || c === "[" || c === "{") {
      depth++;
      if (depth > MAX_NESTING_DEPTH) return true;
    } else if (c === ")" || c === "]" || c === "}") {
      if (depth > 0) depth--;
      if (holeDepths.length > 0 && depth === holeDepths[holeDepths.length - 1]) {
        holeDepths.pop();
        inTemplateText = true;
      }
    }
  }
  return false;
};

/**
 * How much recursion a file COULD ask of the native parser, whatever its structure.
 *
 * Brackets are not the only thing that nests: `a=>a=>…`, `a?a:a?a:…`, `@@@…`,
 * `keyof keyof …` and `class a extends class a extends …` each killed the process
 * from a file under 50 KB. Every level of every such construct costs one of the
 * characters or words below, so their total over the raw text bounds the depth, and
 * no string, comment or regex can hide one. Weights are 12,000 divided by a depth
 * MEASURED to survive (3,000 for `<`, 12,000 for `=`; 1,500 for a `${`, which has two). A backslash is here because
 * the parser takes quadratic time over stray ones.
 *
 * On 21,440 first-party files of four large projects, about 1 in 1,000 reaches the
 * limit, and those are only checked (`refusedByTrial`), not refused.
 */
const RECURSION_LIMIT = 12_000;
const RECURSION_WORD_RE = /\b(?:extends|keyof|new|do|yield|else|infer|typeof|await)\b/g;
const CHARACTER_WEIGHT = new Float32Array(128);
for (const [characters, weight] of [["$", 5], ["<", 4], ["([{", 3], ["?@", 2], ["\\", 4], ["=:*", 1], [".", 0.5]] as const) {
  for (const c of characters) CHARACTER_WEIGHT[c.charCodeAt(0)] = weight;
}

const mayOverflowParser = (sourceText: string): boolean => {
  // Too short to reach the limit even if every character were `<`.
  if (sourceText.length * 4 < RECURSION_LIMIT) return false;
  let total = 0;
  for (let i = 0; i < sourceText.length; i++) {
    const code = sourceText.charCodeAt(i);
    if (code < 128) total += CHARACTER_WEIGHT[code]!;
    if (code === 62 && sourceText.charCodeAt(i - 1) === 61) total += 2; // `=>`
  }
  if (total > RECURSION_LIMIT) return true;
  for (const _ of sourceText.matchAll(RECURSION_WORD_RE)) total += 4;
  return total > RECURSION_LIMIT;
};

/**
 * What a trial may use. The limit is on CPU time, because a busy machine stretches wall
 * time without end: with a wall limit of 3 seconds, healthy files of a few thousand
 * lines came and went from the report with the load. A healthy trial needs a few tenths
 * of a second, most of it to start Node. The wall limit only stops waiting for a
 * process that is getting no CPU at all, and it proves nothing about the file.
 */
export const TRIAL_LIMITS = { cpuMs: 2_000, wallMs: 60_000, overruns: 2 };
/** Several passes read the same file; one that failed its trial must not cost the wait again. */
const failedTrials = new Map<string, string>();
/**
 * A folder full of files that each use up the limit is one attack, not many accidents.
 * After this many, a file that needs a trial is refused without one: the total cost is
 * bounded, and no file is ever judged by a shorter limit than another. An editor
 * session can last for days, so ten quiet minutes start a new count.
 */
let overruns = { count: 0, last: 0 };
const OVERRUNS_FORGOTTEN_AFTER_MS = 600_000;

/**
 * Parses stdin with some of the stack already used, as it will be in the real run. The
 * parser cannot be interrupted, so a second thread watches the CPU time. Each answer is
 * a word on stdout: an exit code alone also says "this process never got to the file".
 */
const TRIAL_SCRIPT = `
const [entry, name, lang, sourceType, cpuMs] = process.argv.slice(1);
const { parseSync } = await import(entry);
const { Worker } = await import("node:worker_threads");
const { writeSync } = await import("node:fs");
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const text = Buffer.concat(chunks).toString("utf8");
const watch = new Worker(\`
  const { writeSync } = require("node:fs");
  const { parentPort, workerData } = require("node:worker_threads");
  setInterval(() => {
    const { user, system } = process.cpuUsage();
    if ((user + system) / 1000 < workerData) return;
    writeSync(1, "slow");
    process.kill(process.pid, "SIGKILL");
  }, 50);
  parentPort.postMessage("watching");
\`, { eval: true, execArgv: [], workerData: Number(cpuMs) });
await new Promise((resolve, reject) => watch.once("message", resolve).once("error", reject));
const deeper = (n) => (n === 0 ? parseSync(name, text, { lang, sourceType, preserveParens: false }) : [deeper(n - 1)][0]);
try { deeper(2000); } catch {} // the real parse reports an error of its own
writeSync(1, "done");
process.exit(0);
`;

/** Sent from outside: the wall limit, a user, a system out of memory. A crash is another signal. */
const STOPPED_FROM_OUTSIDE = new Set(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"]);

type Trial = "fine" | "crash" | "slow" | "unknown";

const runTrial = (filePath: string, sourceText: string, lang: string, sourceType: string, wallMs: number): Trial => {
  const trial = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", TRIAL_SCRIPT, "--", import.meta.resolve("oxc-parser"), filePath, lang, sourceType, String(TRIAL_LIMITS.cpuMs)],
    { input: sourceText, cwd: tmpdir(), env: { ...process.env, NODE_OPTIONS: "" }, timeout: wallMs, stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  );
  const said = trial.stdout?.toString() ?? "";
  if (said.includes("slow")) return "slow";
  if (said.includes("done")) return "fine";
  if (trial.signal !== null) return STOPPED_FROM_OUTSIDE.has(trial.signal) ? "unknown" : "crash";
  // Not started at all, or a JavaScript error before the file was reached.
  return trial.status === null || trial.status === 1 ? "unknown" : "crash";
};

/** Parse in a throwaway process. Why the file must not be parsed here, or null when it is safe. */
const refusedByTrial = (filePath: string, sourceText: string, lang: string, sourceType: string): string | null => {
  const known = failedTrials.get(sourceText);
  if (known !== undefined) return known;
  if (performance.now() - overruns.last > OVERRUNS_FORGOTTEN_AFTER_MS) overruns.count = 0;
  if (overruns.count >= TRIAL_LIMITS.overruns) return `not analyzed: ${overruns.count} other files already kept the parser busy past its limit`;

  let trial = runTrial(filePath, sourceText, lang, sourceType, TRIAL_LIMITS.wallMs);
  if (trial === "unknown") trial = runTrial(filePath, sourceText, lang, sourceType, TRIAL_LIMITS.wallMs * 2);
  if (trial === "fine") return null;
  // Says nothing about the file, so it is not remembered against it.
  if (trial === "unknown") return "not analyzed: the check that it is safe to parse could not finish, which happens on a machine short of CPU or memory — run the scan again";

  let reason = "code nested so deeply that the parser cannot handle it — not analyzed";
  if (trial === "slow") {
    overruns = { count: overruns.count + 1, last: performance.now() };
    reason = `the parser needs more than ${TRIAL_LIMITS.cpuMs / 1000} s of CPU time for it — not analyzed`;
  }
  if (failedTrials.size >= 50) failedTrials.clear(); // an editor session can last for days
  failedTrials.set(sourceText, reason);
  return reason;
};

/**
 * Rules climb and descend the tree from many nodes, so their cost grows with the
 * SQUARE of its depth: 12,000 nested `a&&` took one 48 KB file past 24 seconds.
 */
const MAX_TREE_DEPTH = 3000;

/**
 * Syntax that is gone, or changes nothing, once the program runs: `x as T`, `x!`,
 * `x satisfies T`, `<T>x`, `f<T>`, and the node around an optional chain (its links
 * keep `optional`). A rule that asks "is this a call?" would otherwise have to look
 * through each of them, and every rule that forgot one was silenced by a cast.
 */
const NO_RUNTIME_EFFECT = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression",
]);

const isNode = (value: unknown): value is AstNode =>
  value !== null && typeof value === "object" && typeof (value as AstNode).type === "string";

/**
 * The value inside the wrappers. What the author wrote around it stays readable on it:
 * `castTypes` holds the removed types, which are children like any other, so a type
 * named only in a cast still counts as a use of its import; `nonNull` says there was a `!`.
 */
const withoutWrappers = (node: AstNode): AstNode => {
  if (!NO_RUNTIME_EFFECT.has(node.type)) return node;
  const types: AstNode[] = [];
  let nonNull = false;
  let inner = node;
  while (NO_RUNTIME_EFFECT.has(inner.type)) {
    if (inner.type === "TSNonNullExpression") nonNull = true;
    const type = (inner.typeAnnotation ?? inner.typeArguments) as AstNode | null | undefined;
    if (isNode(type)) types.push(type);
    inner = inner.expression as AstNode;
  }
  if (types.length > 0) inner.castTypes = types;
  if (nonNull) inner.nonNull = true;
  return inner;
};

/** A template with nothing to fill in is a string. */
const asStringLiteral = (node: AstNode): AstNode => {
  const text = (node.quasis as AstNode[])[0]?.value as { raw: string; cooked?: string | null } | undefined;
  if (node.expressions.length > 0 || typeof text?.cooked !== "string") return node;
  return { type: "Literal", value: text.cooked, raw: `\`${text.raw}\``, start: node.start, end: node.end };
};

/**
 * Brings the tree into the one form every rule reads, top down, before anything else
 * sees it. False when it is nested too deeply to be worked with.
 */
const normalizeTree = (root: AstNode): boolean => {
  const plain = (child: AstNode, key: string): AstNode => {
    const node = withoutWrappers(child);
    // A tag function is given the parts of its template, not one string. And a template
    // as a whole condition is a placeholder, which `no-constant-condition` leaves alone.
    if (node.type !== "TemplateLiteral" || key === "quasi" || key === "test") return node;
    const text = asStringLiteral(node);
    if (text !== node && node.castTypes) text.castTypes = node.castTypes;
    return text;
  };

  let level: AstNode[] = [root];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_TREE_DEPTH) return false;
    const next: AstNode[] = [];
    for (const node of level) {
      for (const key in node) {
        const value = node[key];
        if (typeof value !== "object" || value === null) continue;
        if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i++) if (isNode(value[i])) next.push((value[i] = plain(value[i], key)));
        } else if (typeof value.type === "string") {
          next.push((node[key] = plain(value, key)));
        }
      }
    }
    level = next;
  }
  return true;
};

/** Nothing written by hand comes near this; a file of 90 MB kept a scan busy for minutes. */
const MAX_SOURCE_LENGTH = 5_000_000;

const notAnalyzed = (lang: ParseOutput["lang"], reason: string): ParseOutput => ({
  program: { type: "Program", body: [], start: 0, end: 0 },
  module: undefined,
  comments: [],
  parseFailed: true,
  errors: [reason],
  lang,
});

/** Parse a single source string. Deterministic and side-effect free. */
export const parseSource = (filePath: string, sourceText: string): ParseOutput => {
  const lang = langForPath(filePath);
  const sourceType = sourceTypeForPath(filePath);

  // Guard before handing the text to the native parser: past its stack limit the
  // failure mode is process death, not an exception.
  if (sourceText.length > MAX_SOURCE_LENGTH) return notAnalyzed(lang, `larger than ${MAX_SOURCE_LENGTH / 1e6} million characters — not analyzed`);
  if (exceedsNestingLimit(sourceText)) {
    return notAnalyzed(
      lang,
      `nesting deeper than ${MAX_NESTING_DEPTH} brackets — not analyzed (the parser cannot handle it without crashing the process)`,
    );
  }
  if (mayOverflowParser(sourceText)) {
    const refused = refusedByTrial(filePath, sourceText, lang, sourceType);
    if (refused !== null) return notAnalyzed(lang, refused);
  }

  try {
    // Do not emit ParenthesizedExpression nodes; diagnostics never step through them.
    let result = parseSync(filePath, sourceText, { lang, sourceType, preserveParens: false });
    let hardErrors = hardErrorsOf(result.errors);
    let program = result.program as unknown as AstNode;

    // Node runs a CommonJS file inside a function, so `if (locked) return;` at its top
    // level is legal. A file with `import` or `export` in it is not CommonJS.
    if (hardErrors.length > 0 && sourceType !== "module" && program.sourceType === "script") {
      const wrapped = parseSync(filePath, sourceText, { lang, sourceType: "commonjs", preserveParens: false });
      const remaining = hardErrorsOf(wrapped.errors);
      if (remaining.length < hardErrors.length) {
        result = wrapped;
        hardErrors = remaining;
        program = wrapped.program as unknown as AstNode;
      }
    }

    if (!normalizeTree(program)) return notAnalyzed(lang, `code nested more than ${MAX_TREE_DEPTH} levels deep — not analyzed`);

    return {
      program,
      module: result.module,
      comments: Array.isArray(result.comments)
        ? (result.comments as ParseOutput["comments"])
        : [],
      parseFailed: hardErrors.length > 0,
      errors: hardErrors.map(formatOxcError),
      lang,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown parse error";
    return notAnalyzed(lang, message);
  }
};
