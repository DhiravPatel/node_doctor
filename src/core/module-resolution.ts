/**
 * Which scanned file does an import name?
 *
 * Relative paths, `compilerOptions.paths` and `baseUrl` (through `extends` and
 * `references`), and the `"imports"` of the nearest `package.json` (`#services/x`).
 * The answer is always a file in the scanned set. A package from `node_modules`
 * resolves to nothing.
 */

import { dirname, join, resolve as resolvePath } from "node:path";
import { readSettingsFile } from "./safe-fs.ts";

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
  "/index.mjs",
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

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** The object in a JSON file, null when the file is missing, or undefined when it cannot be read as one. */
const readJson = (path: string): Json | null | undefined => {
  const raw = readSettingsFile(path);
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(stripJsonComments(raw));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

const stringsIn = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(stringsIn) : isObject(value) ? Object.values(value).flatMap(stringsIn) : [];

interface AliasRule {
  /** What comes before and after the `*`. A rule with no `*` matches exactly. */
  prefix: string;
  suffix: string;
  exact: boolean;
  /** Absolute `[before, after]` the `*`, tried in order. */
  targets: [string, string][];
}

const aliasRule = (pattern: string, targets: string[], base: string): AliasRule => {
  const [prefix, suffix] = pattern.split("*") as [string, string?];
  return {
    prefix,
    suffix: suffix ?? "",
    exact: suffix === undefined,
    targets: targets.map((t) => {
      const [head, tail] = t.split("*") as [string, string?];
      // `path.resolve` drops a trailing slash, and `./src/*` must stay `…/src/` + rest.
      return [resolvePath(base, head) + (head.endsWith("/") ? "/" : ""), tail ?? ""];
    }),
  };
};

/** Longest prefix first, as TypeScript and Node do. */
const byPrefix = (a: AliasRule, b: AliasRule): number => b.prefix.length - a.prefix.length;

interface PathConfig {
  baseUrl: string | null;
  paths: Json | null;
  /** What `paths` is relative to when there is no `baseUrl`. */
  pathsFrom: string;
}

/** `extends` chains are short; this only stops a loop. */
const MAX_EXTENDS = 6;

/** `left`: files this lookup may still read. A list in `extends` at every level multiplies. */
const readPathConfig = (file: string, depth = 0, left = { files: 50 }): PathConfig | null | undefined => {
  if (left.files-- <= 0) return undefined;
  const config = readJson(file);
  if (!config) return config;
  const directory = dirname(file);
  const merged: PathConfig = { baseUrl: null, paths: null, pathsFrom: directory };
  const inherit = (from: PathConfig | null | undefined): void => {
    if (from?.baseUrl) merged.baseUrl = from.baseUrl;
    if (from?.paths) Object.assign(merged, { paths: from.paths, pathsFrom: from.pathsFrom });
  };
  // A base config from a package (`@tsconfig/node20`) sets no paths into this project.
  const near = (path: string): string => resolvePath(directory, path);
  if (depth < MAX_EXTENDS) {
    for (const base of stringsIn(config.extends)) {
      if (base.startsWith(".")) inherit(readPathConfig(near(base), depth + 1, left) ?? readPathConfig(`${near(base)}.json`, depth + 1, left));
    }
  }
  const options = isObject(config.compilerOptions) ? config.compilerOptions : {};
  if (typeof options.baseUrl === "string") merged.baseUrl = near(options.baseUrl);
  if (isObject(options.paths)) Object.assign(merged, { paths: options.paths, pathsFrom: directory });
  // Vite's template keeps the options in `tsconfig.app.json` and only refers to it.
  if (!merged.paths && !merged.baseUrl && depth === 0 && Array.isArray(config.references)) {
    for (const reference of config.references) {
      const path = isObject(reference) && typeof reference.path === "string" ? reference.path : null;
      if (path?.endsWith(".json") && !merged.paths) inherit(readPathConfig(near(path), MAX_EXTENDS - 1, left));
    }
  }
  return merged;
};

/** Aliases declared by the `tsconfig.json`/`jsconfig.json` in `directory`, or null when it has none. */
const readTsAliases = (directory: string): AliasRule[] | null => {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const config = readPathConfig(join(directory, name));
    if (config === undefined) return null; // an unreadable config proves nothing
    if (config === null) continue;
    const rules = Object.entries(config.paths ?? {})
      .filter(([, targets]) => Array.isArray(targets))
      .map(([pattern, targets]) => aliasRule(pattern, stringsIn(targets), config.baseUrl ?? config.pathsFrom))
      .sort(byPrefix);
    // With `baseUrl`, `import "services/user"` is a path from there.
    if (config.baseUrl) rules.push(aliasRule("*", ["./*"], config.baseUrl + "/"));
    return rules.length > 0 ? rules : null;
  }
  return null;
};

const BUILD_OUTPUT_RE = /^\.\/(?:dist|build|lib|out)\//;

/** `"imports"` of the `package.json` in `directory`. Empty when it has none, null when there is no such file. */
const readPackageImports = (directory: string): AliasRule[] | null => {
  const manifest = readJson(join(directory, "package.json"));
  if (!manifest) return null;
  if (!isObject(manifest.imports)) return [];
  return Object.entries(manifest.imports)
    .map(([pattern, target]) => {
      const targets = stringsIn(target).filter((t) => t.startsWith("."));
      // `./dist/services/*.js` is compiled from `./src/services/*.ts`.
      return aliasRule(pattern, [...targets, ...targets.filter((t) => BUILD_OUTPUT_RE.test(t)).map((t) => t.replace(BUILD_OUTPUT_RE, "./src/"))], directory);
    })
    .sort(byPrefix);
};

/** Look up a per-directory setting in the nearest directory that has one, no higher than `root`. */
const nearest = (root: string, read: (directory: string) => AliasRule[] | null): ((directory: string) => AliasRule[]) => {
  const known = new Map<string, AliasRule[]>();
  const find = (directory: string): AliasRule[] => {
    let rules = known.get(directory);
    if (!rules) {
      const parent = dirname(directory);
      rules = read(directory) ?? (directory === root || parent === directory || !directory.startsWith(root) ? [] : find(parent));
      known.set(directory, rules);
    }
    return rules;
  };
  return find;
};

/** Resolve specifiers against `files`. Configs are searched no higher than `rootDirectory`. */
export const createImportResolver = (
  rootDirectory: string,
  files: { has(path: string): boolean; keys(): Iterable<string> },
): ((specifier: string, fromFile: string) => string | null) => {
  const root = resolvePath(rootDirectory);
  const tsAliases = nearest(root, readTsAliases);
  const packageImports = nearest(root, readPackageImports);

  const probeWith = (base: string, find: (path: string) => string | null): string | null => {
    for (const suffix of CANDIDATE_SUFFIXES) {
      const hit = find(base + suffix);
      if (hit) return hit;
    }
    // NodeNext writes `./x.js` for a `./x.ts` source.
    const bare = base.replace(/\.(?:js|mjs|cjs|jsx)$/i, "");
    if (bare !== base) {
      for (const suffix of CANDIDATE_SUFFIXES.slice(1)) {
        const hit = find(bare + suffix);
        if (hit) return hit;
      }
    }
    return null;
  };

  // `./app/services` for a folder named `Services` works on macOS and Windows.
  let folded: Map<string, string | null> | null = null;
  const ignoringCase = (path: string): string | null => {
    if (!folded) {
      folded = new Map();
      // Two files that differ only in case: neither is the obvious answer.
      for (const file of files.keys()) folded.set(file.toLowerCase(), folded.has(file.toLowerCase()) ? null : file);
    }
    return folded.get(path.toLowerCase()) ?? null;
  };
  const exactly = (path: string): string | null => (files.has(path) ? path : null);

  const candidates = (specifier: string, directory: string): string[] => {
    if (specifier.startsWith(".")) return [resolvePath(directory, specifier)];
    const out: string[] = [];
    for (const rule of [...(specifier.startsWith("#") ? packageImports(directory) : []), ...tsAliases(directory)]) {
      const { prefix, suffix } = rule;
      if (rule.exact ? specifier !== prefix : specifier.length < prefix.length + suffix.length || !specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      const rest = rule.exact ? "" : specifier.slice(prefix.length, specifier.length - suffix.length);
      for (const [head, tail] of rule.targets) out.push(head + rest + tail);
    }
    return out;
  };

  const known = new Map<string, string | null>();
  return (specifier, fromFile) => {
    const directory = dirname(fromFile);
    const key = `${directory}\0${specifier}`;
    let answer = known.get(key);
    if (answer === undefined) {
      answer = null;
      const paths = candidates(specifier, directory);
      for (const find of [exactly, ignoringCase]) for (const path of paths) answer ??= probeWith(path, find);
      known.set(key, answer);
    }
    return answer;
  };
};
