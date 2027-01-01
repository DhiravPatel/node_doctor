/**
 * The project pass (Phase B): module import graph + reachability from request
 * handlers, with per-function effect summaries flowing along call edges.
 *
 * This is what lets a diagnostic flag `readFileSync` that lives in `cache.warm()`,
 * three modules away from the handler that reaches it — the single biggest gap
 * between a demo and a production tool.
 *
 * Reachability is intentionally conservative: an edge is added only when the
 * callee resolves to a concrete function node (a same-file binding or a resolved
 * import). Unresolvable dynamic calls simply don't extend reach, keeping the
 * analysis sound-toward-silence.
 */

import { dirname, resolve as resolvePath, sep } from "node:path";
import type { AstNode, TaintLookup } from "./types.ts";
import type { ScopeResolver } from "./scope.ts";
import { walk, collectDescendants } from "./walk.ts";
import { getMethodName, isFunctionLike } from "./ast.ts";
import { importUses } from "./import-use.ts";
import { collectModuleValues, createValueResolver, requiredPaths, type ModuleValues } from "./value-resolver.ts";
import { createImportResolver } from "./module-resolution.ts";
import { collectInjectionsThroughCalls, type TaintedSinkSite } from "./request-flow.ts";
import { summarizeEffects, type EffectSummary } from "./effects.ts";
import { SYNC_IO_METHODS } from "./signals.ts";

/** Facts collected for one module during Phase A. */
export interface ModuleFacts {
  filePath: string;
  normalizedFilePath: string;
  program: AstNode;
  scope: ScopeResolver;
  handlers: Set<AstNode>;
  /** local name → function node for top-level function/const-arrow bindings. */
  localFunctions: Map<string, AstNode>;
  /** exported name → function node. */
  exportedFunctions: Map<string, AstNode>;
  /** import local name → { source specifier, imported name ("default"/"*"/name) }. */
  imports: Map<string, { source: string; imported: string }>;
  /** Imports TypeScript erases: every name is used only as a type, or not at all. */
  erasedImports: Set<string>;
  /** What the module exports, in either module system, for resolving calls into it. */
  values: ModuleValues;
  /** Relative and package paths this file `require`s, at any depth. */
  requires: string[];
  sourceText: string;
  taintedBindings: TaintLookup;
}

export interface ReachableEffect {
  filePath: string;
  normalizedFilePath: string;
  /** The call site (in a handler or helper) that carries the effect. */
  node: AstNode;
  /** Method name of the effectful call (e.g. "readFileSync"). */
  method: string;
  /** Human hop trail: handler → helper → … → effect. */
  via: string[];
}

/** Collect the top-level function/exported/import facts for one module. */
export const collectModuleFacts = (
  filePath: string,
  normalizedFilePath: string,
  program: AstNode,
  scope: ScopeResolver,
  handlers: Set<AstNode>,
  sourceText: string,
  taintedBindings: TaintLookup,
): ModuleFacts => {
  const localFunctions = new Map<string, AstNode>();
  const exportedFunctions = new Map<string, AstNode>();
  const imports = new Map<string, { source: string; imported: string }>();

  const recordBinding = (name: string, value: AstNode | null | undefined): AstNode | null => {
    if (!value) return null;
    if (isFunctionLike(value)) {
      localFunctions.set(name, value);
      return value;
    }
    return null;
  };

  for (const stmt of (program.body as AstNode[]) ?? []) {
    let decl = stmt;
    let exported = false;
    if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      decl = stmt.declaration;
      exported = true;
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const value = stmt.declaration;
      if (isFunctionLike(value)) exportedFunctions.set("default", value);
      continue;
    } else if (stmt.type === "ImportDeclaration") {
      // Type-only imports (`import type …`) are erased at runtime — they form no
      // runtime edge, so they never resolve to a callable and never close a
      // runtime import cycle. Exclude them from the graph.
      if (stmt.importKind === "type") continue;
      const source = stmt.source?.value;
      for (const spec of (stmt.specifiers as AstNode[]) ?? []) {
        if (spec.local?.type !== "Identifier") continue;
        if (spec.importKind === "type") continue; // inline `import { type X }`
        const imported =
          spec.type === "ImportDefaultSpecifier"
            ? "default"
            : spec.type === "ImportNamespaceSpecifier"
              ? "*"
              : (spec.imported?.name ?? spec.local.name);
        imports.set(spec.local.name, { source: String(source), imported });
      }
      continue;
    }

    if (decl.type === "FunctionDeclaration" && decl.id?.type === "Identifier") {
      localFunctions.set(decl.id.name, decl);
      if (exported) exportedFunctions.set(decl.id.name, decl);
    } else if (decl.type === "VariableDeclaration") {
      for (const d of decl.declarations as AstNode[]) {
        if (d.id?.type === "Identifier") {
          const fn = recordBinding(d.id.name, d.init);
          if (fn && exported) exportedFunctions.set(d.id.name, fn);
        }
      }
    }
  }

  // JavaScript keeps every import; only TypeScript drops the unused ones.
  const uses = /\.[cm]?tsx?$/i.test(filePath) ? importUses(program, new Set(imports.keys())) : null;
  const erasedImports = new Set(uses ? [...imports.keys()].filter((name) => (uses.get(name) ?? "type") === "type") : []);

  return {
    filePath,
    normalizedFilePath,
    program,
    scope,
    handlers,
    localFunctions,
    exportedFunctions,
    imports,
    erasedImports,
    values: collectModuleValues(program),
    requires: sourceText.includes("require(") ? requiredPaths(program) : [],
    sourceText,
    taintedBindings,
  };
};

export interface ProjectGraph {
  modules: Map<string, ModuleFacts>;
  /** Resolve a call node to a concrete function node, across files. */
  resolveCallee(call: AstNode, fromFile: string): AstNode | null;
  /** Like `resolveCallee`, with the module the function lives in. */
  resolveCall(call: AstNode, fromFile: string): { fn: AstNode; module: ModuleFacts } | null;
  /** Is `fn` reachable from any request handler? */
  isReachableFromHandler(fn: AstNode): boolean;
  /** Effects summary for a function (cached). */
  effectsOf(fn: AstNode): EffectSummary;
  /** Every blocking sync-IO site reachable from a handler through helpers. */
  reachableSyncIoSites(): ReachableEffect[];
  /** Resolve an in-project import specifier to a module file path (or null). */
  resolveImport(spec: string, fromFile: string): string | null;
  /** In-project import edges: file path → set of imported file paths. */
  importEdges(): Map<string, Set<string>>;
  /** `importEdges` plus every `require`: which files a change in another can affect. */
  dependencyEdges(): Map<string, Set<string>>;
  /** Is the import edge from→to on a cycle? */
  isCycleEdge(fromFile: string, toFile: string): boolean;
  /** Does the project contain any import cycle? */
  hasCycles(): boolean;
  /** The files that all import each other, this one among them, or null. */
  knotOf(file: string): ImportKnot | null;
  /** Injection sinks that request text reaches through calls (§56). */
  taintedSinkSites(): TaintedSinkSite[];
}

/** Files that can all reach each other through imports. */
export interface ImportKnot {
  /** Sorted by path. */
  files: readonly string[];
  /** The import to remove first: the one without which the fewest of these files are still in a cycle. Null when no relative import closes it. */
  weakest: { from: string; to: string; stillIn: number } | null;
}

/**
 * Workspace package name → its source root. Lets an import of `@acme/db` from
 * `apps/api` resolve into the graph (§96). Threaded in by the scanner rather than
 * held in module state, so two concurrent scans can never see each other's layout.
 */
export type WorkspacePackages = ReadonlyMap<string, string>;

/** The folder the scan started from, or the one holding every package when there are several. */
const scanRootOf = (facts: readonly ModuleFacts[]): string => {
  let root: string | null = null;
  for (const f of facts) {
    const own = f.filePath.endsWith(f.normalizedFilePath) ? f.filePath.slice(0, -f.normalizedFilePath.length - 1) : dirname(f.filePath);
    root ??= own;
    while (root !== own && !own.startsWith(root + sep) && root !== dirname(root)) root = dirname(root);
  }
  return root ?? "/";
};

/** The file a workspace package's import names, by the package's folder. */
const resolveWorkspaceImport = (spec: string, modules: ReadonlyMap<string, ModuleFacts>, packages: WorkspacePackages, resolve: (spec: string, fromFile: string) => string | null): string | null => {
  for (const [name, root] of packages) {
    if (spec !== name && !spec.startsWith(name + "/")) continue;
    if (spec !== name) {
      const hit = resolve(`.${spec.slice(name.length)}`, resolvePath(root, "package.json"));
      if (hit) return hit;
    }
    // Bare package import → its entry point.
    for (const entry of ["/src/index.ts", "/src/index.js", "/index.ts", "/index.js"]) if (modules.has(root + entry)) return root + entry;
  }
  return null;
};

/**
 * `if (!key) key = scryptSync(…)`, `key ??= readFileSync(…)` into a module variable:
 * the work happens on first use and never again, so it does not block each request.
 */
const isFirstUseOnly = (call: AstNode, scope: ScopeResolver): boolean => {
  let at = call as AstNode | null | undefined;
  while (at && at.type !== "AssignmentExpression" && !isFunctionLike(at)) at = at.parent as AstNode | null | undefined;
  if (at?.type !== "AssignmentExpression" || at.left?.type !== "Identifier") return false;
  if (scope.resolveIdentifier(at.left)?.scopeKind !== "module") return false;
  if (at.operator === "??=" || at.operator === "||=") return true;
  const name = at.left.name;
  for (let n = at.parent as AstNode | null | undefined; n && !isFunctionLike(n); n = n.parent as AstNode | null | undefined) {
    if (n.type !== "IfStatement") continue;
    const test = n.test as AstNode;
    if (test.type === "UnaryExpression" && test.operator === "!" && test.argument?.name === name) return true;
    if (test.type === "BinaryExpression" && /^={2,3}$/.test(test.operator) && test.left?.name === name && (test.right?.value === null || test.right?.name === "undefined")) return true;
  }
  return false;
};

/**
 * File → a number shared by exactly the files that can all reach each other: Tarjan's
 * strongly connected components, one pass over the edges. Asking each file what it can
 * reach took files × edges. An explicit stack, since an import chain can be long.
 */
const importGroups = (edges: ReadonlyMap<string, ReadonlySet<string>>): Map<string, number> => {
  const group = new Map<string, number>();
  const order = new Map<string, number>();
  const low = new Map<string, number>();
  const open: string[] = [];
  let groups = 0;
  for (const start of edges.keys()) {
    if (order.has(start)) continue;
    const visiting: Array<{ file: string; targets: Iterator<string> }> = [];
    const enter = (file: string): void => {
      order.set(file, order.size);
      low.set(file, order.get(file)!);
      open.push(file);
      visiting.push({ file, targets: (edges.get(file) ?? new Set<string>()).values() });
    };
    enter(start);
    while (visiting.length > 0) {
      const { file, targets } = visiting[visiting.length - 1]!;
      const next = targets.next();
      if (!next.done) {
        if (!order.has(next.value)) enter(next.value);
        else if (!group.has(next.value)) low.set(file, Math.min(low.get(file)!, order.get(next.value)!));
        continue;
      }
      visiting.pop();
      const above = visiting[visiting.length - 1]?.file;
      if (above !== undefined) low.set(above, Math.min(low.get(above)!, low.get(file)!));
      if (low.get(file) !== order.get(file)) continue;
      for (let member = open.pop()!; ; member = open.pop()!) {
        group.set(member, groups);
        if (member === file) break;
      }
      groups++;
    }
  }
  return group;
};

/** Edges looked at while trying each import of a knot. Past it, only the imports that bring in the fewest names are tried. */
const MOST_KNOT_WORK = 3_000_000;

/** How many files are in a cycle. */
const filesInCycles = (edges: ReadonlyMap<string, ReadonlySet<string>>): number => {
  const sizes = new Map<number, number>();
  for (const group of importGroups(edges).values()) sizes.set(group, (sizes.get(group) ?? 0) + 1);
  return [...sizes.values()].reduce((sum, size) => sum + (size > 1 ? size : 0), 0);
};

/** Of these imports, the one that undoes most of the knot. `names` counts what an import brings in. */
const weakestImport = (edges: Map<string, Set<string>>, imports: { from: string; to: string; names: number }[]): ImportKnot["weakest"] => {
  const size = edges.size + [...edges.values()].reduce((sum, targets) => sum + targets.size, 0);
  const inOrder = [...imports].sort((a, b) => a.names - b.names || (a.from + a.to < b.from + b.to ? -1 : 1));
  let best: ImportKnot["weakest"] = null;
  for (const { from, to } of inOrder.slice(0, Math.max(1, Math.floor(MOST_KNOT_WORK / size)))) {
    edges.get(from)!.delete(to);
    const stillIn = filesInCycles(edges);
    edges.get(from)!.add(to);
    if (!best || stillIn < best.stillIn) best = { from, to, stillIn };
    if (stillIn === 0) break;
  }
  return best;
};

/** Build the project graph and compute reachability from handlers. */
export const buildProjectGraph = (
  moduleFactsList: ModuleFacts[],
  workspacePackages: WorkspacePackages = new Map(),
): ProjectGraph => {
  const modules = new Map<string, ModuleFacts>();
  for (const facts of moduleFactsList) modules.set(facts.filePath, facts);

  // Map every function node → the module it lives in.
  const fnModule = new Map<AstNode, ModuleFacts>();
  for (const facts of moduleFactsList) {
    walk(facts.program, {
      enter: (node) => {
        if (isFunctionLike(node)) fnModule.set(node, facts);
      },
    });
  }

  const effectCache = new Map<AstNode, EffectSummary>();
  const effectsOf = (fn: AstNode): EffectSummary => {
    let cached = effectCache.get(fn);
    if (!cached) {
      cached = summarizeEffects(fn);
      effectCache.set(fn, cached);
    }
    return cached;
  };

  const resolvePathOf = createImportResolver(scanRootOf(moduleFactsList), modules);
  const resolveModule = (spec: string, fromFile: string): ModuleFacts | null => {
    const path = resolvePathOf(spec, fromFile) ?? (spec.startsWith(".") ? null : resolveWorkspaceImport(spec, modules, workspacePackages, resolvePathOf));
    return path === null ? null : modules.get(path)!;
  };
  // `import { Props } from "./x"` where `Props` is a type there: also erased, even
  // when decorator metadata mentions it, since a type has no value to emit.
  for (const facts of moduleFactsList) {
    for (const [name, { source, imported }] of facts.imports) {
      if (facts.erasedImports.has(name)) continue;
      const exported = resolveModule(source, facts.filePath)?.values.named.get(imported)?.type;
      if (exported === "TSTypeAliasDeclaration" || exported === "TSInterfaceDeclaration") facts.erasedImports.add(name);
    }
  }

  const resolver = createValueResolver<ModuleFacts>((source, from) => resolveModule(source, from.filePath));
  const calls = new Map<AstNode, { fn: AstNode; module: ModuleFacts } | null>();
  const resolveCall = (call: AstNode, fromFile: string): { fn: AstNode; module: ModuleFacts } | null => {
    let found = calls.get(call);
    if (found === undefined) {
      const facts = modules.get(fromFile);
      found = facts ? resolver.calledFunction(call, facts) : null;
      const simple = found ? null : resolveByName(call, fromFile);
      if (simple) found = { fn: simple, module: fnModule.get(simple)! };
      calls.set(call, found);
    }
    return found;
  };
  const resolveCallee = (call: AstNode, fromFile: string): AstNode | null => resolveCall(call, fromFile)?.fn ?? null;

  const resolveByName = (call: AstNode, fromFile: string): AstNode | null => {
    const facts = modules.get(fromFile);
    if (!facts) return null;
    const callee = call.callee;
    if (!callee) return null;

    // Simple local call: foo(...)
    if (callee.type === "Identifier") {
      const name = callee.name;
      const local = facts.localFunctions.get(name);
      if (local) return local;
      const imp = facts.imports.get(name);
      if (imp) {
        const target = resolveModule(imp.source, fromFile);
        if (target) {
          const fn =
            target.exportedFunctions.get(imp.imported) ??
            (imp.imported === "default" ? target.exportedFunctions.get("default") : undefined);
          if (fn) return fn;
        }
      }
      return null;
    }

    // Namespace member call: ns.fn(...) where ns is `import * as ns`.
    if (callee.type === "MemberExpression" && callee.object?.type === "Identifier") {
      const imp = facts.imports.get(callee.object.name);
      const method = getMethodName(call);
      if (imp && imp.imported === "*" && method) {
        const target = resolveModule(imp.source, fromFile);
        if (target) {
          const fn = target.exportedFunctions.get(method);
          if (fn) return fn;
        }
      }
    }
    return null;
  };

  // Reachability: BFS from every handler over resolved call edges.
  const reachable = new Set<AstNode>();
  const queue: AstNode[] = [];
  for (const facts of moduleFactsList) {
    for (const handler of facts.handlers) {
      if (!reachable.has(handler)) {
        reachable.add(handler);
        queue.push(handler);
      }
    }
  }
  for (const fn of queue) {
    const facts = fnModule.get(fn);
    if (!facts) continue;
    walk(fn.body ?? fn, {
      enter: (node) => {
        if (node.type === "CallExpression") {
          const callee = resolveCallee(node, facts.filePath);
          if (callee && !reachable.has(callee)) {
            reachable.add(callee);
            queue.push(callee);
          }
        }
      },
    });
  }

  const resolveImport = (spec: string, fromFile: string): string | null =>
    resolveModule(spec, fromFile)?.filePath ?? null;

  let importEdgesCache: Map<string, Set<string>> | null = null;
  const importEdges = (): Map<string, Set<string>> => {
    if (importEdgesCache) return importEdgesCache;
    const edges = new Map<string, Set<string>>();
    for (const facts of modules.values()) {
      const targets = new Set<string>();
      for (const { source } of facts.imports.values()) {
        const t = resolveModule(source, facts.filePath);
        if (t && t.filePath !== facts.filePath) targets.add(t.filePath);
      }
      edges.set(facts.filePath, targets);
    }
    importEdgesCache = edges;
    return edges;
  };

  const dependencyEdges = (): Map<string, Set<string>> => {
    const edges = new Map([...importEdges()].map(([file, targets]) => [file, new Set(targets)] as const));
    for (const facts of modules.values()) {
      for (const source of facts.requires) {
        const target = resolveModule(source, facts.filePath);
        if (target && target.filePath !== facts.filePath) edges.get(facts.filePath)!.add(target.filePath);
      }
    }
    return edges;
  };

  /** The imports that still exist when the program runs — only these can form a cycle. */
  const runtimeEdges = (): Map<string, Set<string>> => {
    const edges = new Map<string, Set<string>>();
    for (const facts of modules.values()) {
      const targets = new Set<string>();
      for (const [name, { source }] of facts.imports) {
        if (facts.erasedImports.has(name)) continue;
        const t = resolveModule(source, facts.filePath);
        if (t && t.filePath !== facts.filePath) targets.add(t.filePath);
      }
      edges.set(facts.filePath, targets);
    }
    return edges;
  };

  let cycleEdgesCache: Map<string, Set<string>> | null = null;
  const cycleEdges = (): Map<string, Set<string>> => {
    if (cycleEdgesCache) return cycleEdgesCache;
    const edges = runtimeEdges();
    const group = importGroups(edges);
    // Edge from->to is on a cycle iff `to` can reach back to `from`, which is to say
    // iff both are in one group.
    const out = new Map<string, Set<string>>();
    for (const [from, targets] of edges) {
      const inCycle = [...targets].filter((to) => group.get(to) === group.get(from));
      if (inCycle.length > 0) out.set(from, new Set(inCycle));
    }
    cycleEdgesCache = out;
    return out;
  };
  const isCycleEdge = (fromFile: string, toFile: string): boolean =>
    cycleEdges().get(fromFile)?.has(toFile) ?? false;
  const hasCycles = (): boolean => cycleEdges().size > 0;

  let knotsCache: Map<string, ImportKnot> | null = null;
  const knots = (): Map<string, ImportKnot> => {
    if (knotsCache) return knotsCache;
    const inCycle = cycleEdges();
    const members = new Map<number, string[]>();
    for (const [file, group] of importGroups(inCycle)) {
      const list = members.get(group);
      if (list) list.push(file);
      else members.set(group, [file]);
    }
    knotsCache = new Map();
    for (const files of members.values()) {
      if (files.length < 2) continue;
      files.sort();
      const imports = new Map<string, { from: string; to: string; names: number }>();
      for (const from of files) {
        const facts = modules.get(from)!;
        for (const [name, { source }] of facts.imports) {
          if (!source.startsWith(".") || facts.erasedImports.has(name)) continue;
          const to = resolveModule(source, from)?.filePath;
          if (!to || !inCycle.get(from)!.has(to)) continue;
          const known = imports.get(`${from}\0${to}`);
          if (known) known.names++;
          else imports.set(`${from}\0${to}`, { from, to, names: 1 });
        }
      }
      const edges = new Map(files.map((file) => [file, new Set(inCycle.get(file))] as const));
      const knot: ImportKnot = { files, weakest: weakestImport(edges, [...imports.values()]) };
      for (const file of files) knotsCache.set(file, knot);
    }
    return knotsCache;
  };

  // Both site collections are whole-project walks, and Phase B calls them once
  // per file — memoizing turns an accidental O(files x project) into O(project).
  // On a 427-file package that is 17s → 1s.
  //
  // Frozen because memoizing makes the array shared: today every caller does a
  // non-mutating .filter(), and a future in-place .sort() would silently corrupt
  // the result for every later file. Freezing makes that a loud error instead.
  let taintedSites: TaintedSinkSite[] | null = null;
  let syncIoSites: ReachableEffect[] | null = null;

  const graph: ProjectGraph = {
    modules,
    resolveCallee,
    resolveCall,
    isReachableFromHandler: (fn) => reachable.has(fn),
    effectsOf,
    resolveImport,
    importEdges,
    dependencyEdges,
    isCycleEdge,
    hasCycles,
    knotOf: (file) => knots().get(file) ?? null,
    taintedSinkSites: () => {
      taintedSites ??= Object.freeze(collectInjectionsThroughCalls(graph)) as TaintedSinkSite[];
      return taintedSites;
    },
    reachableSyncIoSites: () => {
      if (syncIoSites) return syncIoSites;
      const sites: ReachableEffect[] = [];
      const seen = new Set<AstNode>();
      for (const fn of reachable) {
        const facts = fnModule.get(fn);
        if (!facts) continue;
        // Only report effects that live in a *helper* — a function reachable from
        // a handler but not itself a handler. The intra-file diagnostic already covers
        // sync IO written directly inside a handler.
        if (facts.handlers.has(fn)) continue;
        // Sync-IO calls directly in this helper's own body (not nested functions,
        // whose bodies only run if separately invoked).
        const calls = collectDescendants(
          fn.body ?? fn,
          (n) => n.type === "CallExpression",
          isFunctionLike,
          true, // `() => readFileSync(p)`: the body is the call itself
        );
        for (const call of calls) {
          if (seen.has(call)) continue;
          const method = getMethodName(call);
          if (method && SYNC_IO_METHODS.has(method) && !isFirstUseOnly(call, facts.scope)) {
            seen.add(call);
            sites.push({
              filePath: facts.filePath,
              normalizedFilePath: facts.normalizedFilePath,
              node: call,
              method,
              via: [facts.normalizedFilePath],
            });
          }
        }
      }
      syncIoSites = Object.freeze(sites) as ReachableEffect[];
      return syncIoSites;
    },
  };

  return graph;
};
