/**
 * Classify a source file by role so the engine can relax noise diagnostics that
 * are legitimate in some contexts. A `console.log` is a smell in a request
 * handler but perfectly normal in a test or a CLI script.
 */

export type FileContext = "test" | "script" | "source";

/**
 * Test locations. Beyond `*.test.*`/`*.spec.*` and `test(s)/`, this covers the
 * end-to-end conventions the corpus actually uses — NestJS `*.e2e-spec.ts`,
 * `e2e/`, `playwright/`, `cypress/`, and `*.integration-test.ts`. Measured: 813
 * findings sat in files of exactly those shapes (cal.com's e2e suite alone is
 * hundreds of files) and were being judged as production code.
 *
 * Hyphenated suffixes (`-test.ts`) are deliberately NOT matched: `ab-test.ts`
 * and `speed-test.ts` are plausible production modules.
 */
const TEST_PATH =
  /(^|\/)(__tests__|__mocks__|__specs__|e2e|playwright|cypress)(\/|$)|\.(test|spec|e2e|e2e-spec|integration-test)\.[cm]?[jt]sx?$|(^|\/)tests?\//i;
const SCRIPT_PATH = /(^|\/)(bin|cli|scripts?)\//i;
const CLI_FILE = /(^|\/)cli\.[cm]?[jt]s$/i;

/** Classify a file from its (forward-slash) path and its source. */
export const classifyFileContext = (normalizedPath: string, sourceText: string): FileContext => {
  if (TEST_PATH.test(normalizedPath)) return "test";
  if (sourceText.startsWith("#!") || SCRIPT_PATH.test(normalizedPath) || CLI_FILE.test(normalizedPath)) {
    return "script";
  }
  return "source";
};

/**
 * Diagnostics auto-relaxed (dropped) in a given file context. Kept small and
 * explicit — only diagnostics that are genuinely noise-not-defect in that role.
 */
const RELAXED_IN_CONTEXT: Record<FileContext, ReadonlySet<string>> = {
  test: new Set([
    "no-console-log-in-committed-code",
    // A fixture mints a unique idempotency/cache key per test ON PURPOSE, so
    // runs do not collide. Measured: 486 of 534 corpus findings were exactly this.
    "no-nondeterministic-stable-key",
    // Fixture setup creates rows one by one; there is no request to slow down.
    "no-query-in-loop",
  ]),
  script: new Set(["no-console-log-in-committed-code"]),
  source: new Set<string>(),
};

/** Is `ruleId` treated as noise (auto-dropped) in `context`? */
export const isRelaxedInContext = (ruleId: string, context: FileContext): boolean =>
  RELAXED_IN_CONTEXT[context].has(ruleId);
