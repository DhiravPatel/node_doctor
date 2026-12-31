/**
 * Classify a source file by role so the engine can relax noise diagnostics that
 * are legitimate in some contexts. A `console.log` is a smell in a request
 * handler but perfectly normal in a test or a CLI script.
 */

export type FileContext = "test" | "tooling" | "one-off" | "script" | "browser" | "source";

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

/**
 * `// ruleid: my-rule` above a line is how Semgrep and Opengrep mark the code a rule
 * must catch. A file with that mark is a sample for another scanner, vulnerable on
 * purpose and never run. Measured: 54 of 63 findings in one security tool.
 */
const SCANNER_SAMPLE = /^[ \t]*(?:\/\/|\/\*|\{\/\*)[ \t]*(?:todo)?ruleid:[ \t]*[\w.-]+/m;

const SCRIPT_PATH = /(^|\/)(bin|cli|scripts?)\//i;
const CLI_FILE = /(^|\/)cli\.[cm]?[jt]s$/i;

/**
 * Configuration a build or test tool loads on a developer's machine. A dev-server
 * middleware in `vite.config.js` has the shape of a request handler and serves
 * one person. Named tools only: `database.config.ts` ships with the server.
 */
const TOOL_CONFIG =
  /(^|\/)(?:vite|vitest|webpack|rollup|rolldown|tsup|esbuild|jest|playwright|cypress|next|nuxt|astro|svelte|tailwind|postcss|eslint|prettier|babel|metro|commitlint|stylelint|storybook|karma)(?:\.[\w-]+)*\.config\.[cm]?[jt]s$/i;

/**
 * Text that means the file runs on Node, whatever else it mentions: a builtin
 * import, a server-side environment read, or a browser-automation / server-side
 * DOM library whose callbacks merely LOOK like page code. `<script` catches a
 * server that renders HTML containing inline script.
 */
const NODE_EVIDENCE =
  /(?:from\s*|require\(\s*|import\(\s*|import\s+)["'](?:node:|(?:fs|fs\/promises|path|os|http|https|net|crypto|child_process|stream|url|util|zlib)["'])|\b(?:puppeteer|playwright|jsdom|cheerio)\b|<script|process\.env\.(?!NEXT_PUBLIC_|NODE_ENV\b|REACT_APP_|VITE_|EXPO_PUBLIC_|PUBLIC_)/;

/**
 * A guard for the server half of an isomorphic module: `typeof window ===
 * "undefined"`. It outweighs a hook or a `localStorage` read, which isomorphic
 * code also contains, but not a `"use client"` directive. Next.js pre-renders a
 * client component on the server, so a client module guards its browser globals
 * for that one pass; the directive still decides where its handlers and effects
 * run. Measured: both `"use client"` files flagged by `require-fetch-timeout`
 * were API clients that read `localStorage` behind exactly this guard.
 */
const ISOMORPHIC_GUARD = /typeof (?:window|document)\b/;

// `"use client"`, a stateful React hook, or a DOM/storage global.
// The block-comment branch must not be able to swallow `*/`: a lazy `[^]*?` there
// reads `/**//**/` as one comment or two, and hangs on a file that opens with many.
const USE_CLIENT = /^(?:\s|\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*["']use client["']/;
const REACT_HOOK_IMPORT =
  /import\s[^;"']*\b(?:useState|useEffect|useLayoutEffect|useRef|useReducer|useCallback|useMemo)\b[^;"']*from\s*["'](?:react|preact\/hooks)["']/;
const DOM_GLOBAL =
  /\b(?:localStorage|sessionStorage)\.|\bdocument\.(?:getElementById|querySelector|querySelectorAll|createElement|addEventListener|cookie)\b|\bwindow\.(?:location|addEventListener|open|localStorage)\b|\bself\.addEventListener\(\s*["'](?:fetch|install|activate)["']/;

/**
 * A program that does one job and exits: it calls its own entry point at the top
 * level, ends the process (or releases its client) when done, and starts nothing
 * that keeps it alive. Measured: enterprise-poss keeps its `backfill_*.ts` beside
 * the tenant schema, not under `scripts/`, and each was judged as request code.
 *
 * Read from the text, never the path: n8n's entire server lives in
 * `packages/cli/`. `main().catch(() => process.exit(1))` alone proves nothing,
 * because a queue consumer starts exactly that way; a SUCCESSFUL exit is needed.
 */
const RUNS_ITSELF = /^(?:void |await )?[A-Za-z_$][\w$]*\(\)(?:;|\s*\.(?:then|catch|finally)\(|[ \t]*$)/m;
const EXITS_WHEN_DONE =
  /process\.exit\(\s*0?\s*\)|\bfinally\b[^]{0,200}?\.(?:\$disconnect|disconnect|end|close|destroy)\(/;
const STAYS_ALIVE =
  /\.(?:listen|consume|subscribe|schedule)\(|\bSIG(?:TERM|INT)\b|\bsetInterval\(|new (?:Worker|CronJob)\(|\bserve\(/;

const isOneOffProgram = (sourceText: string): boolean =>
  // Most files hold neither word, and finding that out is far cheaper than the patterns.
  (sourceText.includes("process.exit(") || sourceText.includes("finally")) &&
  EXITS_WHEN_DONE.test(sourceText) && RUNS_ITSELF.test(sourceText) && !STAYS_ALIVE.test(sourceText);

/** Static assets a server hands to browsers: `public/js/app.js`. */
const STATIC_ASSET_PATH = /(^|\/)(public|webroot|wwwroot)\/.*\.m?js$/i;

const runsInBrowser = (normalizedPath: string, sourceText: string, browserPackage: boolean): boolean => {
  if (NODE_EVIDENCE.test(sourceText)) return false;
  if (USE_CLIENT.test(sourceText)) return true;
  // `typeof window` asks whether this is a browser. In a package that only ships to
  // browsers the answer is always yes; tests and prerendering are what it is there for.
  if (browserPackage) return true;
  if (ISOMORPHIC_GUARD.test(sourceText)) return false;
  return (
    STATIC_ASSET_PATH.test(normalizedPath) ||
    REACT_HOOK_IMPORT.test(sourceText) ||
    DOM_GLOBAL.test(sourceText)
  );
};

/**
 * Classify a file from its (forward-slash) path and its source. `browserPackage`
 * says the nearest manifest describes a browser app (see `browser-package.ts`);
 * a caller with no filesystem omits it and the file's own text decides.
 */
export const classifyFileContext = (
  normalizedPath: string,
  sourceText: string,
  browserPackage = false,
): FileContext => {
  if (TEST_PATH.test(normalizedPath) || (sourceText.includes("ruleid:") && SCANNER_SAMPLE.test(sourceText))) return "test";
  if (TOOL_CONFIG.test(normalizedPath)) return "tooling";
  if (isOneOffProgram(sourceText)) return "one-off";
  if (sourceText.startsWith("#!") || SCRIPT_PATH.test(normalizedPath) || CLI_FILE.test(normalizedPath)) {
    return "script";
  }
  if (runsInBrowser(normalizedPath, sourceText, browserPackage)) return "browser";
  return "source";
};

/**
 * Rules about what a long-lived, shared SERVER process can afford. None of them
 * describes a defect in code that serves one user, or that exits when done: a
 * browser enforces its own connection limits, a tab's module cache dies with the
 * tab, and comparing two strings the user already holds leaks nothing.
 */
const SERVER_PROCESS_RULES = [
  "require-fetch-timeout",
  "no-unbounded-promise-all",
  "no-unbounded-module-cache",
  "no-missing-stream-error-handler",
  "no-timing-unsafe-secret-compare",
  "no-unsafe-regexp-from-input",
];

/** Blocking the event loop matters when other requests are waiting on it. */
const SHARED_EVENT_LOOP_RULES = ["no-sync-io-in-request-path", "no-sync-io-reachable-from-handler"];

/**
 * Rules whose defect needs an ATTACKER, or production data behind it. A test
 * supplies its own input and signs with its own throwaway key: it interpolates a
 * table name into SQL, or encrypts with ECB to check that the server can decrypt
 * a payment gateway's payload. Rules about committed credentials are not here —
 * a real key leaks from a test file as well as from any other — and neither are
 * rules about plain bugs, which make a test lie.
 */
const ATTACK_ONLY_RULES = [
  "no-sql-template-interpolation",
  "no-exec-with-interpolation",
  "no-shell-command-from-input",
  "no-nosql-object-injection",
  "no-ssrf-unvalidated-url",
  "no-unsafe-archive-extraction",
  "no-unsafe-deserialization",
  "no-xss-in-html-response",
  "no-tainted-sink-via-helper",
  "no-path-traversal",
  "no-eval-with-input",
  "no-function-constructor-with-input",
  "no-vm-run-untrusted",
  "no-open-redirect",
  "no-prototype-pollution",
  "no-mass-assignment",
  "no-disabled-tls-verification",
  "no-weak-cipher",
  "no-weak-hash-for-password",
  "no-weak-password-hash-cost",
  "no-weak-crypto-parameters",
  "no-static-cipher-iv",
  "no-math-random-for-token",
  "no-predictable-security-token",
  "no-jwt-decode-as-verify",
  "jwt-missing-expiration",
  "require-jwt-algorithms-allowlist",
];

/** Infrastructure definitions under a test path are scanner fixtures; nothing deploys them. */
const INFRASTRUCTURE_RULES = [
  "no-public-cloud-storage",
  "no-open-security-group",
  "dockerfile-runs-as-root",
  "dockerfile-mutable-base-tag",
  "k8s-host-namespace",
  "k8s-privileged-container",
];

/** The process ends, and its cache with it; its output is the console. */
const SCRIPT_RULES = ["no-console-log-in-committed-code", "no-unbounded-module-cache"];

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
    "no-findmany-then-filter-in-js",
    ...SERVER_PROCESS_RULES,
    ...SHARED_EVENT_LOOP_RULES,
    ...ATTACK_ONLY_RULES,
    ...INFRASTRUCTURE_RULES,
    // Assigning `req.query` on a hand-built mock is not Express's getter.
    "no-express4-removed-api",
    "no-redos-prone-regex",
    "require-pagination-limit",
    "secret-in-env-fallback",
    "no-substring-host-check",
    // One small body or one short line, written by the test itself.
    "no-large-json-parse-in-request-path",
    "no-chunk-string-concat",
    // A mock is `async` because the thing it stands in for is. Measured: 3,835
    // of 4,937 corpus findings were test callbacks and fixtures.
    "no-dead-async",
  ]),
  tooling: new Set(["no-console-log-in-committed-code", ...SERVER_PROCESS_RULES, ...SHARED_EVENT_LOOP_RULES]),
  script: new Set(SCRIPT_RULES),
  // No request is waiting on a backfill, and one row at a time is how it reports
  // progress and resumes after a failure.
  "one-off": new Set([...SCRIPT_RULES, "no-query-in-loop"]),
  // A rejected promise in a tab logs an error; it does not take a process down.
  // An `async` click handler that never awaits is a style remark about a UI, and the
  // page works the same without it. Measured: 65 of 100 corpus findings were these.
  browser: new Set([...SERVER_PROCESS_RULES, "no-missing-catch-on-async-iife", "no-dead-async", "no-uncleared-module-interval"]),
  source: new Set<string>(),
};

/** Is `ruleId` treated as noise (auto-dropped) in `context`? */
export const isRelaxedInContext = (ruleId: string, context: FileContext): boolean =>
  RELAXED_IN_CONTEXT[context].has(ruleId);
