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
