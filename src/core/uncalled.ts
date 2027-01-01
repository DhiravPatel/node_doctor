/**
 * Findings in functions that nothing calls.
 *
 * Old code is often left standing: its route is commented out, or its only call sits under
 * `if (false)`. What is wrong in it is still wrong, and it is one uncommented line away
 * from running, so the finding stays. But it harms nobody today, and it should not stand
 * between a real problem and its reader.
 *
 * The claim is only what can be checked: outside its own body, nothing in the project
 * mentions the name, in code, in a string (`"users.list"` is a route) or in a file of
 * another kind. A mention inside a function that is itself never called runs nothing, and
 * the label then names the function at the start of that chain. Names that a framework
 * calls by convention, methods of a class that implements something or extends a class
 * from a package, and decorated methods are never claimed by their name.
 *
 * A method called `insert` is mentioned everywhere. For that one the files that import its
 * class are read: none of them may do anything with the class but use its other members.
 */

import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import fg from "fast-glob";
import type { AstNode } from "./types.ts";
import { isFunctionLike, rootObjectName } from "./ast.ts";
import { BUILTIN_IGNORES } from "./config.ts";
import { mapPool } from "./pool.ts";
import { readSettingsFile, readText } from "./safe-fs.ts";
import { resolveScopes, type ScopeResolver } from "./scope.ts";
import { walk } from "./walk.ts";

/** A parsed file. */
export interface SourceTree {
  filePath: string;
  sourceText: string;
  program: AstNode;
  /** Its variables, when somebody has worked them out already. */
  scope?: ScopeResolver;
}

interface Named {
  name: string;
  /** The identifier that gives the name. */
  key: AstNode;
  /** Everything from the name to the end of the body: what is said in there is the function itself. */
  whole: AstNode;
  /** Can another package see it? */
  exported: boolean;
  /** Can no other file see it? Then only this one is asked about it, and no name is too common for that. */
  local?: boolean;
  /** The class its class extends. Only one written in this project cannot be what calls it unseen. */
  base?: string;
  /** The class, for a method. */
  owner?: AstNode;
}

/** Called by a framework, a runner or a tool that knows the name. */
const BY_CONVENTION =
  /^(?:constructor|default|main|run|up|down|boot|register|ready|start|stop|shutdown|bootstrap|setup|teardown|install|activate|deactivate|init|initialize|handler|handle|execute|invoke|exec|process|render|loader|action|middleware|config|schema|resolve|validate|authorize|rules|messages|transform|serialize|toJSON|toString|valueOf|index|show|store|create|update|destroy|edit|delete|remove|get|set|head|options|patch|post|put|next|close|open|connect|disconnect|dispose|metadata|viewport|revalidate|load|links|meta|headers|actions|proxy|shouldRevalidate|clientLoader|clientAction|handleError|handleFetch|handleSummary|GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|generate[A-Z]\w*|get(?:Server|Static|Initial)(?:SideProps|Props|Paths))$|^(?:on|before|after|ng|componentDid|componentWill)[A-Z_]/;
const SHORTEST = 4;

const nameOf = (node: AstNode | null | undefined): string | null =>
  node?.type === "Identifier" ? (node.name as string) : node?.type === "Literal" && typeof node.value === "string" && /^[\w$]+$/.test(node.value) ? node.value : null;

/** `exports.load = …`, `module.exports.load = …`, `module.exports = …` */
const isExportsPath = (node: AstNode | null | undefined): boolean =>
  (node?.type === "Identifier" && node.name === "exports") ||
  (node?.type === "MemberExpression" && !node.computed && node.object?.type === "Identifier" && node.object.name === "module" && node.property?.name === "exports");

/** The name this function can be called by, when the project would have to write it out to call it. */
const definedName = (fn: AstNode): Named | null => {
  const holder = fn.parent;
  if (fn.type === "FunctionDeclaration") return fn.id && fn.parent?.type !== "ExportDefaultDeclaration" ? { name: fn.id.name, key: fn.id, whole: fn, exported: /^Export/.test(fn.parent?.type ?? "") } : null;
  if (!holder) return null;
  if (holder.type === "VariableDeclarator" && holder.init === fn && holder.id?.type === "Identifier") {
    return { name: holder.id.name, key: holder.id, whole: holder, exported: /^Export/.test(holder.parent?.parent?.type ?? "") };
  }
  if ((holder.type === "MethodDefinition" || holder.type === "PropertyDefinition") && holder.value === fn && !holder.computed) {
    const owner = holder.parent?.parent;
    const name = nameOf(holder.key);
    const base = owner?.superClass as AstNode | null | undefined;
    if (!name || !owner || (base && base.type !== "Identifier") || (owner.implements as unknown[] | undefined)?.length || (holder.decorators as unknown[] | undefined)?.length) return null;
    return { name, key: holder.key, whole: holder, exported: true, owner, ...(base ? { base: base.name as string } : {}) };
  }
  if (holder.type === "AssignmentExpression" && holder.right === fn && holder.left?.type === "MemberExpression" && !holder.left.computed && isExportsPath(holder.left.object)) {
    return { name: holder.left.property.name, key: holder.left.property, whole: holder, exported: true };
  }
  if (holder.type === "Property" && holder.value === fn && !holder.computed && holder.parent?.parent?.type === "AssignmentExpression" && isExportsPath(holder.parent.parent.left)) {
    const name = nameOf(holder.key);
    return name ? { name, key: holder.key, whole: holder, exported: true } : null;
  }
  return null;
};

interface Exports {
  /** Does it export? If not, it may be a browser script, whose functions every other script sees. `require` proves nothing: Electron pages have it. */
  isModule: boolean;
  /** Declared first and handed on later: `export { load }`, `module.exports = { load }`. */
  handedOn: Set<string>;
}
const exportsOf = new WeakMap<AstNode, Exports>();

const readExports = (program: AstNode): Exports => {
  const known = exportsOf.get(program);
  if (known) return known;
  const isExport = (n: AstNode): boolean =>
    /^(?:Import|Export|TSExport)/.test(n.type) || (n.type === "ExpressionStatement" && n.expression.type === "AssignmentExpression" && (isExportsPath(n.expression.left) || isExportsPath(n.expression.left.object)));
  const found: Exports = { isModule: (program.body as AstNode[]).some(isExport), handedOn: new Set() };
  walk(program, {
    enter: (n) => {
      if (n.type === "Identifier" && isOnlyExported(n)) found.handedOn.add(n.name);
    },
  });
  exportsOf.set(program, found);
  return found;
};

const namedFunction = (fn: AstNode): Named | null => {
  const named = definedName(fn);
  if (!named || named.exported) return named;
  let top: AstNode = named.whole;
  let isNested = false;
  while (top.parent) {
    top = top.parent;
    isNested ||= isFunctionLike(top);
  }
  if (isNested) return { ...named, local: true };
  const { isModule, handedOn } = readExports(top);
  return handedOn.has(named.name) ? { ...named, exported: true } : { ...named, local: isModule };
};

/** `if (false) { … }`, `false && f()` */
const isSwitchedOff = (node: AstNode): boolean => {
  for (let n = node, by = n.parent; by; n = by, by = by.parent) {
    const test = by.type === "IfStatement" || by.type === "ConditionalExpression" ? by.test : by.type === "LogicalExpression" && by.operator === "&&" ? by.left : null;
    if (test?.type === "Literal" && test.value === false && n !== test && n !== by.alternate) return true;
    if (by.type === "FunctionDeclaration") return false;
  }
  return false;
};

/** Only hands the name on: `export { load }`, `module.exports = { load }`, `exports.load = load`. Under another name, it can be called by that one. */
const isOnlyExported = (id: AstNode): boolean => {
  const by = id.parent;
  if (by?.type === "ExportSpecifier") return by.parent?.source == null && nameOf(by.local) === nameOf(by.exported);
  if (by?.type === "Property" && !by.computed && nameOf(by.key) === nameOf(by.value) && by.parent?.parent?.type === "AssignmentExpression") return isExportsPath(by.parent.parent.left);
  if (by?.type === "MemberExpression" && by.property === id && !by.computed) return isExportsPath(by.object) && by.parent?.type === "AssignmentExpression" && by.parent.left === by;
  return by?.type === "AssignmentExpression" && by.right === id && by.left?.type === "MemberExpression" && isExportsPath(by.left.object) && nameOf(by.left.property) === id.name;
};

/** `import { load } from "./load"`, `const { load } = require("./load")`: what calls it says the name again. */
const isOnlyImported = (id: AstNode): boolean => {
  const by = id.parent;
  if (by?.type === "ImportSpecifier") return nameOf(by.imported) === nameOf(by.local);
  return by?.type === "Property" && by.shorthand === true && by.parent?.type === "ObjectPattern" && by.parent.parent?.type === "VariableDeclarator";
};

/**
 * Gives the name to something else, which calls nothing: another function or method of that
 * name, a member of an interface, a counter in a table (`{ syncOrders: 0 }`).
 */
const isOtherDefinition = (id: AstNode): boolean => {
  const by = id.parent;
  if (by?.type === "TSPropertySignature" || by?.type === "TSMethodSignature") return by.key === id && !by.computed;
  if (by?.type === "MethodDefinition" || by?.type === "TSAbstractMethodDefinition") return by.key === id && !by.computed && !(by.decorators as unknown[] | undefined)?.length;
  if (by?.type !== "Property" || by.key !== id || by.computed || by.shorthand || by.parent?.type !== "ObjectExpression") return false;
  return isFunctionLike(by.value) || (by.value?.type === "Literal" && typeof by.value.value === "number");
};

/** Could this value be something another file exports? That can be given any name here. */
const mayComeFromOutside = (value: AstNode): boolean => {
  let v: AstNode | null | undefined = value;
  while (v?.type === "AwaitExpression" || v?.type === "MemberExpression") v = v.type === "AwaitExpression" ? v.argument : v.object;
  return !v || v.type === "ImportExpression" || v.type === "Identifier" || v.type === "ThisExpression" || (v.type === "CallExpression" && v.callee?.type === "Identifier" && v.callee.name === "require");
};

const scopes = new WeakMap<AstNode, ScopeResolver>();
const scopeOf = (program: AstNode): ScopeResolver => {
  const scope = scopes.get(program) ?? resolveScopes(program);
  scopes.set(program, scope);
  return scope;
};

/**
 * What a bare name stands for in its file: the place of the function it belongs to, "other"
 * for a variable that only shares the name (`const removeForm = useRemoveForm()`), or null
 * when it may be anything.
 */
const standsFor = (id: AstNode, program: AstNode): number | "other" | null => {
  const by = id.parent;
  if (by?.type === "MemberExpression" && by.property === id && !by.computed) return null;
  if (by?.type === "Property" && by.key === id && !by.shorthand && !by.computed) return null;
  if (id.type !== "Identifier" || /^(?:MethodDefinition|PropertyDefinition|Import|Export|TS)/.test(by?.type ?? "")) return null;
  const binding = scopeOf(program).getBinding(id.name, id);
  // Browser scripts share their top level, and the last one loaded decides what a name is.
  if (!binding || (binding.scopeKind === "module" && !readExports(program).isModule)) return null;
  const { declNode } = binding;
  if (binding.kind === "function") return binding.rewritten ? null : declNode.start;
  const declared = declNode.parent;
  if (binding.kind === "param") return isFunctionLike(declared) ? "other" : null;
  if (binding.kind === "import" || declared?.type !== "VariableDeclarator" || declared.id !== declNode || !declared.init) return null;
  if (isFunctionLike(declared.init)) return binding.rewritten ? null : declared.start;
  return binding.rewritten || mayComeFromOutside(declared.init) ? null : "other";
};

/** `router.post("save_mapping", [Users, "saveAll"])`: the address of a route, which names its own handler. */
const isRoutePath = (node: AstNode): boolean => {
  const call = node.parent;
  if (call?.type !== "CallExpression" || call.arguments[0] !== node || !/^(?:get|post|put|patch|delete|head|options|any|all)$/.test(String(call.callee?.property?.name))) return false;
  const handler = call.arguments[1] as AstNode | undefined;
  return handler?.type === "ArrayExpression" && handler.elements.length === 2 && handler.elements[1]?.type === "Literal";
};

const WORD = /[A-Za-z_$][\w$]*/g;

/** Of these names, those said in a text. */
export const wordsIn = (text: string, names: ReadonlySet<string>): Set<string> => {
  const found = new Set<string>();
  for (const [word] of text.matchAll(WORD)) if (names.has(word)) found.add(word);
  return found;
};

/** The functions of a file, in the order they start, and for each the name it can be called by. */
const functionsOf = (program: AstNode): { fn: AstNode; named: Named }[] => {
  const out: { fn: AstNode; named: Named }[] = [];
  walk(program, {
    enter: (fn) => {
      const named = isFunctionLike(fn) ? namedFunction(fn) : null;
      if (named) out.push({ fn, named });
    },
  });
  return out;
};

const CLASS_HEAD = /\bclass\s+([A-Za-z_$][\w$]*)\s*(?:<[^{]*?>)?\s*(extends\b)?/g;
const IMPORT_FROM = /\bimport\s+([^;'"]+?)\s+from\s+["']([^"']+)["']/g;
/** `this[action](…)`: a method called by a name that is put together while the program runs. */
const CALLS_BY_NAME = /\bthis\s*\[/;

/** What a text says about the classes that are extended. */
class BaseClasses {
  private readonly names: ReadonlySet<string>;
  /** Classes written in the project that extend nothing and call nothing by a computed name. */
  private readonly plain = new Set<string>();
  /** Names that also mean something else: a class that extends another, or one from a package. */
  private readonly doubtful = new Set<string>();
  private readonly imported: { name: string; file: string }[] = [];
  private readonly files = new Map<string, Set<string>>();

  constructor(names: ReadonlySet<string>) {
    this.names = names;
  }

  read(filePath: string, text: string): void {
    if (this.names.size === 0 || wordsIn(text, this.names).size === 0) return;
    for (const [, name, parent] of text.matchAll(CLASS_HEAD)) {
      if (!this.names.has(name!)) continue;
      if (parent || CALLS_BY_NAME.test(text)) this.doubtful.add(name!);
      else this.plain.add(name!);
      const files = this.files.get(name!) ?? new Set<string>();
      this.files.set(name!, files.add(fileName(filePath)));
    }
    for (const [, clause, source] of text.matchAll(IMPORT_FROM)) {
      for (const name of wordsIn(clause!, this.names)) this.imported.push({ name, file: fileName(source!) });
    }
  }

  /** Is this name, wherever it is used, one plain class of the project? */
  isPlain(name: string): boolean {
    return this.plain.has(name) && !this.doubtful.has(name) && this.imported.every((i) => i.name !== name || this.files.get(name)!.has(i.file));
  }
}

/** `App/Helpers/AWSHelper.ts` → `AWSHelper` */
const fileName = (path: string): string => path.split(/[\\/]/).pop()!.replace(/\.[cm]?[jt]sx?$/, "");

/** The nearest folder at or above `dir` that is the root of a workspace. */
const workspaceRoot = async (from: string): Promise<string | null> => {
  for (let dir = from; !existsSync(join(dir, ".git")) && dirname(dir) !== dir; ) {
    dir = dirname(dir);
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const manifest = await readText(join(dir, "package.json")).catch(() => "");
    if (/"workspaces"\s*:/.test(manifest)) return dir;
  }
  return null;
};

/** Is this folder one package of a larger workspace? Then its exports have callers that a scan of it alone never sees. */
export const isPartOfWorkspace = async (root: string): Promise<boolean> => (await workspaceRoot(root)) !== null;

const packageDirs = new Map<string, string>();
/** The folder of the package a file belongs to: the nearest one with a `package.json` that names it. One that only sets `type` is no package. */
const packageOf = (filePath: string): string => {
  const dir = dirname(filePath);
  let found = packageDirs.get(dir);
  if (found === undefined) {
    found = /"name"\s*:/.test(readSettingsFile(join(dir, "package.json")) ?? "") || dirname(dir) === dir ? dir : packageOf(dir);
    packageDirs.set(dir, found);
  }
  return found;
};

interface Manifest {
  name?: string;
  private?: boolean;
  exports?: unknown;
  module?: unknown;
  types?: unknown;
  typings?: unknown;
  publishConfig?: unknown;
  main?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const readManifest = async (dir: string): Promise<Manifest> => {
  try {
    return (JSON.parse(await readText(join(dir, "package.json"))) ?? {}) as Manifest;
  } catch {
    return {};
  }
};

const dependenciesOf = (m: Manifest): Record<string, string> => ({ ...m.dependencies, ...m.devDependencies, ...m.peerDependencies, ...m.optionalDependencies });

/** Made to be installed by others, who call what it exports. An application has no reason to say where its types are. */
const isLibrary = (m: Manifest, inWorkspace: boolean): boolean =>
  m.private !== true && [m.exports, m.module, m.types, m.typings, m.publishConfig, inWorkspace ? m.main : undefined].some((field) => field !== undefined);

const CLIMBS_OUT = /["'`]((?:\.\.?\/)*\.\.\/[^"'`\n]*)["'`]/g;

const isBelow = (dir: string, path: string): boolean => path === dir || path.startsWith(dir + sep);

/** The paths written in this file, such as `"../../api/src/users"`, that lead into `dir`. */
const pathsInto = (dir: string, filePath: string, text: string): string[] => {
  if (!text.includes("../")) return [];
  const from = dirname(filePath);
  return [...text.matchAll(CLIMBS_OUT)].map(([, path]) => resolve(from, path!.replace(/\?.*$/, ""))).filter((path) => isBelow(dir, path));
};

const withoutExtension = (path: string): string => path.replace(/\.[cm]?[jt]sx?$/, "");

/** The folder that holds all the packages a package could be used by: the workspace, the repository, or else all that is scanned. */
const neighbourhood = async (dir: string, scanned: string): Promise<string> => {
  const workspace = await workspaceRoot(dir);
  if (workspace) return workspace;
  for (let at = dir; dirname(at) !== at; at = dirname(at)) if (existsSync(join(at, ".git"))) return at;
  return scanned;
};

/** The innermost folder that holds all these files. */
const folderOfAll = async (sources: AsyncIterable<{ filePath: string }>): Promise<string> => {
  let folder: string | undefined;
  for await (const { filePath } of sources) {
    folder ??= dirname(filePath);
    while (!isBelow(folder, filePath) && dirname(folder) !== folder) folder = dirname(folder);
  }
  return folder ?? sep;
};

/**
 * Which files of this package may another package, or anybody who installs it, load? An
 * application that no manifest names is loaded only through the paths that lead into it.
 */
const filesLoadedByOthers = async (dir: string, cwd: string): Promise<"all" | ReadonlySet<string>> => {
  const manifest = await readManifest(dir);
  if (isLibrary(manifest, true)) return "all";
  const options = { cwd, absolute: true, ignore: [...BUILTIN_IGNORES], followSymbolicLinks: false, suppressErrors: true };
  const elsewhere = async (globs: string[]): Promise<string[]> => (await fg(globs, options)).filter((path) => packageOf(path) !== dir);
  for (const path of await elsewhere(["**/package.json"])) {
    const dependencies = dependenciesOf(await readManifest(dirname(path)));
    if (manifest.name && (manifest.name in dependencies || Object.values(dependencies).some((from) => from.includes(`:${manifest.name}@`)))) return "all";
    if (pathsInto(dir, path, await readText(path).catch(() => "")).length > 0) return "all";
  }
  const loaded = new Set<string>();
  const sources = await elsewhere(["**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}", "**/tsconfig*.json"]);
  for (const targets of await mapPool(sources, 32, async (path) => pathsInto(dir, path, await readText(path).catch(() => "")))) {
    for (const target of targets) {
      const file = SOURCE_ENDINGS.map((ending) => withoutExtension(target) + ending).find((f) => existsSync(f));
      // A folder, an alias, or a file that passes on what other files export.
      if (!file || /\bexport\s*\*|\.\.\.\s*require\b/.test(await readText(file).catch(() => "export *"))) return "all";
      loaded.add(withoutExtension(target));
    }
  }
  return loaded;
};
const SOURCE_ENDINGS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];

export interface Placed {
  filePath: string;
  offset: number;
}

export interface UncalledOptions {
  /** The files the findings are in. */
  trees: ReadonlyMap<string, SourceTree>;
  /** Every source file of the project, parsed only if it has one of the names. */
  sources: () => AsyncIterable<{ filePath: string; text: string }>;
  parse: (filePath: string, text: string) => AstNode;
  /** Text of the files that are not source code: templates, workflow files, manifests. */
  others: () => AsyncIterable<string>;
  /** Other packages may call what this one exports. */
  isShared: boolean;
}

/** A function that may turn out to have no caller. Without its tree: thousands are looked at. */
interface Candidate {
  id: string;
  filePath: string;
  name: string;
  start: number;
  end: number;
  exported: boolean;
  local: boolean;
  base: string | undefined;
}

/** Which words may be in which source file. The project is asked many times, and its text read letter by letter once. */
class WordIndex {
  private readonly seen = new Map<string, Uint32Array>();
  private readonly hashes = new Map<string, number>();

  /** Of these names, those said in a text. May name one too many, where two words look alike. */
  said(filePath: string, text: string, names: Iterable<string>): Set<string> {
    let bits = this.seen.get(filePath);
    if (!bits) this.seen.set(filePath, (bits = WordIndex.read(text)));
    const found = new Set<string>();
    for (const name of names) {
      let hash = this.hashes.get(name);
      if (hash === undefined) this.hashes.set(name, (hash = WordIndex.hash(name)));
      if ((bits[(hash >>> 5) & (bits.length - 1)]! & (1 << (hash & 31))) !== 0 && text.includes(name)) found.add(name);
    }
    return found;
  }

  private static hash(word: string): number {
    let h = 0;
    for (let i = 0; i < word.length; i++) h = WordIndex.step(h, word.charCodeAt(i));
    return WordIndex.finish(h);
  }

  private static step(h: number, code: number): number {
    return (Math.imul(h, 31) + code) | 0;
  }

  private static finish(h: number): number {
    return Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 7;
  }

  private static read(text: string): Uint32Array {
    const bits = new Uint32Array(2 ** Math.max(4, Math.ceil(Math.log2(text.length / 64 + 1))));
    let h = 0;
    let inWord = false;
    for (let i = 0; i <= text.length; i++) {
      const c = i < text.length ? text.charCodeAt(i) : 0;
      if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36) {
        h = WordIndex.step(h, c);
        inWord = true;
      } else if (inWord) {
        const hash = WordIndex.finish(h);
        bits[(hash >>> 5) & (bits.length - 1)]! |= 1 << (hash & 31);
        h = 0;
        inWord = false;
      }
    }
    return bits;
  }
}

interface Mention {
  filePath: string;
  start: number;
  end: number;
  /** Where the function starts that this name stands for in its file, if that is known. */
  bound: number | null;
  /** `module.exports = load`: whoever loads the file can call it, by any name. */
  isWholeExport: boolean;
  /** The functions it sits in that could themselves be without a caller. None: it runs. */
  inside: Candidate[];
}

const candidateOf = (named: Named, filePath: string): Candidate | null => {
  const { name, whole, exported, local = false, base } = named;
  const isFrameworkName = BY_CONVENTION.test(name) || (base !== undefined && name.startsWith("_"));
  if (!local && (name.length < SHORTEST || isFrameworkName)) return null;
  return { id: `${filePath}:${whole.start}`, filePath, name, start: whole.start, end: whole.end, exported, local, base };
};

/** The functions around a node that could be without a caller. */
const candidatesAround = (node: AstNode, filePath: string): Candidate[] => {
  const out: Candidate[] = [];
  for (let n = node.parent; n; n = n.parent) {
    const named = isFunctionLike(n) ? namedFunction(n) : null;
    const candidate = named && candidateOf(named, filePath);
    if (candidate) out.push(candidate);
  }
  return out;
};

const isWholeExport = (id: AstNode): boolean => {
  const by = id.parent;
  return by?.type === "ExportDefaultDeclaration" || (by?.type === "AssignmentExpression" && by.right === id && by.left?.type === "MemberExpression" && !isExportsPath(by.left.object) && isExportsPath(by.left));
};

/** Two packages side by side. One inside the other may share its path aliases. */
const areSeparate = (a: string, b: string): boolean => !isBelow(a, b) && !isBelow(b, a);

/** Callers of callers are followed this far. */
const LONGEST_CHAIN = 6;

/** Who mentions whom, as far as the findings need it. */
class Callers {
  private readonly options: UncalledOptions;
  private readonly index: WordIndex;
  private readonly candidates = new Map<string, Candidate>();
  private readonly mentions = new Map<string, Mention[]>();
  private readonly namesakes = new Map<string, Candidate[]>();
  private readonly bases: BaseClasses;
  /** Names said by code that runs, in the package of every function that has the name: no more need be read about them. */
  private readonly running = new Set<string>();
  /** Reached in a way no mention shows. */
  readonly reached = new Set<string>();
  /** The whole export of a file that nothing loads. */
  readonly unloaded = new Set<string>();
  /** In a file that no other package loads. */
  readonly alone = new Set<string>();
  private idle = new Map<string, Candidate>();

  constructor(options: UncalledOptions, index: WordIndex, baseNames: ReadonlySet<string>) {
    this.options = options;
    this.index = index;
    this.bases = new BaseClasses(baseNames);
  }

  /** Read who mentions these functions, and then who mentions the functions those mentions are in. */
  async follow(first: readonly Candidate[]): Promise<void> {
    let next = first;
    for (let round = 0; round < LONGEST_CHAIN && next.length > 0; round++) {
      const names = new Set<string>();
      const locals = new Map<string, Set<string>>();
      for (const c of next) {
        if (this.candidates.has(c.id)) continue;
        this.candidates.set(c.id, c);
        if (!c.local) this.namesakes.set(c.name, [...(this.namesakes.get(c.name) ?? []), c]);
        if (!c.local) {
          // What was skipped since could be about this one.
          if (this.running.has(c.name)) this.reached.add(c.id);
          else if (!this.mentions.has(c.name)) names.add(c.name);
        } else {
          const here = locals.get(c.filePath) ?? new Set<string>();
          locals.set(c.filePath, here.add(c.name));
        }
      }
      for (const name of names) this.mentions.set(name, []);
      for await (const { filePath, text } of this.options.sources()) {
        if (round === 0) this.bases.read(filePath, text);
        const said = this.index.said(filePath, text, names);
        for (const name of said) if (this.running.has(name)) said.delete(name);
        const here = locals.get(filePath);
        if (said.size > 0 || here) this.readMentions(filePath, text, said, here);
      }
      next = this.unknownCallers();
    }
    this.settle();
  }

  private readMentions(filePath: string, text: string, names: ReadonlySet<string>, locals: ReadonlySet<string> | undefined): void {
    const program = this.options.trees.get(filePath)?.program ?? this.options.parse(filePath, text);
    const mention = (name: string, at: AstNode, bound: number | null = null): void => {
      const found: Mention = { filePath, start: at.start, end: at.end, bound, isWholeExport: isWholeExport(at), inside: candidatesAround(at, filePath) };
      if (names.has(name)) {
        this.mentions.get(name)!.push(found);
        if (bound === null && found.inside.length === 0 && !found.isWholeExport && this.allIn(packageOf(filePath), name)) this.running.add(name);
      }
      if (locals?.has(name)) {
        const list = this.mentions.get(localKey(filePath, name));
        if (list) list.push(found);
        else this.mentions.set(localKey(filePath, name), [found]);
      }
    };
    walk(program, {
      enter: (n) => {
        const said = n.type === "Literal" && typeof n.value === "string" ? n.value : n.type === "TemplateElement" ? String(n.value?.raw ?? "") : n.type === "JSXText" ? String(n.value ?? "") : null;
        if (said !== null) {
          // No text reaches a function that only this file can see.
          if (names.size === 0 || isRoutePath(n)) return;
          for (const name of wordsIn(said, names)) mention(name, n);
          return;
        }
        if (n.type !== "Identifier" && n.type !== "PrivateIdentifier" && n.type !== "JSXIdentifier") return;
        if (!(names.has(n.name) && !this.running.has(n.name)) && !locals?.has(n.name)) return;
        if (isOnlyExported(n) || isOnlyImported(n) || isOtherDefinition(n) || isSwitchedOff(n)) return;
        const meaning = standsFor(n, program);
        if (meaning !== "other") mention(n.name, n, meaning);
      },
    });
  }

  private allIn(dir: string, name: string): boolean {
    return (this.namesakes.get(name) ?? []).every((c) => packageOf(c.filePath) === dir);
  }

  /** Can this mention run the function, now that these are known to have no caller? */
  private runs(m: Mention, c: Candidate, isIdle: (caller: Candidate) => boolean): boolean {
    if (m.filePath === c.filePath && m.start >= c.start && m.end <= c.end) return false;
    if (m.bound !== null && (m.filePath !== c.filePath || m.bound !== c.start)) return false;
    if (m.isWholeExport && m.filePath === c.filePath && this.unloaded.has(c.id)) return false;
    if (this.alone.has(c.id) && areSeparate(packageOf(m.filePath), packageOf(c.filePath))) return false;
    return !m.inside.some(isIdle);
  }

  private mentionsOf(c: Candidate): readonly Mention[] {
    return this.mentions.get(c.local ? localKey(c.filePath, c.name) : c.name) ?? [];
  }

  /** Everything is idle until something that runs mentions it, so two functions that only call each other stay idle. */
  private settle(unknownIsIdle = false): void {
    const idle = new Map([...this.candidates].filter(([id, c]) => !this.reached.has(id) && (c.base === undefined || this.bases.isPlain(c.base))));
    const isIdle = (c: Candidate): boolean => idle.has(c.id) || (unknownIsIdle && !this.candidates.has(c.id));
    for (let changed = true; changed; ) {
      changed = false;
      for (const [id, c] of idle) {
        if (!this.mentionsOf(c).some((m) => this.runs(m, c, isIdle))) continue;
        idle.delete(id);
        changed = true;
      }
    }
    this.idle = idle;
  }

  /** For each function that could still be idle, one caller to ask about: if that one runs, the others need no look. */
  private unknownCallers(): Candidate[] {
    this.settle(true);
    const next: Candidate[] = [];
    for (const c of this.idle.values()) {
      const open = this.mentionsOf(c).find((m) => this.runs(m, c, (caller) => this.idle.has(caller.id)));
      if (open) next.push(...open.inside.filter((caller) => !this.candidates.has(caller.id)));
    }
    return next;
  }

  /** The functions without a caller, once `reached`, `unloaded` or `alone` has changed. */
  refresh(): Candidate[] {
    this.settle();
    return [...this.idle.values()];
  }

  /** Functions that only `hint` keeps from being without a caller. */
  almostIdle(hint: "unloaded" | "alone"): Candidate[] {
    const before = new Set(this.refresh().map((c) => c.id));
    const set = this[hint];
    const added = [...this.candidates.keys()].filter((id) => !set.has(id));
    for (const id of added) set.add(id);
    const more = this.refresh().filter((c) => !before.has(c.id));
    for (const id of added) set.delete(id);
    this.settle();
    return more;
  }

  /** Who stands at the start of the chain that leads to this function: itself, when nothing mentions it. Null when it is called. */
  startOfChain(id: string): string | null {
    let at = this.idle.get(id);
    const seen = new Set<string>();
    while (at && !seen.has(at.id)) {
      seen.add(at.id);
      const caller = this.mentionsOf(at)
        .filter((m) => this.runs(m, at!, () => false))
        .flatMap((m) => m.inside)
        .find((c) => this.idle.has(c.id) && !seen.has(c.id));
      if (!caller) return at.name;
      at = this.idle.get(caller.id);
    }
    return at?.name ?? null;
  }
}

const localKey = (filePath: string, name: string): string => `${filePath}\n${name}`;

/** What an import calls this file: its name, or the folder's for an `index.ts`. */
const moduleName = (filePath: string): string => {
  const name = fileName(filePath);
  return name === "index" ? fileName(dirname(filePath)) : name;
};

/** `insert` is said about anything. `insertCreditHistory` is not, so each mention of that one counts. */
const ONE_WORD = /^[a-z]+$/;

/** Files that a framework or the project itself may find by listing a folder. */
const ROLE_LOADED_BY_FOLDER = /(?:^|[^a-z])(?:controllers?|commands?|jobs?|tasks?|workers?|migrations?|seeds?|seeders?|factor(?:y|ies)|listeners?|subscribers?|providers?|events?|policies|policy|models?|entit(?:y|ies)|plugins?|routes?|routers?|resolvers?|gateways?|functions|lambdas?|crons?|hooks?|pages|api)(?![a-z])/i;
const splitCamel = (text: string): string => text.replace(/([a-z\d])([A-Z])/g, "$1 $2");

/** Code that loads files it does not name one by one. */
const LOADS_BY_PATTERN = /\breaddir(?:Sync)?\s*\(|\bglob(?:Sync|by)?\s*\(|import\.meta\.glob|require\.context|\bautoload|\brequire-?(?:all|dir)\b|\b(?:require|import)\((?!\s*["')`])|\b(?:require|import)\(\s*`[^`]*\$\{/i;
// `"app/jobs/*.js"`, `"./src/**/*.entity{.ts,.js}"`
const GLOB = /["'`](?=[^"'`\s]*(?:\*\*|\/\*|\*\.))([^"'`\s]*)["'`]/g;

/** A `package.json` or `tsconfig.json`. Its patterns shorten imports and say what to compile, watch or lint. */
const IS_MANIFEST = /"(?:dependencies|devDependencies|compilerOptions|references)"\s*:/;

/** Could this pattern match a file in these folders? */
const globReaches = (glob: string, folders: readonly string[], name: string): boolean => {
  const suffix = /\*\.([a-z]{5,})[.({]/i.exec(glob)?.[1];
  if (suffix && !name.toLowerCase().includes(suffix.toLowerCase())) return false;
  const folder = glob.slice(0, glob.indexOf("*")).split("/").filter((part) => /\w/.test(part)).pop();
  return folder ? folders.includes(folder) : /^(?:\.?\/)?(?:\*\*\/|\*.*[.,{(][cm]?[jt]sx?\b)/.test(glob);
};

/** A file whose export is asked about, with the way its callers must write it. */
interface Target {
  filePath: string;
  base: string;
  className: string | null;
  /** Members asked about. Empty when the export is itself the function. */
  members: Set<string>;
  /** Members that some file may call. */
  used: Set<string>;
  /** Files that say the file's name or the class's. */
  saidIn: Map<string, string>;
  isReached: boolean;
}

/** More files than this that say the name, and somebody uses it. */
const MANY_FILES = 12;

const memberOf = (id: AstNode): string | null => {
  const by = id.parent;
  return by?.type === "MemberExpression" && by.object === id && !by.computed ? nameOf(by.property) : null;
};

const isPropertyName = (id: AstNode): boolean => {
  const by = id.parent;
  return (by?.type === "MemberExpression" && by.property === id && !by.computed) || ((by?.type === "Property" || by?.type === "MethodDefinition" || by?.type === "PropertyDefinition" || by?.type === "TSPropertySignature") && by.key === id && !by.computed && !by.shorthand);
};

const isImportedName = (id: AstNode): boolean => /^Import\w*Specifier$/.test(id.parent?.type ?? "");

/** Note what one file does with the target. Anything but naming a member is taken for use of all of it. */
const readUse = (program: AstNode, target: Target): void => {
  const { base, className, members } = target;
  const names = new Set<string>();
  const use = (id: AstNode): void => {
    const member = memberOf(id);
    if (member === null || member === className || members.size === 0) target.isReached = true;
    else target.used.add(member);
  };
  walk(program, {
    enter: (n) => {
      const said = n.type === "Literal" && typeof n.value === "string" ? n.value : n.type === "TemplateElement" ? String(n.value?.raw ?? "") : null;
      if (said === null || !(said.includes(base) || (className && said.includes(className)))) return;
      const by = n.parent;
      if (by?.type === "ImportDeclaration" && by.specifiers.length > 0 && by.specifiers.every((s: AstNode) => s.type !== "ImportNamespaceSpecifier")) {
        for (const s of by.specifiers as AstNode[]) names.add(s.local.name);
        return;
      }
      const holder = by?.type === "CallExpression" && by.callee?.type === "Identifier" && by.callee.name === "require" ? by.parent : null;
      if (holder?.type === "VariableDeclarator" && holder.init === by && holder.id?.type === "Identifier") names.add(holder.id.name);
      else target.isReached = true;
    },
  });
  if (className) names.add(className);
  if (target.isReached || names.size === 0) return;
  walk(program, {
    enter: (n) => {
      if ((n.type !== "Identifier" && n.type !== "JSXIdentifier") || !names.has(n.name) || isPropertyName(n) || isImportedName(n)) return;
      if (n.parent?.type === "VariableDeclarator" && n.parent.id === n && n.parent.init?.callee?.name === "require") return;
      use(n);
    },
  });
};

/** The same for the file that has the class: does it call the method, or give away an instance? */
const readOwnUse = (owner: AstNode, program: AstNode, target: Target): void => {
  const scope = scopeOf(program);
  const { className, members } = target;
  const isExport = (n: AstNode): boolean => {
    const by = n.parent;
    return by?.type === "ExportDefaultDeclaration" || (by?.type === "ExportSpecifier" && by.parent?.source == null) || (by?.type === "AssignmentExpression" && by.right === n && by.left?.type === "MemberExpression" && (isExportsPath(by.left) || isExportsPath(by.left.object)));
  };
  /** Names that hold an instance: `const service = new Service()`. */
  const instances = new Set<string>();
  walk(program, {
    enter: (n) => {
      if (n.type !== "NewExpression" || n.callee?.type !== "Identifier" || n.callee.name !== className) return;
      if (n.parent?.type === "VariableDeclarator" && n.parent.id?.type === "Identifier") instances.add(n.parent.id.name);
      else if (!isExport(n)) target.isReached = true;
    },
  });
  walk(program, {
    enter: (n) => {
      if (n.type === "ThisExpression") {
        const by = n.parent;
        const isBound = by?.type === "CallExpression" && by.arguments[0] === n && /^(?:bind|call|apply)$/.test(by.callee?.property?.name ?? "");
        if (by?.type !== "MemberExpression" ? !isBound : by.computed) target.isReached = true;
        return;
      }
      if (n.type === "MemberExpression" && !n.computed) {
        const member = nameOf(n.property);
        if (!member || !members.has(member)) return;
        // `db.insert()` on something this file imports is another `insert`.
        const root = rootObjectName(n.object);
        const binding = root && root !== "this" ? scope.getBinding(root, n) : null;
        const isForeign = binding !== null && root !== className && (binding.kind === "import" || (binding.initNode?.type === "CallExpression" && binding.initNode.callee?.name === "require"));
        if (!isForeign) target.used.add(member);
        return;
      }
      if (n.type !== "Identifier" || isPropertyName(n) || n === owner.id) return;
      if (n.name !== className && !instances.has(n.name)) return;
      if (isExport(n) || (n.parent?.type === "VariableDeclarator" && n.parent.id === n) || (n.parent?.type === "NewExpression" && n.parent.callee === n)) return;
      const member = memberOf(n);
      if (member === null) target.isReached = true;
      else target.used.add(member);
    },
  });
};

/** The word of a name that is looked for in the texts: `credit-payment.service` is said in pieces. */
const longestWord = (name: string): string => (name.match(WORD) ?? []).reduce((a, b) => (b.length > a.length ? b : a), "");

/** Which files load these, and what do they use of them? */
const findUses = async (targets: readonly Target[], options: UncalledOptions, index: WordIndex): Promise<void> => {
  const byWord = new Map<string, Target[]>();
  for (const t of targets) {
    for (const word of new Set([longestWord(t.base), t.className ?? ""])) {
      if (word) byWord.set(word, [...(byWord.get(word) ?? []), t]);
      else if (t.className !== null || !longestWord(t.base)) t.isReached = true;
    }
  }
  const words = new Set(byWord.keys());
  if (words.size === 0) return;
  for await (const { filePath, text } of options.sources()) {
    for (const word of index.said(filePath, text, words)) {
      for (const t of byWord.get(word)!) {
        if (t.isReached || t.filePath === filePath || !(text.includes(t.base) || (t.className && text.includes(t.className)))) continue;
        t.saidIn.set(filePath, text);
        if (t.saidIn.size > MANY_FILES) t.isReached = true;
      }
    }
  }
  const programs = new Map<string, AstNode>();
  for (const t of targets) {
    for (const [filePath, text] of t.saidIn) {
      if (t.isReached) break;
      let program = options.trees.get(filePath)?.program ?? programs.get(filePath);
      if (!program) programs.set(filePath, (program = options.parse(filePath, text)));
      readUse(program, t);
    }
    t.saidIn.clear();
  }
};

/** Leaves out what may be loaded by listing a folder, or is named by a file that is not source code. */
const dropFoundByFolder = async (targets: readonly Target[], options: UncalledOptions): Promise<void> => {
  const left = (): Target[] => targets.filter((t) => !t.isReached);
  if (left().length === 0) return;
  for await (const { filePath, text } of options.sources()) {
    const isLoader = LOADS_BY_PATTERN.test(text);
    const globs = text.includes("*") ? [...text.matchAll(GLOB)].map(([, glob]) => glob!) : [];
    if (!isLoader && globs.length === 0) continue;
    for (const t of left()) {
      const folders = relative(packageOf(t.filePath), dirname(t.filePath)).split(sep).filter(Boolean);
      if (globs.some((glob) => globReaches(glob, folders, fileName(t.filePath)))) t.isReached = true;
      if (!isLoader) continue;
      const isBeside = dirname(filePath) === dirname(t.filePath);
      if (isBeside || folders.length === 0 || folders.some((folder) => new RegExp(`["'\`/]${folder.replace(/[^\w]/g, "\\$&")}(?:["'\`]|/["'\`$*])`).test(text))) t.isReached = true;
    }
  }
  for await (const text of options.others()) {
    const open = left();
    if (open.length === 0) return;
    const mayList = !IS_MANIFEST.test(text);
    for (const t of open) {
      if (text.includes(t.base) || (t.className && text.includes(t.className)) || (mayList && text.includes(`${fileName(dirname(t.filePath))}/*`))) t.isReached = true;
    }
  }
};

/** Methods with a name too common to look for, that no user of their class uses. */
const findUnusedMethods = async (methods: readonly { named: Named; filePath: string }[], options: UncalledOptions, index: WordIndex): Promise<Map<AstNode, string>> => {
  const targets = new Map<AstNode, Target>();
  for (const { named, filePath } of methods) {
    const owner = named.owner!;
    let target = targets.get(owner);
    if (!target) {
      const className = nameOf(owner.id);
      const base = moduleName(filePath);
      target = { filePath, base, className, members: new Set(), used: new Set(), saidIn: new Map(), isReached: false };
      targets.set(owner, target);
      if (owner.superClass || (owner.decorators as unknown[] | undefined)?.length || ROLE_LOADED_BY_FOLDER.test(`${splitCamel(base)} ${splitCamel(className ?? "")} ${fileName(dirname(filePath))}`)) target.isReached = true;
    }
    target.members.add(named.name);
  }
  for (const [owner, target] of targets) if (!target.isReached) readOwnUse(owner, options.trees.get(target.filePath)!.program, target);
  const open = (): Target[] => [...targets.values()].filter((t) => !t.isReached && [...t.members].some((m) => !t.used.has(m)));
  await findUses(open(), options, index);
  await dropFoundByFolder(open(), options);

  const unused = new Map<AstNode, string>();
  for (const { named } of methods) {
    const target = targets.get(named.owner!)!;
    if (!target.isReached && !target.used.has(named.name)) unused.set(named.whole, `${target.className ?? target.base}.${named.name}`);
  }
  return unused;
};

/** Of functions that are all their file exports, those whose file nothing loads. Only Express is known to load none by itself. */
const findUnloaded = async (functions: readonly Candidate[], options: UncalledOptions, index: WordIndex): Promise<string[]> => {
  const targets: (Target & { id: string })[] = [];
  for (const c of functions) {
    const dependencies = Object.keys(dependenciesOf(await readManifest(packageOf(c.filePath))));
    const base = moduleName(c.filePath);
    if (!dependencies.includes("express") || dependencies.some((d) => LOADS_FILES_ITSELF.test(d)) || ROLE_LOADED_BY_FOLDER.test(`${splitCamel(base)} ${fileName(dirname(c.filePath))}`)) continue;
    targets.push({ id: c.id, filePath: c.filePath, base, className: null, members: new Set(), used: new Set(), saidIn: new Map(), isReached: false });
  }
  await findUses(targets, options, index);
  await dropFoundByFolder(targets, options);
  return targets.filter((t) => !t.isReached).map((t) => t.id);
};
const LOADS_FILES_ITSELF = /^(?:next|nuxt|nitro\w*|astro|gatsby|egg|sails|@?strapi.*|serverless.*|vercel|@vercel\/.*|netlify.*|@netlify\/.*|firebase-functions|@azure\/.*|@google-cloud\/functions.*|expo.*|@remix-run\/.*|@sveltejs\/.*|umi|@umijs\/.*|@midwayjs\/.*|think.*|.*autoload.*|.*openapi.*)$/;

/** Exports that a file goes through without naming them: `Object.values(tasks)`, `tasks[name]()`, `{ ...tasks }`. */
const findListed = async (functions: readonly Candidate[], options: UncalledOptions, index: WordIndex): Promise<string[]> => {
  const byModule = new Map<string, Candidate[]>();
  for (const c of functions) {
    const base = moduleName(c.filePath);
    byModule.set(base, [...(byModule.get(base) ?? []), c]);
  }
  const listed = new Set<string>();
  if (byModule.size === 0) return [];
  const words = new Set([...byModule.keys()].map(longestWord));
  for await (const { filePath, text } of options.sources()) {
    if (index.said(filePath, text, words).size === 0) continue;
    for (const [, local, source] of text.matchAll(LOADED_AS)) {
      const found = byModule.get(moduleName(source!));
      if (!found || listed.has(found[0]!.id)) continue;
      const name = local!.replace(/\$/g, "\\$&");
      if (new RegExp(`(?<![\\w$.])${name}\\s*(?:\\?\\.)?\\[\\s*(?!["'\\d\\]])|\\bObject\\.\\w+\\(\\s*${name}\\s*[,)]|\\.\\.\\.${name}\\b|\\b(?:in|of)\\s+${name}\\b`).test(text)) for (const c of found) listed.add(c.id);
    }
  }
  return [...listed];
};
/** `import tasks from "./tasks"`, `import * as tasks from …`, `const tasks = require("./tasks")` */
const LOADED_AS = /([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\}\s*)?(?:from|=\s*(?:await\s+)?(?:require|import)\s*\()\s*["'`]([^"'`\n]+)["'`]/g;

/** For each finding inside a function that nothing calls, the name of that function. */
export const findUncalled = async <F extends Placed>(findings: readonly F[], options: UncalledOptions): Promise<Map<F, string>> => {
  const around = new Map<F, { named: Named; filePath: string; candidate: Candidate | null }[]>();
  const inFile = new Map<string, ReturnType<typeof functionsOf>>();
  for (const f of findings) {
    const tree = options.trees.get(f.filePath);
    if (!tree) continue;
    let functions = inFile.get(f.filePath);
    if (!functions) inFile.set(f.filePath, (functions = functionsOf(tree.program)));
    // Innermost first.
    const named = functions
      .filter(({ fn }) => fn.start <= f.offset && fn.end > f.offset)
      .map((c) => ({ named: c.named, filePath: f.filePath, candidate: candidateOf(c.named, f.filePath) }))
      .reverse();
    if (named.length > 0) around.set(f, named);
  }
  if (around.size === 0) return new Map();

  for (const { program, scope } of options.trees.values()) if (scope) scopes.set(program, scope);
  const all = [...new Map([...around.values()].flat().map((c) => [c.named.whole, c])).values()];
  const index = new WordIndex();
  const callers = new Callers(options, index, new Set(all.flatMap((c) => c.named.base ?? [])));
  await callers.follow(all.flatMap((c) => c.candidate ?? []));

  for (const id of await findUnloaded(callers.almostIdle("unloaded"), options, index)) callers.unloaded.add(id);
  const loaded = new Map<string, "all" | ReadonlySet<string>>();
  let scanned: string | undefined;
  const isLoadedByOthers = async (filePath: string): Promise<boolean> => {
    scanned ??= await folderOfAll(options.sources());
    const top = await neighbourhood(dirname(filePath), scanned);
    // A package can lie inside another, and then be loaded through that one.
    for (let dir = packageOf(filePath); ; dir = packageOf(dir)) {
      const files = loaded.get(dir) ?? (await filesLoadedByOthers(dir, top));
      loaded.set(dir, files);
      if (files === "all" || files.has(withoutExtension(filePath))) return true;
      // The workspace itself holds everything and is loaded by nobody.
      if (dir === top || packageOf(dir) === top || !isBelow(top, packageOf(dir))) return false;
    }
  };
  for (const c of callers.almostIdle("alone")) if (!(await isLoadedByOthers(c.filePath))) callers.alone.add(c.id);

  const visible = callers.refresh().filter((c) => !c.local);
  for (const id of await findListed(visible.filter((c) => c.exported), options, index)) callers.reached.add(id);
  const names = new Set(visible.map((c) => c.name));
  const said = new Set<string>();
  if (names.size > 0) for await (const text of options.others()) for (const name of wordsIn(text, names)) said.add(name);
  for (const c of visible) if (said.has(c.name)) callers.reached.add(c.id);

  const isPublic = async (filePath: string): Promise<boolean> => {
    const manifest = await readManifest(packageOf(filePath));
    return options.isShared ? manifest.private !== true || isLoadedByOthers(filePath) : isLibrary(manifest, false);
  };
  for (const c of callers.refresh()) if (c.exported && (await isPublic(c.filePath))) callers.reached.add(c.id);
  callers.refresh();

  const methods = all.filter((c) => c.named.owner && (!c.candidate || ONE_WORD.test(c.named.name)) && !(c.candidate && callers.startOfChain(c.candidate.id)));
  const unusedMethods = await findUnusedMethods(methods, options, index);
  for (const { named, filePath } of methods) if (unusedMethods.has(named.whole) && (await isPublic(filePath))) unusedMethods.delete(named.whole);

  const uncalled = new Map<F, string>();
  for (const [f, functions] of around) {
    for (const { named, candidate } of functions) {
      const name = (candidate && callers.startOfChain(candidate.id)) ?? unusedMethods.get(named.whole);
      if (!name) continue;
      uncalled.set(f, name);
      break;
    }
  }
  return uncalled;
};
