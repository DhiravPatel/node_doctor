/**
 * Which calls go out through axios, and does anything end them early?
 *
 * axios has no time limit of its own: `timeout` is 0 unless somebody sets it, on the
 * call, on the instance, on `axios.defaults`, or in an interceptor. The last two are
 * usually in another file, so they are facts about the project and not about the call.
 *
 * An `httpAgent` with a `timeout` is no limit. Measured on Node 22: the agent only emits
 * a `timeout` event, and the request stays open until somebody destroys it.
 */

import { existsSync, readdirSync } from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, join } from "node:path";
import type { ModuleFacts, ProjectGraph } from "./graph.ts";
import type { Binding, ScopeResolver } from "./scope.ts";
import type { AstNode } from "./types.ts";
import { findEnclosingFunction, getCalleeName, getMethodName, isFunctionLike, staticMemberPath, unwrapChain } from "./ast.ts";
import { readSettingsFile } from "./safe-fs.ts";
import { requiredPath } from "./value-resolver.ts";
import { collectDescendants } from "./walk.ts";

/** What the helpers here need to know about a file. A rule's context and a module's facts both have it. */
type SourceFile = Pick<ModuleFacts, "program" | "scope" | "sourceText">;

/** The expression under `?.`, parentheses and type assertions. */
export const bare = (raw: AstNode | null | undefined): AstNode | null => {
  let n = unwrapChain(raw);
  while (n && /^(?:ParenthesizedExpression|TS(?:As|NonNull|Satisfies)Expression)$/.test(n.type)) n = unwrapChain(n.expression as AstNode);
  return n;
};

const nameOf = (p: AstNode): string => String(p.key?.name ?? p.key?.value);

/** `axios` itself: an import, a `require`, or its `.default`. A client made by `axios.create` is not. */
export const isAxios = (raw: AstNode | null | undefined, scope: ScopeResolver, hops = 3): boolean => {
  const n = bare(raw);
  if (!n || hops <= 0) return false;
  if (n.type === "MemberExpression") return getMethodName(n) === "default" && isAxios(n.object, scope, hops);
  if (n.type === "AwaitExpression") return n.argument?.type === "ImportExpression" && n.argument.source?.value === "axios";
  if (n.type === "CallExpression") return requiredPath(n) === "axios";
  if (n.type !== "Identifier") return false;
  const binding = scope.resolveIdentifier(n);
  if (!binding) return false;
  const decl = binding.declNode;
  if (binding.kind === "import") {
    if (binding.initNode?.source?.value !== "axios") return false;
    return decl.type !== "ImportSpecifier" || /^(?:default|axios)$/.test(String(decl.imported?.name ?? decl.imported?.value));
  }
  const holder = decl.parent as AstNode | null | undefined;
  if (holder?.type === "VariableDeclarator") return holder.id === decl && isAxios(binding.initNode, scope, hops - 1);
  // `const { default: axios } = await import("axios")`
  return holder?.type === "Property" && nameOf(holder) === "default" && holder.parent?.parent?.type === "VariableDeclarator" && isAxios(binding.initNode, scope, hops - 1);
};

/** Options that end a call early, or hand it to code that may. */
const LIMITS = /^(?:timeout|signal|cancelToken|adapter)$/;

/** Calls that read an object and leave it as it was. */
const READS_ONLY = /^(?:console\.\w+|JSON\.stringify|Object\.(?:keys|entries|values))$/;

const plainVariables = new WeakMap<Binding, boolean>();

/**
 * `const config = { headers }`, `let config = {}; config = { httpsAgent };`: is every
 * value the variable gets, and every use of it, in sight and without a limit? Handed
 * to another function it could come back with one.
 */
const holdsNoLimit = (id: AstNode, file: SourceFile, hops: number): boolean => {
  const binding = file.scope.resolveIdentifier(id);
  const decl = binding?.declNode;
  if (!binding || !/^(?:const|let|var)$/.test(binding.kind) || decl!.parent?.type !== "VariableDeclarator" || decl!.parent.id !== decl) return false;
  const known = plainVariables.get(binding);
  if (known !== undefined) return known;
  plainVariables.set(binding, false); // a config built from itself proves nothing
  const isPlainUse = (use: AstNode): boolean => {
    const parent = use.parent as AstNode;
    switch (parent.type) {
      case "AssignmentExpression":
        return parent.left === use && parent.operator === "=" && setsNoLimit(parent.right, file, hops - 1);
      case "MemberExpression": {
        if (parent.property === use && !parent.computed) return true; // `other.config`
        const name = getMethodName(parent);
        return parent.object === use && (name === null ? parent.parent?.type !== "AssignmentExpression" || parent.parent.left !== parent : !LIMITS.test(name));
      }
      case "Property":
        return parent.key === use && !parent.computed && !parent.shorthand; // `{ config: 1 }`
      case "SpreadElement":
        return parent.parent?.type === "ObjectExpression"; // copied
      case "CallExpression":
        return parent.callee !== use && (axiosMethod(parent, file.scope) !== undefined || READS_ONLY.test(getCalleeName(parent) ?? ""));
      default:
        return false;
    }
  };
  const reach = findEnclosingFunction(decl) ?? file.program;
  const uses = collectDescendants(reach, (n) => n.type === "Identifier" && n.name === binding.name && n !== decl);
  const answer = setsNoLimit(binding.initNode, file, hops - 1) && uses.every((use) => file.scope.resolveIdentifier(use) !== binding || isPlainUse(use));
  plainVariables.set(binding, answer);
  return answer;
};

/**
 * Is this axios config missing, or in plain sight with nothing in it that ends a call?
 * False when it cannot be read. `timeout: 0` is written on purpose, so it counts as a limit.
 */
const setsNoLimit = (raw: AstNode | null | undefined, file: SourceFile, hops = 3): boolean => {
  const n = bare(raw);
  if (!n) return true;
  if (hops <= 0) return false;
  switch (n.type) {
    case "Literal":
    case "TemplateLiteral": // `axios(url)`
      return true;
    case "BinaryExpression":
      return n.operator === "+";
    case "ObjectExpression":
      return (n.properties as AstNode[]).every((p) =>
        p.type === "SpreadElement" ? setsNoLimit(p.argument, file, hops - 1) : (!p.computed || p.key?.type === "Literal") && !LIMITS.test(nameOf(p)),
      );
    case "ConditionalExpression":
      return setsNoLimit(n.consequent, file, hops) && setsNoLimit(n.alternate, file, hops);
    case "LogicalExpression":
      return setsNoLimit(n.left, file, hops) && setsNoLimit(n.right, file, hops);
    case "Identifier":
      return n.name === "undefined" || holdsNoLimit(n, file, hops);
    default:
      return false;
  }
};

/** Which argument of each axios method is its config. */
const CONFIG_AT = new Map<string, number>([
  ["request", 0], ["create", 0], ["get", 1], ["delete", 1], ["head", 1], ["options", 1],
  ["post", 2], ["put", 2], ["patch", 2], ["postForm", 2], ["putForm", 2], ["patchForm", 2],
]);

export interface AxiosCall {
  /** `create` makes a client; everything else sends a request. */
  method: string;
  /** Nothing in the call itself ends it early. */
  unlimited: boolean;
}

/** The argument of this method that holds its config. Null when a spread hides it. */
const requestConfig = (call: AstNode, method: string | null): { config: AstNode | undefined } | null => {
  const args = call.arguments as AstNode[];
  // `axios(url)`, `axios(config)`, `axios(url, config)`
  const at = method === null ? Math.min(args.length, 2) - 1 : CONFIG_AT.get(method);
  if (at === undefined || args.slice(0, at + 1).some((a) => a.type === "SpreadElement")) return null;
  return { config: args[at] };
};

/** The method called on `axios` itself, null for `axios(…)`, undefined for any other call. */
const axiosMethod = (call: AstNode, scope: ScopeResolver): string | null | undefined => {
  const callee = bare(call.callee as AstNode);
  if (isAxios(callee, scope)) return null;
  return callee?.type === "MemberExpression" && isAxios(callee.object, scope) ? (getMethodName(callee) ?? undefined) : undefined;
};

/** What a call on `axios` itself does. Null for anything else, and for `axios.get(...args)`. */
export const axiosCall = (call: AstNode, file: SourceFile): AxiosCall | null => {
  const method = axiosMethod(call, file.scope);
  const found = method === undefined ? null : requestConfig(call, method);
  return found && { method: method ?? "request", unlimited: setsNoLimit(found.config, file) };
};

/** The address a request goes to, from its first argument or its config. */
export const axiosUrl = (call: AstNode): AstNode | undefined => {
  const first = bare((call.arguments as AstNode[])[0]);
  if (first?.type !== "ObjectExpression") return first ?? undefined;
  return (first.properties as AstNode[]).find((p) => p.type === "Property" && nameOf(p) === "url")?.value as AstNode | undefined;
};

/** `await axios.get(url, { responseType: "stream" })`: its `data` is the response body, still arriving. */
export const isAxiosStream = (raw: AstNode | null | undefined, file: SourceFile): boolean => {
  const call = bare(raw?.type === "AwaitExpression" ? (raw.argument as AstNode) : raw);
  if (call?.type !== "CallExpression" || axiosMethod(call, file.scope) === undefined) return false;
  return (call.arguments as AstNode[]).some(
    (arg) => arg.type === "ObjectExpression" && (arg.properties as AstNode[]).some((p) => p.type === "Property" && nameOf(p) === "responseType" && p.value?.value === "stream"),
  );
};

/** `Promise.race([axios.get(url), after(5000)])`, `withTimeout(() => axios.get(url), 5000)`: the caller has its own limit. */
export const isTimedByCaller = (call: AstNode): boolean => {
  for (let n = call, at = call.parent as AstNode | null | undefined; at; n = at, at = at.parent as AstNode | null | undefined) {
    if (at.type === "CallExpression" && at.callee !== n) {
      const name = getCalleeName(at) ?? getMethodName(at) ?? "";
      if (name === "Promise.race" || (/time(?:d|r|out)|deadline/i.test(name) && !/^(?:\w+\.)?set(?:Timeout|Interval)$/.test(name))) return true;
    }
    if (isFunctionLike(at) && at.parent?.type !== "CallExpression") return false;
  }
  return false;
};

/** Could this interceptor set a limit? One written elsewhere might. */
const mayLimit = (raw: AstNode | null | undefined, file: SourceFile): boolean => {
  const n = bare(raw);
  const handler = n?.type === "Identifier" ? file.scope.resolveIdentifier(n)?.initNode : n;
  if (!handler || !isFunctionLike(handler)) return true;
  return /\b(?:timeout|signal|cancelToken)\b/.test(file.sourceText.slice(handler.start, handler.end));
};

/**
 * `client.defaults.timeout = 5000`, `Object.assign(client.defaults, { timeout })`, an
 * interceptor that sets `config.timeout`: the client each of these limits.
 */
const limitedClients = (file: SourceFile): { client: AstNode; by: "defaults" | "interceptor" }[] => {
  const text = file.sourceText;
  if (!text.includes("defaults") && !text.includes("interceptors")) return [];
  const clientOf = (raw: AstNode | null | undefined, field: string): AstNode | null => {
    const n = bare(raw);
    return n?.type === "MemberExpression" && getMethodName(n) === field ? bare(n.object) : null;
  };
  const found: { client: AstNode; by: "defaults" | "interceptor" }[] = [];
  for (const n of collectDescendants(file.program, (x) => x.type === "AssignmentExpression" || x.type === "CallExpression")) {
    if (n.type === "AssignmentExpression") {
      const target = bare(n.left as AstNode);
      const client = target?.type === "MemberExpression" && getMethodName(target) === "timeout" ? clientOf(target.object, "defaults") : null;
      const off = n.right?.type === "Literal" ? !n.right.value : n.right?.type === "Identifier" && n.right.name === "undefined";
      if (client && !off) found.push({ client, by: "defaults" });
      continue;
    }
    const args = n.arguments as AstNode[];
    if (getCalleeName(n) === "Object.assign") {
      const client = clientOf(args[0], "defaults");
      if (client && !args.slice(1).every((a) => setsNoLimit(a, file))) found.push({ client, by: "defaults" });
    } else if (getMethodName(n) === "use") {
      const request = bare(bare(n.callee as AstNode)?.object as AstNode | undefined);
      const client = request?.type === "MemberExpression" && getMethodName(request) === "request" ? clientOf(request.object, "interceptors") : null;
      if (client && mayLimit(args[0], file)) found.push({ client, by: "interceptor" });
    }
  }
  return found;
};

interface ProjectLimits {
  /** `axios.defaults.timeout` is set, for every call and for every client made after it. */
  defaults: boolean;
  /** An interceptor on `axios` itself limits the calls, but not the clients. */
  interceptor: boolean;
  /** Some client imported from another file gets a limit there. */
  clients: boolean;
}

const projectLimits = new WeakMap<Pick<ProjectGraph, "modules">, ProjectLimits>();

/** What the project sets for axios as a whole. Read once per project. */
export const axiosLimitsOf = (graph: Pick<ProjectGraph, "modules">): ProjectLimits => {
  const known = projectLimits.get(graph);
  if (known) return known;
  const limits: ProjectLimits = { defaults: false, interceptor: false, clients: false };
  for (const module of graph.modules.values()) {
    for (const { client, by } of limitedClients(module)) {
      const kind = client.type === "Identifier" ? module.scope.resolveIdentifier(client)?.kind : undefined;
      // `configure(client)` may be given axios itself.
      if (isAxios(client, module.scope) || kind === "param") limits[by] = true;
      if (kind === "param" || kind === "import") limits.clients = true;
    }
  }
  projectLimits.set(graph, limits);
  return limits;
};

/*
 * The other packages of a workspace that run in the same process as this one.
 *
 * A scan of one package holds only its own files, and a default set in a package it
 * depends on is in force all the same. Read from disk rather than from the graph, so a
 * scan of a few changed files gets the same answer as a scan of everything.
 */

interface Manifest {
  dir: string;
  name: string;
  /** What is installed with it. `devDependencies` never run in production. */
  dependencies: ReadonlySet<string>;
  isWorkspaceRoot: boolean;
}

const SKIPPED_DIR_RE = /^(?:\..*|node_modules|dist|build|out|coverage|tests?|__tests__|__mocks__|e2e|fixtures?)$/;
const SOURCE_RE = /\.[cm]?[jt]s$/;
const TEST_FILE_RE = /\.(?:test|spec|d)\.[cm]?[jt]s$/;
/** `packages/@scope/name` is three folders down, and nobody nests them much deeper. */
const PACKAGE_DEPTH = 4;
const MAX_FILES = 5_000;

const readManifest = (dir: string): Manifest | null => {
  const text = readSettingsFile(join(dir, "package.json"));
  if (text === null) return null;
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    return {
      dir,
      name: String(json.name ?? ""),
      dependencies: new Set(Object.keys((json.dependencies as object | undefined) ?? {})),
      isWorkspaceRoot: json.workspaces !== undefined || existsSync(join(dir, "pnpm-workspace.yaml")),
    };
  } catch {
    return null;
  }
};

const entriesOf = (dir: string): Dirent[] => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** The folder of the nearest `package.json` above a file. */
const packageDirOf = (filePath: string): string | null => {
  for (let dir = dirname(filePath); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) return null;
  }
};

/** The package a file is in, and the workspace around it. */
const placeOf = (filePath: string): { own: Manifest; root: string } | null => {
  let own: Manifest | null = null;
  for (let dir = dirname(filePath); ; dir = dirname(dir)) {
    const manifest = readManifest(dir);
    own ??= manifest;
    if (own && manifest?.isWorkspaceRoot) return { own, root: dir };
    if (existsSync(join(dir, ".git")) || dirname(dir) === dir) return null;
  }
};

const packagesIn = (root: string): Map<string, Manifest> => {
  const found = new Map<string, Manifest>();
  const visit = (dir: string, depth: number): void => {
    for (const entry of entriesOf(dir)) {
      if (!entry.isDirectory() || SKIPPED_DIR_RE.test(entry.name)) continue;
      const child = join(dir, entry.name);
      const manifest = readManifest(child);
      if (manifest?.name) found.set(manifest.name, manifest);
      else if (depth < PACKAGE_DEPTH) visit(child, depth + 1);
    }
  };
  visit(root, 1);
  return found;
};

const someSource = (root: string, test: (text: string) => boolean): boolean => {
  const dirs = [root];
  let read = 0;
  for (let dir = dirs.pop(); dir !== undefined; dir = dirs.pop()) {
    for (const entry of entriesOf(dir)) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIR_RE.test(entry.name)) dirs.push(join(dir, entry.name));
      } else if (entry.isFile() && SOURCE_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
        if (++read > MAX_FILES) return false;
        if (test(readSettingsFile(join(dir, entry.name)) ?? "")) return true;
      }
    }
  }
  return false;
};

/**
 * Does a workspace package that runs together with this file's package have a source file
 * that passes the test? That is one it depends on, directly or through another one. A
 * plugin lists its host under `devDependencies`, so what its host loads counts as well,
 * provided every package that depends on the plugin loads it. Only packages that depend on
 * `library` themselves are read: no other can configure it.
 */
const someSiblingSource = (filePath: string, library: string, test: (text: string) => boolean): boolean => {
  const place = placeOf(filePath);
  if (!place || place.own.dir === place.root || place.own.dependencies.size === 0) return false;
  const { own } = place;
  const packages = packagesIn(place.root);
  const answers = new Map<Manifest, boolean>();
  const passes = (manifest: Manifest): boolean => {
    let answer = answers.get(manifest);
    if (answer === undefined) answers.set(manifest, (answer = manifest.dependencies.has(library) && someSource(manifest.dir, test)));
    return answer;
  };
  const isLoadedWith = (start: Manifest): boolean => {
    const reached = new Set<Manifest>([start]);
    for (const manifest of reached) {
      if (manifest.dir !== own.dir && passes(manifest)) return true;
      for (const name of manifest.dependencies) {
        const sibling = packages.get(name);
        if (sibling) reached.add(sibling);
      }
    }
    return false;
  };
  /** A host may be a plugin itself. Packages that depend on each other in a ring prove nothing. */
  const isCovered = (manifest: Manifest, seen: ReadonlySet<string>): boolean => {
    if (seen.has(manifest.name)) return false;
    if (isLoadedWith(manifest)) return true;
    const hosts = [...packages.values()].filter((other) => other.dependencies.has(manifest.name));
    return hosts.length > 0 && hosts.every((host) => isCovered(host, new Set([...seen, manifest.name])));
  };
  return isCovered(own, new Set());
};

/** At the start of a line, so it runs when the file is loaded and not in some function. */
const SETS_DEFAULT_TIMEOUT_RE = /^axios\.defaults\.timeout\s*=\s*[1-9]/m;
const siblingDefaults = new WeakMap<Pick<ProjectGraph, "modules">, Map<string, boolean>>();

/** Does another package of the workspace, loaded with this one, set `axios.defaults.timeout`? */
export const isLimitedBySibling = (filePath: string, graph: Pick<ProjectGraph, "modules">): boolean => {
  let known = siblingDefaults.get(graph);
  if (!known) siblingDefaults.set(graph, (known = new Map()));
  const dir = packageDirOf(filePath) ?? "";
  let answer = known.get(dir);
  if (answer === undefined) {
    answer = someSiblingSource(filePath, "axios", (text) => SETS_DEFAULT_TIMEOUT_RE.test(text));
    known.set(dir, answer);
  }
  return answer;
};

/** `const api = axios.create(…)`, `this.api = …`, `api = …` in a class: what later code calls the client. */
const clientName = (create: AstNode): string | null => {
  let holder = create.parent as AstNode | null | undefined;
  while (holder && /^(?:ParenthesizedExpression|TS(?:As|NonNull|Satisfies)Expression)$/.test(holder.type)) holder = holder.parent;
  if (holder?.type === "VariableDeclarator") return holder.id?.type === "Identifier" ? holder.id.name : null;
  if (holder?.type === "AssignmentExpression") return staticMemberPath(holder.left as AstNode);
  return holder?.type === "PropertyDefinition" && !holder.computed ? `this.${holder.key?.name}` : null;
};

/** Libraries that take the client and add no time limit to it. */
const ADDS_NO_LIMIT = /retry/i;

/**
 * Does the file that makes this client also limit it: its defaults, an interceptor, or
 * each call made through it? A function that is handed the client could do the same.
 */
export const isClientLimitedLater = (create: AstNode, file: SourceFile): boolean => {
  const name = clientName(create);
  if (name === null) return false;
  if (limitedClients(file).some(({ client }) => staticMemberPath(client) === name)) return true;
  const calls = collectDescendants(file.program, (n) => n.type === "CallExpression");
  if (calls.some((c) => !ADDS_NO_LIMIT.test(getCalleeName(c) ?? "") && !READS_ONLY.test(getCalleeName(c) ?? "") && (c.arguments as AstNode[]).some((a) => staticMemberPath(bare(a)) === name))) return true;
  const requests = calls.flatMap((c) => {
    const callee = bare(c.callee as AstNode);
    if (staticMemberPath(callee) === name) return [requestConfig(c, null)];
    const method = callee?.type === "MemberExpression" && staticMemberPath(callee.object as AstNode) === name ? getMethodName(callee) : null;
    return method !== null && CONFIG_AT.has(method) ? [requestConfig(c, method)] : [];
  });
  return requests.length > 0 && requests.every((r) => r === null || !setsNoLimit(r.config, file));
};
