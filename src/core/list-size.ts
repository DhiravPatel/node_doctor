/**
 * Can this list be long? Answered from where its elements come from.
 *
 * `rows.map(send)` says nothing about how many rows there are. A list that came with the
 * request is as long as its sender likes, and a query without a limit returns the table as
 * it will be in a year. A person's own accounts, the parts of one record or the folders of
 * a workspace are a few, and no code says so. So this looks for a reason to believe the
 * list is long, and the absence of one is the answer "not known to be".
 *
 * Callers are only ever asked for such a reason, never for its absence: a scan of changed
 * files does not see them all, and it must not report what a full scan does not.
 */

import type { AstNode } from "./types.ts";
import type { ModuleFacts, ProjectGraph } from "./graph.ts";
import { findEnclosingFunction, getCalleeName, getMethodName, getObjectProperty, getReceiverName, isFunctionLike, unwrapChain } from "./ast.ts";
import { declarationOf } from "./closed-type.ts";
import { rootOf } from "./query-calls.ts";
import { CATEGORY_KEY_RE, isBoundedWhere, resolveFilter, unwrapValue } from "./query-filter.ts";
import { constInitializer, destructuredMember, fixedNumber, type Binding } from "./scope.ts";
import { collectDescendants, walk } from "./walk.ts";

/** Names and functions followed in a row; what one expression says costs nothing. */
const MAX_HOPS = 10;

/** Returns every row that matches, on any database client. */
const READS_MANY = /^(?:find|findAll|findMany|findBy|findAndCount(?:All|By)?|getMany|getRawMany|select|query|queryRaw|execute|raw|rawQuery|aggregate|scan|groupBy|distinct|toArray|fetchAll|all|lean|exec)$|^\$queryRaw(?:Unsafe)?$|(?:Raw|Clickhouse|Sql|Mysql|Postgres)\w*(?:Query|Select)$|^(?:execute|run)\w*(?:Query|Sql)$/i;
/** `getAllCampaigns()`, `listUsers()`: a helper that says it returns them all. */
const SAYS_ALL = /^(?:get|fetch|load|find|list|read)_?All(?![a-z])|(?:^|[a-z])All$/;
/** `findAllByTeamId(id)`, `findAllForBooking(id)`: all that one of them has. `findAllByIds` is not of one. */
const OF_ONE = /AllBy\w*?(?:Id|Uid|Uuid)(?![a-z])|AllFor[A-Z]\w*(?<!s)$/;
/** What a pattern matches. One folder read with `readdir` is as often the program's own. */
const LISTS_FILES = /^(?:glob|globSync|globby|fg|walkDir)$/;
const READS_REQUEST = /pars|valid|decode|cast|normali[sz]e|sanitize|safe/i;
/** The same elements, or some of them, or something made from each. */
const KEEPS_ELEMENTS = new Set(["filter", "map", "flatMap", "flat", "concat", "sort", "toSorted", "reverse", "toReversed", "slice", "values", "keys", "entries", "trim", "toLowerCase", "toUpperCase", "split"]);
const LIMITS = new Set(["limit", "take", "first", "top"]);
const LIMIT_KEYS = ["take", "limit", "$limit", "pageSize", "per_page", "perPage", "top"];

/** `take: 1000` is a limit on the memory, not on how much is started at once. */
const MOST_IN_A_PAGE = 200;

/** Parameters that hold what the sender of a request wrote. */
const REQUEST_NAME = /^(?:input|dto|body|payload|query)$|(?:Dto|DTO|Input|Payload|Body)$/;
const REQUEST_PART = /^(?:req|request|body|query|params)$/;
/** Put on the request by the server itself. */
const SERVER_PART = /^(?:user|auth|session|account|state|locals|app|container|tenant|config|services?|files?)$/;
/** Names of whole tables' worth of things. */
const MANY_NAME = /(?:^|[a-z_])(?:ids|recipients|rows|records|customers|restaurants|outlets|merchants|tenants|contacts|leads|orders|emails|phones|numbers|invites|invitations)$/i;

export interface ListSource {
  kind: "request" | "query" | "files" | "name";
}

interface Callers {
  of(fn: AstNode, name: string): { call: AstNode; module: ModuleFacts }[];
}

const indexes = new WeakMap<ProjectGraph, Callers>();

/** Calls by the last part of the name they use; each is then resolved only if it is asked about. */
const callersIn = (graph: ProjectGraph): Callers => {
  let found = indexes.get(graph);
  if (found) return found;
  const byName = new Map<string, { call: AstNode; module: ModuleFacts }[]>();
  for (const module of graph.modules.values()) {
    walk(module.program, {
      enter: (n) => {
        if (n.type !== "CallExpression") return;
        const callee = unwrapChain(n.callee as AstNode);
        const name = callee?.type === "Identifier" ? callee.name : getMethodName(n);
        if (!name) return;
        const same = byName.get(name);
        if (same) same.push({ call: n, module });
        else byName.set(name, [{ call: n, module }]);
      },
    });
  }
  found = { of: (fn, name) => (byName.get(name) ?? []).filter(({ call, module }) => graph.resolveCallee(call, module.filePath) === fn) };
  indexes.set(graph, found);
  return found;
};

const nameOfFunction = (fn: AstNode): string | null => {
  const holder = fn.parent;
  const name = fn.id ?? (holder?.type === "VariableDeclarator" ? holder.id : holder?.type === "MethodDefinition" || holder?.type === "PropertyDefinition" || holder?.type === "Property" ? holder.key : null);
  return name?.type === "Identifier" ? name.name : null;
};

const typeNameOf = (declared: AstNode | null | undefined): string => {
  const type = declared?.typeAnnotation?.typeAnnotation as AstNode | undefined;
  return type?.type === "TSTypeReference" ? String(type.typeName?.name ?? type.typeName?.right?.name ?? "") : "";
};

/** Everything that puts elements into this list after it was made. */
const additionsTo = (binding: Binding, module: ModuleFacts): { value: AstNode; at: AstNode; spread: boolean }[] => {
  const out: { value: AstNode; at: AstNode; spread: boolean }[] = [];
  walk(module.program, {
    enter: (n) => {
      if (n.type === "CallExpression" && /^(?:push|unshift|add|set)$/.test(getMethodName(n) ?? "")) {
        const on = unwrapChain(n.callee as AstNode)?.object as AstNode | undefined;
        if (on?.type !== "Identifier" || on.name !== binding.name || module.scope.resolveIdentifier(on) !== binding) return;
        for (const arg of n.arguments as AstNode[]) out.push(arg.type === "SpreadElement" ? { value: arg.argument, at: n, spread: true } : { value: arg, at: n, spread: false });
      } else if (n.type === "AssignmentExpression" && n.left?.type === "Identifier" && n.left.name === binding.name && module.scope.resolveIdentifier(n.left) === binding) {
        out.push({ value: n.right, at: n, spread: true });
      }
    },
  });
  return out;
};

/** `new Set(users.map((u) => u.roleId))`: as many as there are roles, however many users. */
const isSetOfKinds = (made: AstNode): boolean => {
  const map = getCalleeName(made) === "Set" ? unwrapChain(made.arguments[0] as AstNode) : null;
  const fn = map?.type === "CallExpression" && getMethodName(map) === "map" ? unwrapChain((map.arguments as AstNode[])[0]) : null;
  const value = isFunctionLike(fn) ? unwrapChain(fn!.body as AstNode) : null;
  return value?.type === "MemberExpression" && !value.computed && CATEGORY_KEY_RE.test(String(value.property?.name));
};

/** Where a list that can be long gets its elements, or null when nothing says it can. */
export const sourceOfLongList = (raw: AstNode, module: ModuleFacts, graph: ProjectGraph): ListSource | null => {
  const open = new Set<unknown>();

  /** `take: undefined` takes everything. */
  const isGiven = (size: AstNode | undefined, file: ModuleFacts): boolean =>
    size !== undefined && !(size.type === "Identifier" && size.name === "undefined") && (fixedNumber(size, file.scope) ?? 0) <= MOST_IN_A_PAGE;
  const limited = (call: AstNode, file: ModuleFacts): boolean =>
    (LIMITS.has(getMethodName(call) ?? "") && isGiven(call.arguments[0] ?? call, file)) ||
    (call.arguments as AstNode[]).some((arg) => {
      const options = unwrapChain(arg);
      if (options?.type === "ObjectExpression") return LIMIT_KEYS.some((k) => isGiven(getObjectProperty(options, k)?.value as AstNode | undefined, file));
      return options?.type === "ArrayExpression" && (options.elements as AstNode[]).some((e) => e?.type === "ObjectExpression" && isGiven(getObjectProperty(e, "$limit")?.value as AstNode | undefined, file));
    });

  /** `LIMIT 20`, `LIMIT ?`, `LIMIT ${PAGE}`, unless the number is there to read and large. */
  const limitedText = (args: AstNode[], file: ModuleFacts): boolean => {
    const text = args.map((a) => file.sourceText.slice(a.start, a.end)).join(" ");
    const size = /\blimit\s+(?:(\d+)|\$\{\s*(\w+)\s*\}|\$|\?|:)/i.exec(text);
    if (!size) return false;
    const named = size[2] ? constInitializer(file.scope.getBinding(size[2], args[0]!)) : null;
    return Number(size[1] ?? (named && fixedNumber(named, file.scope)) ?? 0) <= MOST_IN_A_PAGE;
  };

  /** The request object itself. What was merely looked up with something from it is not what the sender wrote. */
  const isRequest = (id: AstNode, file: ModuleFacts): boolean => {
    const binding = file.scope.resolveIdentifier(id);
    if (!binding || binding.kind === "param") return file.taintedBindings.hasRef(id);
    // `const { request, response } = ctx`
    const taken = destructuredMember(binding);
    const from = unwrapChain(taken ? taken.object : constInitializer(binding));
    if (taken && !REQUEST_PART.test(taken.key)) return false;
    if (from?.type === "MemberExpression" && !REQUEST_PART.test(String(from.property?.name))) return false;
    const root = from && rootOf(from);
    return root?.type === "Identifier" && root.name !== id.name && isRequest(root, file);
  };

  /** `{ where: { id: { in: ids } } }` gives back as many as were asked for, `{ where: { userId } }` what one person has. */
  const byFilter = (call: AstNode, file: ModuleFacts, hops: number): { source: ListSource | null } | null => {
    const first = resolveFilter((call.arguments as AstNode[])[0], file);
    if (first?.type !== "ObjectExpression") return null;
    const raw = (getObjectProperty(first, "where")?.value as AstNode | undefined) ?? first;
    const model = getReceiverName(call) ?? "";
    const filter = resolveFilter(raw, file);
    if (!isBoundedWhere(raw, call, model, file)) return null;
    for (const p of filter?.type === "ObjectExpression" ? (filter.properties as AstNode[]) : []) {
      const value = p.type === "Property" ? unwrapValue(p.value as AstNode) : null;
      const keys = value?.type === "ObjectExpression" ? ((getObjectProperty(value, "in") ?? getObjectProperty(value, "$in"))?.value as AstNode | undefined) : undefined;
      if (keys) return { source: look(keys, file, hops) };
    }
    return { source: null };
  };

  /** The iterable of every loop, and the list of every callback, around this node up to where the list was made. */
  const repeatedBy = (at: AstNode, binding: Binding): AstNode[] => {
    const home = findEnclosingFunction(binding.declNode);
    const out: AstNode[] = [];
    for (let n = at.parent as AstNode | null | undefined; n && n !== home; n = n.parent as AstNode | null | undefined) {
      if (n.type === "ForOfStatement" || n.type === "ForInStatement") out.push(n.right as AstNode);
      if (n.type === "ForStatement" || n.type === "WhileStatement") {
        const length = collectDescendants((n.test ?? n) as AstNode, (m) => m.type === "MemberExpression" && m.property?.name === "length");
        out.push(...length.map((m) => m.object as AstNode));
      }
      if (isFunctionLike(n) && n.parent?.type === "CallExpression" && /^(?:forEach|map|reduce|flatMap)$/.test(getMethodName(n.parent) ?? "")) out.push(unwrapChain(n.parent.callee as AstNode)!.object as AstNode);
    }
    return out;
  };

  /** `while (more) { rows.push(...(await nextPage())); }`, `for await (const s of client.list()) names.push(s.name)`: all the pages there are. */
  const readsEveryPage = (at: AstNode, spread: boolean, binding: Binding): boolean => {
    const home = findEnclosingFunction(binding.declNode);
    for (let n = at.parent as AstNode | null | undefined; n && n !== home && !isFunctionLike(n); n = n.parent as AstNode | null | undefined) {
      if (n.type === "ForOfStatement" && n.await) return /(?:^|\.)(?:list|iterate|scan|paginate|all|get)\w*$/i.test((unwrapChain(n.right)?.type === "CallExpression" && getCalleeName(unwrapChain(n.right)!)) || "");
      if (spread && /^(?:Do)?WhileStatement$/.test(n.type) && collectDescendants(n.body as AstNode, (x) => x.type === "AwaitExpression", isFunctionLike).length > 0) return true;
    }
    return false;
  };

  /** What a function of the project returns, read at one key of an object or one place of an array. */
  const takenFromResult = (binding: Binding, file: ModuleFacts, hops: number): ListSource | null => {
    const slot = binding.declNode.parent?.type === "AssignmentPattern" ? binding.declNode.parent : binding.declNode;
    const pattern = slot.parent?.type === "Property" ? slot.parent.parent : slot.parent;
    const made = pattern?.parent?.type === "VariableDeclarator" ? unwrapChain(pattern.parent.init as AstNode | null) : null;
    const call = made?.type === "AwaitExpression" ? unwrapChain(made.argument as AstNode) : made;
    const target = call?.type === "CallExpression" && hops > 0 ? graph.resolveCall(call, file.filePath) : null;
    if (!target || open.has(target.fn) || target.fn.body?.type !== "BlockStatement") return null;
    const key = slot.parent!.type === "Property" ? String(slot.parent!.key?.name) : null;
    const at = key === null ? (pattern!.elements as (AstNode | null)[]).indexOf(slot) : -1;
    open.add(target.fn);
    let source: ListSource | null = null;
    for (const r of collectDescendants(target.fn.body, (n) => n.type === "ReturnStatement" && n.argument, isFunctionLike)) {
      const value = unwrapChain(r.argument as AstNode);
      const part = key !== null && value?.type === "ObjectExpression" ? (getObjectProperty(value, key)?.value as AstNode | undefined) : value?.type === "ArrayExpression" && at >= 0 ? (value.elements as (AstNode | null)[])[at] : null;
      if (part && part.type !== "SpreadElement") source ??= look(part, target.module, hops - 1);
    }
    open.delete(target.fn);
    return source;
  };

  /** `request.input("ids")`, `req.body.split(",")`: read off the request. */
  const isRequestRead = (on: AstNode, file: ModuleFacts): boolean => {
    const root = rootOf(on);
    return root?.type === "Identifier" && isRequest(root, file);
  };

  const fromParameter = (binding: Binding, file: ModuleFacts, hops: number): ListSource | null => {
    const fn = findEnclosingFunction(binding.declNode);
    if (!fn) return null;
    // `({ ids }: Options) =>`, `(ids: string[] = []) =>`
    let holder = binding.declNode;
    while (holder.parent && holder.parent !== fn) holder = holder.parent;
    const at = (fn.params as AstNode[]).indexOf(holder);
    if (at === -1) return null;
    const plain = holder.type === "AssignmentPattern" ? (holder.left as AstNode) : holder;
    const call = fn.parent;
    // The element of an outer list: `teams.map((team) => …)` has one team here.
    if (call?.type === "CallExpression" && (call.arguments as AstNode[]).includes(fn)) return null;
    if (REQUEST_NAME.test(typeNameOf(plain)) || REQUEST_NAME.test(binding.name) || (plain.type === "Identifier" && REQUEST_NAME.test(plain.name))) return { kind: "request" };
    const name = nameOfFunction(fn);
    if (name) {
      for (const { call: c, module: from } of callersIn(graph).of(fn, name)) {
        let given = unwrapChain((c.arguments as AstNode[])[at]);
        if (plain.type === "ObjectPattern") {
          const key = binding.declNode.parent?.type === "AssignmentPattern" ? binding.declNode.parent.parent?.key : binding.declNode.parent?.key;
          given = given?.type === "ObjectExpression" ? ((getObjectProperty(given, String(key?.name ?? ""))?.value as AstNode | undefined) ?? null) : given;
        }
        const source = given && look(given, from, hops - 1);
        if (source) return source;
      }
    }
    return MANY_NAME.test(binding.name) ? { kind: "name" } : null;
  };

  /** The initializer, or the one promise of `const [[rows], total] = await Promise.all([…])` that this name waits for. */
  const madeFrom = (binding: Binding): AstNode | null => {
    const init = unwrapChain(binding.initNode);
    const call = init?.type === "AwaitExpression" ? unwrapChain(init.argument as AstNode) : null;
    const all = call?.type === "CallExpression" && /^Promise\.(?:all|allSettled)$/.test(getCalleeName(call) ?? "") ? unwrapChain((call.arguments as AstNode[])[0]) : null;
    if (all?.type !== "ArrayExpression") return init;
    let part: AstNode = binding.declNode;
    while (part.parent && part.parent.type !== "VariableDeclarator") {
      if (part.parent.type === "ArrayPattern" && part.parent.parent?.type === "VariableDeclarator") return (all.elements as (AstNode | null)[])[(part.parent.elements as (AstNode | null)[]).indexOf(part)] ?? null;
      part = part.parent;
    }
    return init;
  };

  const fromBinding = (id: AstNode, file: ModuleFacts, hops: number): ListSource | null => {
    const binding = file.scope.resolveIdentifier(id);
    if (!binding) return MANY_NAME.test(id.name) ? { kind: "name" } : null;
    if (open.has(binding)) return null;
    open.add(binding);
    try {
      if (binding.kind === "param") return fromParameter(binding, file, hops);
      if (binding.kind === "import") {
        const found = declarationOf(id.name, file, graph);
        const from = found && graph.modules.get(found.file.filePath);
        return from && found.node.init ? look(found.node.init as AstNode, from, hops - 1) : null;
      }
      if (binding.kind === "function" || binding.kind === "class") return null;
      const made = madeFrom(binding);
      const first = made && look(made, file, hops - 1);
      if (first) return first;
      if (binding.declNode.parent?.type !== "VariableDeclarator") {
        const taken = takenFromResult(binding, file, hops);
        if (taken) return taken;
      }
      for (const { value, at, spread } of additionsTo(binding, file)) {
        if (spread) {
          const source = look(value, file, hops - 1);
          if (source) return source;
        }
        if (readsEveryPage(at, spread && at.type === "CallExpression", binding)) return { kind: "query" };
        for (const list of repeatedBy(at, binding)) {
          const source = look(list, file, hops - 1);
          if (source) return source;
        }
      }
      return null;
    } finally {
      open.delete(binding);
    }
  };

  const fromCall = (call: AstNode, file: ModuleFacts, hops: number): ListSource | null => {
    const callee = unwrapChain(call.callee as AstNode);
    const method = getMethodName(call) ?? (callee?.type === "Identifier" ? callee.name : "");
    const full = getCalleeName(call) ?? "";
    const args = call.arguments as AstNode[];
    const on = callee?.type === "MemberExpression" ? (callee.object as AstNode) : null;
    if (/^(?:Array\.from|Object\.(?:keys|values|entries|fromEntries)|Promise\.(?:all|allSettled)|JSON\.parse|\w*[cC]hunk|(?:_|lodash)\.\w+|get|String|Math\.\w+|\w*[uU]niq\w*)$/.test(full)) return args[0] ? look(args[0], file, hops) : null;
    if (LISTS_FILES.test(method)) return { kind: "files" };
    if (limited(call, file)) return null;
    // `this.getInputData()` in an n8n node: every item the workflow passes on.
    if (full === "this.getInputData") return { kind: "request" };
    if (on && KEEPS_ELEMENTS.has(method) && !(method === "slice" && args.length > 1)) {
      const source = look(on, file, hops);
      if (source) return source;
      return method === "concat" ? args.reduce<ListSource | null>((found, a) => found ?? look(a, file, hops), null) : null;
    }
    // `ignore.filterFiles(paths, options)`: fewer of the same.
    if (/^(?:filter|sort|dedupe|unique)/.test(method) && args[0]) {
      const source = look(args[0], file, hops);
      if (source) return source;
    }
    // `xs.find((x) => …)` is one element of a list in memory.
    if (isFunctionLike(unwrapChain(args[0]))) return null;
    // `projects.findAll({ user_id })` on the project's own class: what it runs is given the filter, and cannot tell what is in it.
    const own = /^find/.test(method) && unwrapChain(args[0])?.type === "ObjectExpression" ? byFilter(call, file, hops) : null;
    if (own) return own.source;
    const target = hops > 0 ? graph.resolveCall(call, file.filePath) : null;
    if (target && !open.has(target.fn)) {
      open.add(target.fn);
      const body = target.fn.body as AstNode;
      const returned = body.type === "BlockStatement" ? collectDescendants(body, (n) => n.type === "ReturnStatement" && n.argument, isFunctionLike).map((n) => n.argument as AstNode) : [body];
      let source: ListSource | null = null;
      for (const value of returned) source ??= look(value, target.module, hops - 1);
      open.delete(target.fn);
      return source;
    }
    if (on && isRequestRead(on, file)) return { kind: "request" };
    if (READS_REQUEST.test(full)) {
      for (const a of args) {
        const source = look(a, file, hops);
        if (source) return source;
      }
    }
    if (READS_MANY.test(method)) {
      const filtered = byFilter(call, file, hops);
      if (filtered) return filtered.source;
      // A chain may be limited further in: `Model.find().limit(5).lean()`.
      for (let n = on && unwrapChain(on); n?.type === "CallExpression"; n = unwrapChain(unwrapChain(n.callee as AstNode)?.object as AstNode | undefined)) {
        if (limited(n, file)) return null;
        // `.select({ id: 1 })` names columns.
        const inner = READS_MANY.test(getMethodName(n) ?? "") && getMethodName(n) !== "select" ? byFilter(n, file, hops) : null;
        if (inner) return inner.source;
      }
      return limitedText(args, file) ? null : { kind: "query" };
    }
    return SAYS_ALL.test(method) && !OF_ONE.test(method) ? { kind: "query" } : null;
  };

  const look = (value: AstNode, file: ModuleFacts, hops: number): ListSource | null => {
    const node = unwrapChain(value);
    if (!node || hops < 0) return null;
    switch (node.type) {
      case "AwaitExpression":
        return look(node.argument as AstNode, file, hops);
      case "LogicalExpression":
        return look(node.left as AstNode, file, hops) ?? look(node.right as AstNode, file, hops);
      case "ConditionalExpression":
        return look(node.consequent as AstNode, file, hops) ?? look(node.alternate as AstNode, file, hops);
      case "ArrayExpression":
        return (node.elements as (AstNode | null)[]).reduce<ListSource | null>((found, e) => found ?? (e?.type === "SpreadElement" ? look(e.argument as AstNode, file, hops) : null), null);
      case "BinaryExpression":
        return look(node.left as AstNode, file, hops);
      case "NewExpression":
        if (isSetOfKinds(node)) return null;
        return /^(?:Set|Map)$/.test(getCalleeName(node) ?? "") && node.arguments[0] ? look(node.arguments[0] as AstNode, file, hops) : null;
      case "Identifier":
        return isRequest(node, file) ? { kind: "request" } : fromBinding(node, file, hops);
      case "MemberExpression":
        if (!node.computed && MANY_NAME.test(String(node.property?.name))) return { kind: "name" };
        return SERVER_PART.test(String(node.property?.name)) ? null : look(node.object as AstNode, file, hops);
      case "ObjectExpression": {
        // `Array.from({ length: rows.length })`
        const length = getObjectProperty(node, "length")?.value as AstNode | undefined;
        return length ? look(length, file, hops) : null;
      }
      case "CallExpression":
        return fromCall(node, file, hops);
      default:
        return null;
    }
  };

  return look(raw, module, MAX_HOPS);
};
