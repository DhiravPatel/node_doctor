import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { isClosedType, type TypeFile } from "../../core/closed-type.ts";
import type { ProjectGraph } from "../../core/graph.ts";
import { enclosingFunctionName, findEnclosingFunction, getCalleeName, getMethodName, isShortLivedAceCommand, REQUEST_ROOTS, unwrapChain } from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";
import type { ScopeResolver } from "../../core/scope.ts";
import { isModuleScopePosition } from "../../core/request-path.ts";
import { collectDescendants } from "../../core/walk.ts";

/**
 * A module-scope `Map`/`Set` that is written but never evicted. A cache that is
 * only ever written to is a memory leak with a friendly name: it survives every
 * request, grows forever, and the pod OOMs at 3am. A real cache has an eviction
 * story — a TTL sweep, a max size, or an explicit delete.
 *
 * ❌ const sessionCache = new Map(); function remember(t, u) { sessionCache.set(t, u); }
 * ✅ setInterval(() => sessionCache.clear(), 60_000);
 * ✅ const cache = new LRUCache({ max: 10_000 });   // bounded, not a bare Map
 * ✅ const cache = new WeakMap();                    // self-evicting
 * ✅ function group(items) { const m = new Map(); ...; return m; }  // function-scoped
 * ✅ for (const c of COUNTRIES) byCode.set(c.code, c);  // filled once, at load
 * ✅ export function registerHandler(k, h) { handlers.set(k, h); }  // a registry
 * ✅ const templates = new Map<TemplateName, string>();  // keyed by a closed set
 * ✅ cache.set("config", load());                       // only literal keys
 *
 * ✅ pruneCache(areaCache, MAX, now);                    // a helper that evicts
 * ✅ tokenCache = new Map();                              // started over
 *
 * A cache can only grow as far as its key space. When the key type is a union of
 * literals, an enum, or a class (a DI container keyed by constructor), or every
 * write uses a literal key, the number of entries is fixed by the code. A locale, a
 * currency or a table name is the same in practice: an app has a few dozen.
 *
 * ✅ const cached = (key, load) => { …; store.set(key, v); };  // only ever cached("plans", …)
 * ✅ formatters.set(`${locale}|${currency}`, new Intl.NumberFormat(locale));
 * ✅ columns.set(this.tableName, names);
 *
 * The key type is often declared elsewhere: `new Set<SystemKey>()` with
 * `type SystemKey = (typeof SYSTEM_KEYS)[number]` in a constants file, or a
 * `Map<string, …>` that is only written with a parameter of such a type. The second
 * look follows it there. A type that some file casts request input to is not trusted.
 *
 * It also asks what the key is. Measured: 7 of the 8 last findings on 73 projects were
 * keyed by something the business has a fixed number of (an outlet, a tenant, a server
 * in the settings, a rate-limit budget named in the routes). So a finding needs a key
 * that comes with use, such as a user, a token, a URL or anything off the request, or
 * a name like `key` or `id` that says nothing about its size.
 */

const WRITE_METHODS = new Set(["set", "add", "push"]);
const EVICT_METHODS = new Set(["delete", "clear", "evict", "prune", "expire", "reset", "pop", "shift", "splice"]);

/** `pruneCache(cache, MAX, now)`: the eviction lives in a helper that takes the cache. */
const EVICTING_HELPER_RE = /^(?:prune|evict|expire|sweep|trim|purge|clean|cap|bound)(?=[A-Z_]|$)/;

/** Registration runs once per handler at startup, not once per request. */
const REGISTRAR_RE = /^(?:register|define|declare)(?=[A-Z_]|$)/;

/** The key type of `new Map<K, V>()` or `const m: Map<K, V> = new Map()`. */
const keyTypeOf = (declarator: AstNode): AstNode | null => {
  const fromNew = (declarator.init?.typeArguments ?? declarator.init?.typeParameters) as AstNode | undefined;
  const annotation = declarator.id?.typeAnnotation?.typeAnnotation as AstNode | undefined;
  const fromAnnotation = (annotation?.typeArguments ?? annotation?.typeParameters) as AstNode | undefined;
  return ((fromNew ?? fromAnnotation)?.params as AstNode[] | undefined)?.[0] ?? null;
};

/** The type written on the variable a cache is keyed by: `load(kind: Kind) { cache.set(kind, …) }`. */
const declaredTypeOf = (key: AstNode | undefined, scope: ScopeResolver): AstNode | null => {
  const decl = key?.type === "Identifier" ? scope.resolveIdentifier(key)?.declNode : undefined;
  return (decl?.typeAnnotation?.typeAnnotation as AstNode | undefined) ?? null;
};

const isLiteralKey = (arg: AstNode | undefined): boolean =>
  arg?.type === "Literal" || (arg?.type === "TemplateLiteral" && (arg.expressions as AstNode[]).length === 0);

/**
 * `cached(key, load)`, private to this file, where every call names its key in the
 * code. An export, or a reference that is not a call, could pass any key.
 */
const isAlwaysLiteralParam = (key: AstNode | undefined, program: AstNode, scope: ScopeResolver): boolean => {
  const binding = key?.type === "Identifier" ? scope.resolveIdentifier(key) : null;
  if (binding?.kind !== "param") return false;
  const fn = findEnclosingFunction(binding.declNode);
  const index = ((fn?.params as AstNode[] | undefined) ?? []).indexOf(binding.declNode);
  const holder = fn?.type === "FunctionDeclaration" ? fn : (fn?.parent as AstNode | undefined);
  if (index < 0 || (holder?.type !== "FunctionDeclaration" && holder?.type !== "VariableDeclarator") || holder.id?.type !== "Identifier") return false;
  const statement = (holder.type === "FunctionDeclaration" ? holder : holder.parent) as AstNode;
  if (String(statement.parent?.type).startsWith("Export")) return false;
  // `key = other` inside would make the parameter hold something no caller wrote.
  if (collectDescendants(fn!, (n) => n.type === "AssignmentExpression" && n.left?.type === "Identifier" && n.left.name === key!.name).length > 0) return false;
  const uses = collectDescendants(program, (n) => n.type === "Identifier" && n.name === holder.id.name && n !== holder.id);
  return (
    uses.length > 0 &&
    uses.every((use) => use.parent?.type === "CallExpression" && use.parent.callee === use && isLiteralKey((use.parent.arguments as AstNode[])[index]))
  );
};

/** Names whose values an app has a few dozen of, however many requests it serves. */
const SMALL_KEY_RE = /^(?:_?(?:locale|lang|language|currency|ns|namespace)|(?:table|collection|model)(?:Name)?)$/;

/** Is the key one of those, or a template made only of them? */
const isSmallKey = (key: AstNode | null | undefined, scope: ScopeResolver, depth = 0): boolean => {
  if (!key || depth > 2) return false;
  if (key.type === "TemplateLiteral") {
    return (key.expressions as AstNode[]).every((part) => isSmallKey(part, scope, depth + 1));
  }
  if (key.type === "MemberExpression") {
    // `this.tableName`: a model describing itself. `req.query.table` is anyone's.
    return !key.computed && key.object?.type === "ThisExpression" && SMALL_KEY_RE.test(String(key.property?.name));
  }
  if (key.type !== "Identifier") return false;
  if (SMALL_KEY_RE.test(String(key.name))) return true;
  return isSmallKey(constInitializer(scope.getBinding(String(key.name), key)), scope, depth + 1);
};

/** Things there are more of the longer an app is used. */
const GROWS_WITH_USE_RE =
  /(?:^|_)(?:users?|uid|customers?|sessions?|tokens?(?!_id)|emails?|phone|mobile|ip|orders?|req|request|sockets?|conn|connection|messages?|jobs?|url|uri|query|search|visitor|guest|accounts?|members?|contacts?|leads?|uuid|nonce|devices?|clients?|invoice|payment|transaction|cart|chat|thread|products?|items?|posts?|articles?|sku|hash)(?=_|$)/;
/** Names that do not say what they hold. */
const SAYS_NOTHING_RE = /^(?:\w|_?(?:key|id|name|value|text|str|input|data|slug|path)|(?:cache|map|lookup|unique)_?key)$/i;

const isOpenName = (name: string): boolean =>
  SAYS_NOTHING_RE.test(name) || REQUEST_ROOTS.has(name) || GROWS_WITH_USE_RE.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase());

/** Calls that give back the text they were handed, or were called on. */
const KEEPS_TEXT = new Set(["toString", "toLowerCase", "toUpperCase", "trim"]);

/** Can this key take ever more values as the app is used? Yes, when nothing tells. */
const growsWithUse = (raw: AstNode | null | undefined, scope: ScopeResolver, hops = 6): boolean => {
  const n = unwrapChain(raw);
  if (!n || hops === 0) return true;
  const also = (part: AstNode): boolean => growsWithUse(part, scope, hops - 1);
  switch (n.type) {
    case "Literal":
      return false;
    case "TSAsExpression":
    case "TSNonNullExpression":
      return also(n.expression);
    case "TemplateLiteral":
      return (n.expressions as AstNode[]).some(also);
    case "BinaryExpression":
    case "LogicalExpression":
      return also(n.left) || also(n.right);
    case "ConditionalExpression":
      return also(n.consequent) || also(n.alternate);
    case "CallExpression": {
      if (getCalleeName(n) === "String" || getCalleeName(n) === "Number") return also((n.arguments as AstNode[])[0]!);
      return !KEEPS_TEXT.has(getMethodName(n) ?? "") || n.callee?.type !== "MemberExpression" || also(n.callee.object);
    }
    case "MemberExpression": {
      if (n.computed) return true;
      let root = n as AstNode | null;
      while (root?.type === "MemberExpression") root = unwrapChain(root.object as AstNode);
      return (root?.type === "Identifier" && REQUEST_ROOTS.has(root.name)) || isOpenName(String(n.property?.name));
    }
    case "Identifier": {
      const init = constInitializer(scope.resolveIdentifier(n));
      return init ? also(init) : isOpenName(String(n.name));
    }
    default:
      return true;
  }
};

/** Every write that can add an entry nobody foresaw, by the name of the cache it writes to. */
const openWrites = (file: { program: AstNode; scope: ScopeResolver }): Map<string, AstNode[]> => {
  const writes = new Map<string, AstNode[]>();
  for (const call of memberCalls(file.program)) {
    const method = call.callee.property.name as string;
    if (!WRITE_METHODS.has(method)) continue;
    // A write that runs while the module loads happens a fixed number of times.
    const fn = findEnclosingFunction(call);
    const key = (call.arguments as AstNode[])[0];
    const literalKey = method !== "push" && (isLiteralKey(key) || isSmallKey(key, file.scope) || isAlwaysLiteralParam(key, file.program, file.scope));
    if (!fn || literalKey || REGISTRAR_RE.test(enclosingFunctionName(fn) ?? "")) continue;
    const name = call.callee.object.name as string;
    writes.set(name, [...(writes.get(name) ?? []), call]);
  }
  return writes;
};

/** `cache.set(…)` and the like: a method called on a plain name. */
const memberCalls = (program: AstNode): AstNode[] =>
  collectDescendants(
    program,
    (n) =>
      n.type === "CallExpression" &&
      n.callee?.type === "MemberExpression" &&
      n.callee.object?.type === "Identifier" &&
      n.callee.property?.type === "Identifier",
  );

/** Is every key this cache is written with one of a fixed set, going by the types? */
const hasClosedKeys = (declarator: AstNode, writes: readonly AstNode[], file: TypeFile & { scope: ScopeResolver }, graph: ProjectGraph | null): boolean => {
  if (isClosedType(keyTypeOf(declarator), file, graph)) return true;
  return writes.length > 0 && writes.every((call) => call.callee.property.name !== "push" && isClosedType(declaredTypeOf(call.arguments[0], file.scope), file, graph));
};

export const noUnboundedModuleCache = defineDiagnostic({
  id: "no-unbounded-module-cache",
  title: "Module-scope cache with no eviction",
  severity: "warn",
  category: "Reliability",
  tags: ["memory", "lifecycle"],
  recommendation:
    "Give the cache an eviction story: a TTL sweep (`setInterval(() => cache.clear(), ...)`), a bounded `LRUCache({ max })`, or a `WeakMap` that self-evicts. A write-only module-scope Map/Set grows without bound.",
  // The key's type may be declared in another file.
  refute: (id, { module, graph }) => {
    const writes = openWrites(module).get(String(id.name)) ?? [];
    if (writes.length > 0 && !writes.some((call) => call.callee.property.name === "push" || growsWithUse(call.arguments[0], module.scope))) return true;
    return !!id.parent && hasClosedKeys(id.parent, writes, module, graph);
  },
  create: (ctx) => {
    const caches = new Map<string, AstNode>(); // name → id node of the declaration

    return {
      VariableDeclarator: (node) => {
        if (node.id?.type !== "Identifier") return;
        if (!isModuleScopePosition(node)) return;
        const init = node.init as AstNode | null;
        if (!init || init.type !== "NewExpression") return;
        const ctor = getCalleeName(init);
        if (ctor !== "Map" && ctor !== "Set") return; // WeakMap/WeakSet/LRUCache excluded
        if (isClosedType(keyTypeOf(node), ctx, null)) return;
        caches.set(node.id.name, node.id);
      },

      "Program:exit": () => {
        if (caches.size === 0) return;
        if (isShortLivedAceCommand(ctx.program, ctx.sourceText)) return;

        const writes = openWrites(ctx);
        const evicts = new Set<string>();
        for (const call of memberCalls(ctx.program)) if (EVICT_METHODS.has(call.callee.property.name)) evicts.add(call.callee.object.name);

        const others = collectDescendants(ctx.program, (n) => n.type === "CallExpression" || n.type === "AssignmentExpression");
        for (const n of others) {
          if (n.type === "AssignmentExpression") {
            // Replacing the whole Map drops every entry the old one held.
            if (n.operator === "=" && n.left?.type === "Identifier" && n.right?.type === "NewExpression" && findEnclosingFunction(n)) evicts.add(n.left.name);
          } else if (EVICTING_HELPER_RE.test((getCalleeName(n) ?? "").split(".").pop()!)) {
            for (const arg of n.arguments as AstNode[]) if (arg.type === "Identifier") evicts.add(arg.name);
          }
        }

        for (const [name, idNode] of caches) {
          if (writes.has(name) && !evicts.has(name)) {
            ctx.report(
              idNode,
              `Module-scope \`${name}\` is written but never evicted — it grows without bound and eventually OOMs the process.`,
            );
          }
        }
      },
    };
  },
});
