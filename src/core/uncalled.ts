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
 * another kind. Names that a framework calls by convention, methods of a class that
 * implements something or extends a class from a package, and decorated methods are
 * never claimed.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AstNode } from "./types.ts";
import { isFunctionLike } from "./ast.ts";
import { readText } from "./safe-fs.ts";
import { walk } from "./walk.ts";

/** A parsed file. */
export interface SourceTree {
  filePath: string;
  sourceText: string;
  program: AstNode;
}

interface Named {
  name: string;
  /** The identifier that gives the name. */
  key: AstNode;
  /** Everything from the name to the end of the body: what is said in there is the function itself. */
  whole: AstNode;
  /** Can another package see it? */
  exported: boolean;
  /** The class its class extends. Only one written in this project cannot be what calls it unseen. */
  base?: string;
}

/** Called by a framework, a runner or a tool that knows the name. */
const BY_CONVENTION =
  /^(?:constructor|default|main|run|up|down|boot|register|ready|start|stop|shutdown|bootstrap|setup|teardown|install|activate|deactivate|init|initialize|handler|handle|execute|invoke|exec|process|render|loader|action|middleware|config|schema|resolve|validate|authorize|rules|messages|transform|serialize|toJSON|toString|valueOf|index|show|store|create|update|destroy|edit|delete|remove|get|set|head|options|patch|post|put|next|close|open|connect|disconnect|dispose|metadata|viewport|revalidate|GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|generate[A-Z]\w*|get(?:Server|Static|Initial)(?:SideProps|Props|Paths))$|^(?:on|before|after|ng|componentDid|componentWill)[A-Z_]|^_/;
const SHORTEST = 4;

const nameOf = (node: AstNode | null | undefined): string | null =>
  node?.type === "Identifier" ? (node.name as string) : node?.type === "Literal" && typeof node.value === "string" && /^[\w$]+$/.test(node.value) ? node.value : null;

/** `exports.load = …`, `module.exports.load = …`, `module.exports = …` */
const isExportsPath = (node: AstNode | null | undefined): boolean =>
  (node?.type === "Identifier" && node.name === "exports") ||
  (node?.type === "MemberExpression" && !node.computed && node.object?.type === "Identifier" && node.object.name === "module" && node.property?.name === "exports");

/** The name this function can be called by, when the project would have to write it out to call it. */
const namedFunction = (fn: AstNode): Named | null => {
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
    return { name, key: holder.key, whole: holder, exported: true, ...(base ? { base: base.name as string } : {}) };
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

/** `if (false) { … }`, `false && f()` */
const isSwitchedOff = (node: AstNode): boolean => {
  for (let n = node, by = n.parent; by; n = by, by = by.parent) {
    const test = by.type === "IfStatement" || by.type === "ConditionalExpression" ? by.test : by.type === "LogicalExpression" && by.operator === "&&" ? by.left : null;
    if (test?.type === "Literal" && test.value === false && n !== test && n !== by.alternate) return true;
    if (by.type === "FunctionDeclaration") return false;
  }
  return false;
};

/** Only hands the name on: `export { load }`, `module.exports = { load }`, `exports.load = load`. */
const isOnlyExported = (id: AstNode): boolean => {
  const by = id.parent;
  if (by?.type === "ExportSpecifier") return by.parent?.source == null;
  if (by?.type === "Property" && !by.computed && nameOf(by.key) === nameOf(by.value) && by.parent?.parent?.type === "AssignmentExpression") return isExportsPath(by.parent.parent.left);
  if (by?.type === "MemberExpression" && by.property === id && !by.computed) return isExportsPath(by.object) && by.parent?.type === "AssignmentExpression" && by.parent.left === by;
  return by?.type === "AssignmentExpression" && by.right === id && by.left?.type === "MemberExpression" && isExportsPath(by.left.object);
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

/** Is this folder one package of a larger workspace? Then its exports have callers that a scan of it alone never sees. */
export const isPartOfWorkspace = async (root: string): Promise<boolean> => {
  for (let dir = root; !existsSync(join(dir, ".git")) && dirname(dir) !== dir; ) {
    dir = dirname(dir);
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return true;
    const manifest = await readText(join(dir, "package.json")).catch(() => "");
    if (/"workspaces"\s*:/.test(manifest)) return true;
  }
  return false;
};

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

/** For each finding inside a function that nothing calls, the name of that function. */
export const findUncalled = async <F extends Placed>(findings: readonly F[], options: UncalledOptions): Promise<Map<F, string>> => {
  const around = new Map<F, { named: Named; filePath: string }[]>();
  const names = new Set<string>();
  const inFile = new Map<string, ReturnType<typeof functionsOf>>();
  for (const f of findings) {
    const tree = options.trees.get(f.filePath);
    if (!tree) continue;
    let functions = inFile.get(f.filePath);
    if (!functions) inFile.set(f.filePath, (functions = functionsOf(tree.program)));
    // Innermost first.
    const candidates = functions
      .filter(({ fn }) => fn.start <= f.offset && fn.end > f.offset)
      .map(({ named }) => named)
      .reverse()
      .filter((c) => c.name.length >= SHORTEST && !BY_CONVENTION.test(c.name) && !(options.isShared && c.exported))
      .map((named) => ({ named, filePath: f.filePath }));
    if (candidates.length === 0) continue;
    around.set(f, candidates);
    for (const c of candidates) names.add(c.named.name);
  }
  if (names.size === 0) return new Map();

  /** Where each name is mentioned by something that could run it. */
  const mentions = new Map<string, { filePath: string; at: AstNode }[]>();
  const mention = (name: string, filePath: string, at: AstNode): void => {
    const list = mentions.get(name);
    if (list) list.push({ filePath, at });
    else mentions.set(name, [{ filePath, at }]);
  };
  const bases = new BaseClasses(new Set([...around.values()].flat().flatMap((c) => c.named.base ?? [])));
  for await (const { filePath, text } of options.sources()) {
    bases.read(filePath, text);
    if (wordsIn(text, names).size === 0) continue;
    const program = options.trees.get(filePath)?.program ?? options.parse(filePath, text);
    walk(program, {
      enter: (n) => {
        const said = n.type === "Literal" && typeof n.value === "string" ? n.value : n.type === "TemplateElement" ? String(n.value?.raw ?? "") : n.type === "JSXText" ? String(n.value ?? "") : null;
        if (said !== null) {
          if (isRoutePath(n)) return;
          for (const name of wordsIn(said, names)) mention(name, filePath, n);
          return;
        }
        if ((n.type === "Identifier" || n.type === "PrivateIdentifier" || n.type === "JSXIdentifier") && names.has(n.name) && !isOnlyExported(n) && !isSwitchedOff(n)) mention(n.name, filePath, n);
      },
    });
  }

  const isUnused = ({ named, filePath }: { named: Named; filePath: string }): boolean =>
    (named.base === undefined || bases.isPlain(named.base)) &&
    (mentions.get(named.name) ?? []).every((m) => m.filePath === filePath && m.at.start >= named.whole.start && m.at.end <= named.whole.end);
  const unused = new Map<F, string>();
  for (const [f, candidates] of around) {
    const found = candidates.find(isUnused);
    if (found) unused.set(f, found.named.name);
  }
  if (unused.size === 0) return unused;

  const left = new Set(unused.values());
  for await (const text of options.others()) {
    for (const name of wordsIn(text, left)) left.delete(name);
    if (left.size === 0) break;
  }
  for (const [f, name] of unused) if (!left.has(name)) unused.delete(f);
  return unused;
};
