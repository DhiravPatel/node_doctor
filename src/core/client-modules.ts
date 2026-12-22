/**
 * Modules that only ever run in a browser because only browser code imports them.
 *
 * A Next.js app keeps its API client in a plain module (`lib/api.ts`,
 * `app/settings/roles/api/roles.ts`) with nothing in its own text that says where
 * it runs: no directive, no hook, no `localStorage`. Its importers say it. When
 * every module that imports it is a `"use client"` component, a hook, or another
 * module already known to run in the browser, the bundler ships it to the browser
 * and nowhere else, and the rules about a long-lived server process (a fetch that
 * pins a pooled connection, a cache that grows for the life of the process) do
 * not describe it.
 *
 * Measured on the corpus: 62 `require-fetch-timeout` findings sat in Next.js
 * modules of this shape. In the sampled ones every importer carried `"use client"`.
 *
 * The test is deliberately one-sided. A module with no importers in the scanned
 * package (a route, a page, a server component, a package entry point) stays
 * server code. So does a module that one server file imports, even if a hundred
 * client files also do: Next.js runs it in both places. Type-only imports are
 * erased by the compiler and form no edge.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import type { FileContext } from "./file-context.ts";

export interface ModuleRecord {
  /** Absolute path. */
  filePath: string;
  /** The file's own context, from its path and text. */
  context: FileContext;
  /** Import specifiers that survive compilation (value imports, re-exports, `require`, `import()`). */
  specifiers: string[];
}

// `import x from "y"`, `import { a } from "y"`, `import "y"`, `export * from "y"`,
// `export { a } from "y"`. `import type …` and `export type …` are skipped; an
// import whose every specifier is `type` is kept as an edge, which can only make
// the result more conservative.
// The clause between the keyword and `from` is bounded, so a stray line that
// starts with `import` cannot make the scan quadratic.
const STATIC_IMPORT_RE = /^[ \t]*(?:import|export)\s+(?!type\s)(?:[^'";]{0,2000}?\sfrom\s*)?["']([^"'\n]+)["']/gm;
const DYNAMIC_IMPORT_RE = /\b(?:import|require)\(\s*["']([^"'\n]+)["']\s*\)/g;

/** Every runtime import specifier in `sourceText`, in order of first appearance. */
export const extractImportSpecifiers = (sourceText: string): string[] => {
  const out = new Set<string>();
  for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    for (let m = re.exec(sourceText); m !== null; m = re.exec(sourceText)) out.add(m[1]!);
  }
  return [...out];
};

const CANDIDATE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.jsx",
];

/** Strip `//` and `/* *\/` comments and trailing commas from JSONC, leaving strings intact. */
export const stripJsonComments = (text: string): string => {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
};

interface AliasRule {
  /** Specifier prefix before the `*`, e.g. `@/`. A rule with no `*` matches exactly. */
  prefix: string;
  exact: boolean;
  /** Absolute target prefixes, tried in order. */
  targets: string[];
}

/** `compilerOptions.paths` of the `tsconfig.json`/`jsconfig.json` in `directory`, or null when it has none. */
const readAliasRules = (directory: string): AliasRule[] | null => {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    let raw: string;
    try {
      raw = readFileSync(join(directory, name), "utf8");
    } catch {
      continue;
    }
    let config: { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
    try {
      config = JSON.parse(stripJsonComments(raw));
    } catch {
      return null; // an unreadable config proves nothing
    }
    const paths = config.compilerOptions?.paths;
    if (!paths) return null;
    const base = resolvePath(directory, config.compilerOptions?.baseUrl ?? ".");
    const rules: AliasRule[] = [];
    for (const [pattern, targets] of Object.entries(paths)) {
      if (!Array.isArray(targets)) continue;
      const star = pattern.indexOf("*");
      rules.push({
        prefix: star === -1 ? pattern : pattern.slice(0, star),
        exact: star === -1,
        targets: targets
          .filter((t): t is string => typeof t === "string")
          .map((t) => {
            const head = star === -1 || !t.includes("*") ? t : t.slice(0, t.indexOf("*"));
            // `path.resolve` drops a trailing slash, and `./src/*` must stay `…/src/` + rest.
            return resolvePath(base, head) + (head.endsWith("/") ? "/" : "");
          }),
      });
    }
    // Longest prefix first, as TypeScript does.
    return rules.sort((a, b) => b.prefix.length - a.prefix.length);
  }
  return null;
};

/**
 * Resolve specifiers against the set of scanned files. Relative specifiers, and
 * aliases from the nearest `tsconfig.json`/`jsconfig.json` that declares `paths`
 * (searched no higher than `rootDirectory`). A bare package name resolves to
 * nothing: it is outside the scanned code.
 */
export const createImportResolver = (
  rootDirectory: string,
  files: ReadonlySet<string>,
): ((specifier: string, fromFile: string) => string | null) => {
  const root = resolvePath(rootDirectory);
  const aliasByDirectory = new Map<string, AliasRule[] | null>();

  const aliasesFor = (directory: string): AliasRule[] | null => {
    if (aliasByDirectory.has(directory)) return aliasByDirectory.get(directory)!;
    const own = readAliasRules(directory);
    const parent = dirname(directory);
    const answer = own ?? (directory === root || parent === directory || !directory.startsWith(root) ? null : aliasesFor(parent));
    aliasByDirectory.set(directory, answer);
    return answer;
  };

  const probe = (base: string): string | null => {
    for (const suffix of CANDIDATE_SUFFIXES) {
      if (files.has(base + suffix)) return base + suffix;
    }
    // NodeNext writes `./x.js` for a `./x.ts` source.
    const bare = base.replace(/\.(?:js|mjs|cjs|jsx)$/i, "");
    if (bare !== base) {
      for (const suffix of CANDIDATE_SUFFIXES.slice(1)) if (files.has(bare + suffix)) return bare + suffix;
    }
    return null;
  };

  return (specifier, fromFile) => {
    if (specifier.startsWith(".")) return probe(resolvePath(dirname(fromFile), specifier));
    for (const rule of aliasesFor(dirname(fromFile)) ?? []) {
      if (rule.exact ? specifier !== rule.prefix : !specifier.startsWith(rule.prefix)) continue;
      const rest = rule.exact ? "" : specifier.slice(rule.prefix.length);
      for (const target of rule.targets) {
        const hit = probe(target + rest);
        if (hit) return hit;
      }
    }
    return null;
  };
};

/**
 * The `"source"` modules whose every importer runs in the browser, directly or
 * through other such modules. Computed as a least fixpoint, so two modules that
 * import only each other are never promoted on the strength of that cycle alone.
 */
export const findClientOnlyModules = (
  records: readonly ModuleRecord[],
  resolve: (specifier: string, fromFile: string) => string | null,
): Set<string> => {
  const importers = new Map<string, Set<string>>();
  for (const r of records) {
    for (const spec of r.specifiers) {
      const target = resolve(spec, r.filePath);
      if (target === null || target === r.filePath) continue;
      let set = importers.get(target);
      if (!set) importers.set(target, (set = new Set()));
      set.add(r.filePath);
    }
  }

  const inBrowser = new Set(records.filter((r) => r.context === "browser").map((r) => r.filePath));
  const promoted = new Set<string>();

  for (let changed = true; changed; ) {
    changed = false;
    for (const r of records) {
      if (r.context !== "source" || promoted.has(r.filePath)) continue;
      const from = importers.get(r.filePath);
      if (!from || from.size === 0) continue;
      if ([...from].every((f) => inBrowser.has(f))) {
        promoted.add(r.filePath);
        inBrowser.add(r.filePath);
        changed = true;
      }
    }
  }
  return promoted;
};
