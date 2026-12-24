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
import { childNodes } from "./walk.ts";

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
 * limit, and those are only checked (`survivesParsing`), not refused.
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

/** A second after the first file that fails or takes that long: a folder full of such files is one attack, not many accidents. */
let trialTimeoutMs = 3_000;
/** Several passes read the same file; one that failed its trial must not cost the wait again. */
const failedTrials = new Set<string>();

/** Parses stdin with some of the stack already used, as it will be in the real run. */
const TRIAL_SCRIPT = `
const [entry, name, lang, sourceType] = process.argv.slice(1);
const { parseSync } = await import(entry);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const text = Buffer.concat(chunks).toString("utf8");
const deeper = (n) => (n === 0 ? parseSync(name, text, { lang, sourceType, preserveParens: false }) : [deeper(n - 1)][0]);
deeper(2000);
`;

/** Parse in a throwaway process. A crash or a hang there is an answer, not the end of the scan. */
const survivesParsing = (filePath: string, sourceText: string, lang: string, sourceType: string): boolean => {
  if (failedTrials.has(sourceText)) return false;
  const started = performance.now();
  const trial = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", TRIAL_SCRIPT, "--", import.meta.resolve("oxc-parser"), filePath, lang, sourceType],
    { input: sourceText, cwd: tmpdir(), env: { ...process.env, NODE_OPTIONS: "" }, timeout: trialTimeoutMs, stdio: ["pipe", "ignore", "ignore"], windowsHide: true },
  );
  // A JavaScript error (exit 1) is one the real parse reports itself.
  const survived = trial.signal === null && (trial.status === 0 || trial.status === 1);
  if (performance.now() - started > 1_000) trialTimeoutMs = 1_000;
  if (!survived) {
    if (failedTrials.size >= 50) failedTrials.clear(); // an editor session can last for days
    failedTrials.add(sourceText);
  }
  return survived;
};

/**
 * Rules climb and descend the tree from many nodes, so their cost grows with the
 * SQUARE of its depth: 12,000 nested `a&&` took one 48 KB file past 24 seconds.
 */
const MAX_TREE_DEPTH = 3000;

const treeTooDeep = (root: AstNode): boolean => {
  let level: AstNode[] = [root];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_TREE_DEPTH) return true;
    const next: AstNode[] = [];
    for (const node of level) for (const child of childNodes(node)) next.push(child);
    level = next;
  }
  return false;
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
  if (mayOverflowParser(sourceText) && !survivesParsing(filePath, sourceText, lang, sourceType)) {
    return notAnalyzed(lang, "code nested so deeply that the parser cannot handle it — not analyzed");
  }

  try {
    const result = parseSync(filePath, sourceText, {
      lang,
      sourceType,
      // Do not emit ParenthesizedExpression nodes; diagnostics never step through them.
      preserveParens: false,
    });

    const errors: OxcError[] = Array.isArray(result.errors) ? (result.errors as OxcError[]) : [];
    // Treat any reported "Error"-severity finding as a hard failure for
    // coverage accounting, but still hand back the partial program.
    const hardErrors = errors.filter(
      (e) => !e || e.severity === undefined || e.severity === "Error",
    );

    const program = result.program as unknown as AstNode;
    if (treeTooDeep(program)) return notAnalyzed(lang, `code nested more than ${MAX_TREE_DEPTH} levels deep — not analyzed`);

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
