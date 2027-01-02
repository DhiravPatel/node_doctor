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

/** `chunk`, `_.chunk`, `chunkArray`, `splitIntoChunks`. */
const CUTS = /^(?:chunk|chunk(?:Array|List|Items)|(?:split|cut|to)\w*Chunks?|\w+Chunk)$/;
/** A list cut in pieces this small still has many pieces. */
const SMALL_CHUNK = 100;

/** Names and functions followed in a row; what one expression says costs nothing. */
const MAX_HOPS = 10;

/** Returns every row that matches, on any database client. */
const READS_MANY = /^(?:find|findAll|findMany|findBy|findAndCount(?:All|By)?|getMany|getRawMany|select|query|queryRaw|execute|raw|rawQuery|aggregate|scan|groupBy|distinct|toArray|fetchAll|all|lean|exec)$|^\$queryRaw(?:Unsafe)?$|(?:Raw|Clickhouse|Sql|Mysql|Postgres)\w*(?:Query|Select)$|^(?:execute|run)\w*(?:Query|Sql)$/i;
/** Steps of a query that change what it returns, not that it returns rows: `db.from("t").select().orderBy("id")`. */
const REFINES_QUERY = /^(?:limit|offset|skip|order|orderBy|sort|where\w*|andWhere\w*|from|join|\w+Join|groupBy|having|if|when|populate|maxTimeMS|hint|option|setOptions|collation|session|read|batchSize|allowDiskUse|comment|preload|cast)$/;
/** One row, whatever is chained onto it: `Model.findOne({ id }).lean().exec()`. */
const READS_ONE = /^(?:findOne|findUnique|findFirst|findById|findByPk|findOneBy)(?![a-z])/;
/** `getAllCampaigns()`, `listUsers()`: a helper that says it returns them all. */
const SAYS_ALL = /^(?:get|fetch|load|find|list|read)_?All(?![a-z])|(?:^|[a-z])All$/;
/** `findAllByTeamId(id)`, `findAllForBooking(id)`: all that one of them has. `findAllByIds` is not of one. */
const OF_ONE = /AllBy\w*?(?:Id|Uid|Uuid)(?![a-z])|AllFor[A-Z]\w*(?<!s)$/;
/** `findManyByIds({ ids })`, in a package that is not scanned: as many as were asked for. */
const BY_KEYS = /^(?:find|get|fetch|load|list)\w*By(?:Ids|Uids|Emails|\w+Ids)(?![a-z])/;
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
/** What somebody puts together by hand on one screen, a few at a time, though the code sets no limit. */
const COMPOSED_BY_HAND = /(?:^|[a-z_])(?:steps|cards|slides|images|videos|creatives|discounts|(?:tax|cess|cwt)(?:es|_?totals)|attachments|presets|conditions|ranges|tabs|limitTypes)$|^carousel/i;
/** `row.connection.campaignIds`, `settings.recipients`: what somebody filled in on a settings page. */
const SETTINGS = /(?:settings?|config|configuration|connection|preferences)$/i;
/** What one person or thing is in or has a few of: `teamIds`, `roleIds`. */
const FEW_NAME = /(?:team|org|organi[sz]ation|workspace|calendar|role|permission|category|tag)_?ids$/i;
/** The account or team many rows share. */
const FEW_KEY = /(?:team|org|organi[sz]ation|workspace|account|signup)_?id$|^(?:team|role|status|type|kind|category|country|plan)$/i;
/** Names of whole tables' worth of things. */
const MANY_NAME = /(?:^|[a-z_])(?:ids|recipients|rows|records|customers|restaurants|outlets|merchants|tenants|contacts|leads|orders|emails|phones|numbers|invites|invitations)$/i;

export interface ListSource {
  /** `name` is the weakest: nothing but what the list is called. */
  kind: "request" | "query" | "files" | "name";
}

const isManyName = (name: string): boolean => MANY_NAME.test(name) && !FEW_NAME.test(name);

/** Is this what something belongs to, by its column: `user_id`, `teamId`? Everybody can have the same `status_id`. */
const isOwnerKey = (column: string): boolean => /(?:^|\.)(?:id|\w+_id|\w*[a-z]Id)$/.test(column) && !CATEGORY_KEY_RE.test(column);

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

const getMemberText = (n: AstNode): string => (n.type === "MemberExpression" && !n.computed && n.object?.type === "Identifier" ? `${n.object.name}.${n.property?.name}` : "");

const nameOfFunction = (fn: AstNode): string | null => {
  const holder = fn.parent;
  const name = fn.id ?? (holder?.type === "VariableDeclarator" ? holder.id : holder?.type === "MethodDefinition" || holder?.type === "PropertyDefinition" || holder?.type === "Property" ? holder.key : null);
  return name?.type === "Identifier" ? name.name : null;
};

/** `attendees: NonNullable<TNoShowInputSchema["attendees"]>`: a part of what a request is checked against. */
const isTypedAsInput = (pattern: AstNode, key: string, module: ModuleFacts): boolean => {
  const type = pattern.typeAnnotation?.typeAnnotation as AstNode | undefined;
  const member = type?.type === "TSTypeLiteral" ? (type.members as AstNode[]).find((m) => m.type === "TSPropertySignature" && m.key?.name === key) : null;
  return !!member?.typeAnnotation && /(?:Input(?:Schema)?|Dto|DTO|Body)\[/.test(module.sourceText.slice(member.typeAnnotation.start, member.typeAnnotation.end));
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

/** The column a value is, through `String(row.roleId)` and `row.roleId ?? null`. */
const columnOf = (raw: AstNode | null | undefined): string | null => {
  const value = unwrapChain(raw);
  if (value?.type === "CallExpression" && /^(?:String|Number)$/.test(getCalleeName(value) ?? "")) return columnOf(value.arguments[0] as AstNode);
  if (value?.type === "LogicalExpression" && value.operator !== "&&") return columnOf(value.left as AstNode);
  return value?.type === "MemberExpression" && !value.computed ? String(value.property?.name) : null;
};

/** `new Set(users.map((u) => u.roleId))`: as many as there are roles, however many users. */
const isSetOfKinds = (made: AstNode): boolean => {
  const map = getCalleeName(made) === "Set" ? unwrapChain(made.arguments[0] as AstNode) : null;
  const fn = map?.type === "CallExpression" && getMethodName(map) === "map" ? unwrapChain((map.arguments as AstNode[])[0]) : null;
  const column = isFunctionLike(fn) ? columnOf(fn!.body as AstNode) : null;
  return column !== null && (CATEGORY_KEY_RE.test(column) || FEW_KEY.test(column));
};

/**
 * `groups.set(row.restaurant_id, [...(groups.get(row.restaurant_id) ?? []), row])`: as many as
 * there are groups, which is fewer than there are rows. The key, or null when nothing is grouped.
 */
const groupKeyOf = (set: AstNode, binding: Binding, module: ModuleFacts): string | null => {
  const key = getMethodName(set) === "set" ? unwrapChain((set.arguments as AstNode[])[0]) : null;
  if (!key) return null;
  const textOf = (n: AstNode): string => module.sourceText.slice(n.start, n.end);
  const home = findEnclosingFunction(set) ?? module.program;
  const looksUp = (n: AstNode): boolean => {
    const on = n.type === "CallExpression" && /^(?:get|has)$/.test(getMethodName(n) ?? "") ? unwrapChain((unwrapChain(n.callee as AstNode) as AstNode).object as AstNode) : null;
    return on?.type === "Identifier" && on.name === binding.name && !!n.arguments[0] && textOf(n.arguments[0]) === textOf(key);
  };
  if (collectDescendants(home, looksUp).length === 0) return null;
  const made = key.type === "Identifier" ? constInitializer(module.scope.resolveIdentifier(key)) : key;
  return columnOf(made) ?? (key.type === "Identifier" ? key.name : "");
};

/** `if (batch.length >= 500) { batches.push(batch); batch = []; }`: what is pushed is emptied for the next ones. */
const isFullBatch = (push: AstNode, home: AstNode, module: ModuleFacts): boolean => {
  const batch = push.type === "CallExpression" ? unwrapChain((push.arguments as AstNode[])[0]) : null;
  const binding = batch?.type === "Identifier" ? module.scope.resolveIdentifier(batch) : null;
  if (!binding || unwrapChain(binding.initNode)?.type !== "ArrayExpression") return false;
  const isEmptied = (n: AstNode): boolean =>
    n.type === "AssignmentExpression" && n.operator === "=" && n.left.type === "Identifier" && n.right.type === "ArrayExpression" && (n.right.elements as unknown[]).length === 0 && module.scope.resolveIdentifier(n.left as AstNode) === binding;
  return collectDescendants(home, isEmptied).length > 0;
};

/** `for (let i = 0; i < ids.length; i += SIZE) chunks.push(ids.slice(i, i + SIZE))`: one per thousand, not one each. */
const isCutIntoChunks = (push: AstNode, binding: Binding, module: ModuleFacts): boolean => {
  const home = findEnclosingFunction(binding.declNode);
  if (home && isFullBatch(push, home, module)) return true;
  for (let n = push.parent as AstNode | null | undefined; n && n !== home; n = n.parent as AstNode | null | undefined) {
    if (n.type === "ForStatement" && n.update?.type === "AssignmentExpression" && n.update.operator === "+=" && n.update.right?.value !== 1) return true;
  }
  return false;
};

/** Where a list that can be long gets its elements, or null when nothing says it can. */
export const sourceOfLongList = (raw: AstNode, module: ModuleFacts, graph: ProjectGraph): ListSource | null => traceList(raw, module, graph).source;

/** What a rule sees of one file while it runs, before the rest of the project is read. */
type OneFile = Pick<ModuleFacts, "filePath" | "program" | "scope" | "sourceText" | "taintedBindings">;

/** A project in which nothing can be looked up. */
const NO_PROJECT = { modules: new Map(), resolveCall: () => null, resolveCallee: () => null, resolveImport: () => null } as unknown as ProjectGraph;

/**
 * Does this file alone give a reason to believe the list is long? Nothing outside it is asked,
 * so the answer is the same in a scan of changed files. For how serious a finding is, not for
 * whether there is one: a list made in another file is long there, and nobody says so here.
 */
export const isLongByThisFile = (raw: AstNode, file: OneFile): boolean => traceList(raw, file as ModuleFacts, NO_PROJECT).source !== null;

/**
 * Did this list come with the request, as something one person puts together on one screen:
 * the cards of an ad? Not rows that were looked up with it.
 */
export const isComposedByHand = (raw: AstNode, module: ModuleFacts, graph: ProjectGraph): boolean => {
  const { source, isComposed } = traceList(raw, module, graph);
  return source === null && isComposed;
};

const traceList = (raw: AstNode, module: ModuleFacts, graph: ProjectGraph): { source: ListSource | null; isComposed: boolean } => {
  const open = new Set<unknown>();
  let isComposed = false;
  let isQueried = false;

  /** `const { MOST } = require("./sizes")`, where that file says `module.exports = { MOST: 5000 }`. */
  const requiredNumber = (load: AstNode, key: string, file: ModuleFacts): number | null => {
    const from = load.type === "CallExpression" && getCalleeName(load) === "require" ? load.arguments[0]?.value : null;
    const path = typeof from === "string" ? graph.resolveImport(from, file.filePath) : null;
    const module = path === null ? null : graph.modules.get(path);
    for (const s of (module?.program.body as AstNode[] | undefined) ?? []) {
      const set = s.type === "ExpressionStatement" ? unwrapChain(s.expression as AstNode) : null;
      if (set?.type !== "AssignmentExpression" || getMemberText(set.left as AstNode) !== "module.exports" || set.right?.type !== "ObjectExpression") continue;
      return fixedNumber(getObjectProperty(set.right as AstNode, key)?.value as AstNode | undefined, module!.scope);
    }
    return null;
  };
  /** A number written there, or held by a constant of this file or another. */
  const numberOf = (size: AstNode, file: ModuleFacts): number | null => {
    const here = fixedNumber(size, file.scope);
    if (here !== null || size.type !== "Identifier") return here;
    const taken = destructuredMember(file.scope.resolveIdentifier(size));
    if (taken) return requiredNumber(unwrapChain(taken.object)!, taken.key, file);
    const found = declarationOf(size.name, file, graph);
    const from = found && graph.modules.get(found.file.filePath);
    return from && found.node.init ? fixedNumber(found.node.init as AstNode, from.scope) : null;
  };
  /** `take: undefined` takes everything. */
  const isGiven = (size: AstNode | undefined, file: ModuleFacts): boolean =>
    size !== undefined && !(size.type === "Identifier" && size.name === "undefined") && (numberOf(size, file) ?? 0) <= MOST_IN_A_PAGE;

  /** `[{ $match }, { $limit: 20 }]`, also as the page of a `$facet` or pushed on later. The `$limit` of a `$lookup` is another list's. */
  const limitsPipeline = (pipeline: AstNode, file: ModuleFacts, added: AstNode[] = []): boolean =>
    [...(pipeline.elements as (AstNode | null)[]), ...added].some((raw) => {
      const stage = unwrapChain(raw);
      if (stage?.type !== "ObjectExpression") return false;
      if (isGiven(getObjectProperty(stage, "$limit")?.value as AstNode | undefined, file)) return true;
      const facet = getObjectProperty(stage, "$facet")?.value as AstNode | undefined;
      return facet?.type === "ObjectExpression" && (facet.properties as AstNode[]).some((p) => p.value?.type === "ArrayExpression" && limitsPipeline(p.value as AstNode, file));
    });
  const limited = (call: AstNode, file: ModuleFacts): boolean =>
    (LIMITS.has(getMethodName(call) ?? "") && isGiven(call.arguments[0] ?? call, file)) ||
    (call.arguments as AstNode[]).some((arg) => {
      const held = unwrapChain(arg)?.type === "Identifier" ? file.scope.resolveIdentifier(unwrapChain(arg)!) : null;
      const options = held ? unwrapChain(constInitializer(held)) : unwrapChain(arg);
      // `const page = db.selectFrom("t").limit(20).compile(); await db.executeQuery(page);`
      if (held && options?.type === "CallExpression") return stepsOf(options, file).some((n) => LIMITS.has(getMethodName(n) ?? "") && isGiven(n.arguments[0], file));
      if (options?.type === "ObjectExpression") return LIMIT_KEYS.some((k) => isGiven(getObjectProperty(options, k)?.value as AstNode | undefined, file));
      return options?.type === "ArrayExpression" && limitsPipeline(options, file, held ? additionsTo(held, file).map((a) => a.value) : []);
    });

  /** `LIMIT 20`, `LIMIT ?`, `LIMIT ${PAGE}`, unless the number is there to read and large. */
  const limitedText = (args: AstNode[], file: ModuleFacts): boolean => {
    // `const sql = "SELECT …"; query(sql + …)`, `sql += " LIMIT ?"`
    const parts = args.flatMap((a) => {
      const held = a.type === "Identifier" ? file.scope.resolveIdentifier(a) : null;
      return held?.declNode.parent?.type === "VariableDeclarator" && held.initNode ? [held.initNode, ...additionsTo(held, file).map((x) => x.value)] : [a];
    });
    const text = parts.map((a) => file.sourceText.slice(a.start, a.end)).join(" ");
    const size = /\blimit\s+(?:(\d+)|\$\{\s*(\w+)\s*\}|\$|\?|:)/i.exec(text);
    if (!size) return false;
    const name = size[2] ? parts.flatMap((a) => collectDescendants(a, (n) => n.type === "Identifier" && n.name === size[2], undefined, true))[0] : null;
    return Number(size[1] ?? (name && numberOf(name, file)) ?? 0) <= MOST_IN_A_PAGE;
  };

  /**
   * Every step of a query, the last first. One put together in statements counts as one:
   * `const q = Model.find(f); q.skip(n).limit(20); await q.exec();`
   */
  const stepsOf = (call: AstNode, file: ModuleFacts): AstNode[] => {
    const out: AstNode[] = [];
    for (let n: AstNode | null = call; n; ) {
      if (n.type === "CallExpression") {
        out.push(n);
        const callee = unwrapChain(n.callee as AstNode);
        n = callee?.type === "MemberExpression" ? unwrapChain(callee.object as AstNode) : null;
      } else if (n.type === "Identifier") {
        const held = file.scope.resolveIdentifier(n);
        const made: AstNode | null = held ? unwrapChain(constInitializer(held)) : null;
        if (made?.type !== "CallExpression" || out.includes(made)) break;
        for (const statement of collectDescendants(file.program, (s) => s.type === "ExpressionStatement")) {
          const added = unwrapChain(statement.expression as AstNode);
          let root = added;
          while (root?.type === "CallExpression") root = rootOf(root.callee as AstNode);
          if (root?.type === "Identifier" && root.name === n.name && file.scope.resolveIdentifier(root) === held) out.push(...collectDescendants(added!, (c) => c.type === "CallExpression", isFunctionLike, true));
        }
        n = made;
      } else break;
    }
    return out;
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
    isQueried = true;
    const args = call.arguments as AstNode[];
    // `.where("user_id", id)`, `.where("user_id", "=", id)`, `.whereIn("id", ids)`, `.where("id", "in", ids)`, `.where(eq(rows.userId, id))`
    if (/^(?:where|andWhere|whereIn|inArray)$/.test(getMethodName(call) ?? "") && args[0]) {
      const column = typeof args[0].value === "string" ? args[0].value : "";
      const among = getMethodName(call) === "whereIn" ? args[1] : /^in$/i.test(String(args[1]?.value)) ? args[2] : null;
      if (among) return isOwnerKey(column) ? { source: look(among, file, hops) } : null;
      if (isOwnerKey(column) && (args.length === 2 || args[1]?.value === "=")) return { source: null };
      const isOwned = (n: AstNode): boolean => n.type === "CallExpression" && getCalleeName(n) === "eq" && n.arguments[0]?.type === "MemberExpression" && isOwnerKey(String(n.arguments[0].property?.name));
      if (collectDescendants(args[0], isOwned, isFunctionLike, true).length > 0) return { source: null };
    }
    // `manager.find(ApiKey, { where: { userId } })` names the table first.
    const first = resolveFilter(args[0]?.type === "Identifier" && /^[A-Z]/.test(args[0].name) ? args[1] : args[0], file);
    if (first?.type !== "ObjectExpression") return null;
    const raw = (getObjectProperty(first, "where")?.value as AstNode | undefined) ?? first;
    const model = getReceiverName(call) ?? "";
    const filter = resolveFilter(raw, file);
    const isBounded = isBoundedWhere(raw, call, model, file);
    for (const p of filter?.type === "ObjectExpression" ? (filter.properties as AstNode[]) : []) {
      // `{ user_id: { $in: ids } }`: what these few have, when they are a few.
      if (!isBounded && !isOwnerKey(String(p.key?.name ?? p.key?.value ?? ""))) continue;
      const value = p.type === "Property" ? unwrapValue(p.value as AstNode) : null;
      const keys = value?.type === "ObjectExpression" ? ((getObjectProperty(value, "in") ?? getObjectProperty(value, "$in"))?.value as AstNode | undefined) : undefined;
      if (keys) return { source: look(keys, file, hops) };
    }
    return isBounded ? { source: null } : null;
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

  /**
   * The list at this place of a value: `leaders` in `{ kind: "ok", ctx: { leaders } }`, through
   * names and functions of the project. Null where the way is lost.
   */
  const lookInside = (raw: AstNode | null | undefined, path: (string | number)[], file: ModuleFacts, hops: number): ListSource | null => {
    let node = unwrapChain(raw);
    if (node?.type === "AwaitExpression") node = unwrapChain(node.argument as AstNode);
    if (!node || node.type === "SpreadElement" || hops < 0) return null;
    if (path.length === 0) return look(node, file, hops);
    const [first, ...rest] = path;
    switch (node.type) {
      case "ObjectExpression":
        return lookInside(getObjectProperty(node, String(first))?.value as AstNode | undefined, rest, file, hops);
      case "ArrayExpression":
        return typeof first === "number" ? lookInside((node.elements as (AstNode | null)[])[first], rest, file, hops) : null;
      case "MemberExpression":
        return node.computed ? null : lookInside(node.object as AstNode, [String(node.property?.name), ...path], file, hops);
      case "Identifier": {
        const held = constInitializer(file.scope.resolveIdentifier(node));
        return held ? lookInside(held, path, file, hops - 1) : null;
      }
      case "CallExpression": {
        // `findPage(filter, { page, limit })` gives back one page in whatever it is wrapped.
        const target = hops > 0 && !limited(node, file) ? graph.resolveCall(node, file.filePath) : null;
        if (!target || open.has(target.fn)) return null;
        open.add(target.fn);
        const body = target.fn.body as AstNode;
        const returned = body.type === "BlockStatement" ? collectDescendants(body, (n) => n.type === "ReturnStatement" && n.argument, isFunctionLike).map((n) => n.argument as AstNode) : [body];
        const source = returned.reduce<ListSource | null>((found, value) => found ?? lookInside(value, path, target.module, hops - 1), null);
        open.delete(target.fn);
        return source;
      }
      default:
        return null;
    }
  };

  /** `const { ctx: { leaders } } = await resolveScope()`, `const [rows] = …`: what this name was taken out of, and from where in it. */
  const takenFrom = (binding: Binding, file: ModuleFacts, hops: number): ListSource | null => {
    const path: (string | number)[] = [];
    for (let n = binding.declNode; n.parent; n = n.parent) {
      const up = n.parent;
      if (up.type === "VariableDeclarator") return path.length > 0 ? lookInside(up.init as AstNode | null, path, file, hops) : null;
      if (up.type === "Property") path.unshift(String(up.key?.name ?? up.key?.value));
      else if (up.type === "ArrayPattern") path.unshift((up.elements as (AstNode | null)[]).indexOf(n));
      else if (up.type !== "ObjectPattern" && up.type !== "AssignmentPattern") return null;
    }
    return null;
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
    if (plain.type === "ObjectPattern" && isTypedAsInput(plain, binding.name, file)) return { kind: "request" };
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
    return isManyName(binding.name) ? { kind: "name" } : null;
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
    if (!binding) return isManyName(id.name) ? { kind: "name" } : null;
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
      // `const countryIds = [...new Set(rows.map(countryOf))]`: as many as there are countries.
      if (made && CATEGORY_KEY_RE.test(binding.name.replace(/s$/, "")) && collectDescendants(made, (n) => n.type === "NewExpression" && getCalleeName(n) === "Set", isFunctionLike, true).length > 0) return null;
      const first = made && look(made, file, hops - 1);
      if (first) return first;
      if (binding.declNode.parent?.type !== "VariableDeclarator") {
        const taken = takenFrom(binding, file, hops);
        if (taken) return taken;
      }
      for (const { value, at, spread } of additionsTo(binding, file)) {
        if (spread) {
          const source = look(value, file, hops - 1);
          if (source) return source;
        }
        if (readsEveryPage(at, spread && at.type === "CallExpression", binding)) return { kind: "query" };
        const group = at.type === "CallExpression" ? groupKeyOf(at, binding, file) : null;
        if (group !== null && CATEGORY_KEY_RE.test(group)) continue;
        // Who owns the rows, asked by one of them, is one or a few; in a whole table it is everybody.
        const needsQuery = (group !== null && isOwnerKey(group)) || isCutIntoChunks(at, binding, file);
        for (const list of repeatedBy(at, binding)) {
          const source = look(list, file, hops - 1);
          if (source && (source.kind === "query" || (!needsQuery && (group === null || source.kind !== "name")))) return source;
        }
      }
      return null;
    } finally {
      open.delete(binding);
    }
  };

  /** `const query = buildQuery(userId, search); await fetchProjects(query);`, where `buildQuery` writes `{ user_id: userId, … }`. */
  const isFilterOfOneOwner = (raw: AstNode, file: ModuleFacts): boolean => {
    const arg = unwrapChain(raw);
    if (arg?.type !== "Identifier" || !/query|filter|where|match/i.test(arg.name)) return false;
    const made = unwrapChain(constInitializer(file.scope.resolveIdentifier(arg)));
    const target = made?.type === "CallExpression" ? graph.resolveCall(made, file.filePath) : null;
    return !!target?.fn.body && collectDescendants(target.fn.body as AstNode, (n) => n.type === "ObjectExpression", undefined, true).some((n) => isBoundedWhere(n, made!, "", target.module));
  };

  const fromCall = (call: AstNode, file: ModuleFacts, hops: number): ListSource | null => {
    const callee = unwrapChain(call.callee as AstNode);
    const method = getMethodName(call) ?? (callee?.type === "Identifier" ? callee.name : "");
    const full = getCalleeName(call) ?? "";
    const args = call.arguments as AstNode[];
    const on = callee?.type === "MemberExpression" ? (callee.object as AstNode) : null;
    if (/^(?:Array\.from|Object\.(?:keys|values|entries|fromEntries)|Promise\.(?:all|allSettled)|JSON\.parse|(?:_|lodash)\.\w+|get|String|Math\.\w+|\w*[uU]niq\w*)$/.test(full)) return args[0] ? look(args[0], file, hops) : null;
    // `chunk(ids, 1000)`, `this.chunkArray(ids, SIZE)`: one for each thousand, which only a whole table makes many.
    if (CUTS.test(method) && args.length === 2 && args[0]) {
      const source = look(args[0], file, hops);
      const size = fixedNumber(args[1], file.scope);
      return source?.kind === "query" || (size !== null && size < SMALL_CHUNK) ? source : null;
    }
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
    if (args.some((a) => isFilterOfOneOwner(a, file))) return null;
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
    // `request.files("images")`: what fits into one upload.
    if (on && isRequestRead(on, file)) return /^(?:files|allFiles)$/.test(method) ? null : { kind: "request" };
    if (READS_REQUEST.test(full)) {
      for (const a of args) {
        const source = look(a, file, hops);
        if (source) return source;
      }
    }
    const steps = READS_MANY.test(method) || REFINES_QUERY.test(method) ? stepsOf(call, file) : [];
    // `.select({ id: 1 })` names columns.
    if (READS_MANY.test(method) || steps.some((n) => READS_MANY.test(getMethodName(n) ?? ""))) {
      for (const n of steps) {
        const name = getMethodName(n) ?? "";
        if (limited(n, file) || READS_ONE.test(name)) return null;
        const filtered = name !== "select" && (READS_MANY.test(name) || /^(?:andW|w)here/.test(name)) ? byFilter(n, file, hops) : null;
        if (filtered) return filtered.source;
      }
      return limitedText(args, file) ? null : { kind: "query" };
    }
    if (BY_KEYS.test(method)) {
      for (const a of args) {
        const given = unwrapChain(a);
        for (const keys of given?.type === "ObjectExpression" ? (given.properties as AstNode[]).map((p) => p.value as AstNode | undefined) : [given]) {
          const source = keys && look(keys, file, hops);
          if (source) return source;
        }
      }
    }
    return SAYS_ALL.test(method) && !OF_ONE.test(method) ? { kind: "query" } : null;
  };

  const unlessComposed = (name: string, source: ListSource | null): ListSource | null => {
    if (source?.kind !== "request") return source;
    if (COMPOSED_BY_HAND.test(name)) isComposed = true;
    else if (!FEW_NAME.test(name)) return source;
    return null;
  };

  const fromMember = (node: AstNode, file: ModuleFacts, hops: number): ListSource | null => {
    const name = node.computed ? "" : String(node.property?.name);
    const on = unwrapChain(node.object as AstNode)!;
    const source = SERVER_PART.test(name) ? null : unlessComposed(name, look(on, file, hops) ?? (name ? lookInside(on, [name], file, hops) : null));
    if (source || !isManyName(name)) return source;
    // `(await db.query(sql)).rows`: every answer has `rows`, and the query was asked already.
    const held = on.type === "Identifier" ? unwrapChain(constInitializer(file.scope.resolveIdentifier(on))) : on;
    if (/^(?:rows|records)$/.test(name) && /^(?:Await|Call)Expression$/.test(held?.type ?? "")) return null;
    return SETTINGS.test(on.type === "Identifier" ? on.name : String(on.property?.name ?? "")) ? null : { kind: "name" };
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
        return unlessComposed(node.name, isRequest(node, file) ? { kind: "request" } : fromBinding(node, file, hops));
      case "MemberExpression":
        return fromMember(node, file, hops);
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

  const source = look(raw, module, MAX_HOPS);
  return { source, isComposed: isComposed && !isQueried };
};
