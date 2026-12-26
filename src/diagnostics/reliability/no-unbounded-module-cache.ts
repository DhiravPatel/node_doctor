import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { enclosingFunctionName, findEnclosingFunction, getCalleeName, isShortLivedAceCommand } from "../../core/ast.ts";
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
 */

const WRITE_METHODS = new Set(["set", "add", "push"]);
const EVICT_METHODS = new Set(["delete", "clear", "evict", "prune", "expire", "reset", "pop", "shift", "splice"]);

/** `pruneCache(cache, MAX, now)`: the eviction lives in a helper that takes the cache. */
const EVICTING_HELPER_RE = /^(?:prune|evict|expire|sweep|trim|purge|clean|cap|bound)(?=[A-Z_]|$)/;

/** Registration runs once per handler at startup, not once per request. */
const REGISTRAR_RE = /^(?:register|define|declare)(?=[A-Z_]|$)/;

/** Key types whose values are fixed by the code: constructors and DI tokens. */
const CODE_DEFINED_KEY = /^(?:Class|Constructor|Newable|Function|ServiceIdentifier|InjectionToken)$|Ctor$/;

/** Is this key type a closed set — literals, an enum, or a type the code itself defines? */
const isClosedKeyType = (type: AstNode | null | undefined, program: AstNode, depth = 0): boolean => {
  if (!type || depth > 3) return false;
  switch (type.type) {
    case "TSLiteralType":
    case "TSBooleanKeyword":
    case "TSTypeOperator": // `keyof typeof CONFIG`
      return true;
    case "TSUnionType":
      return (type.types as AstNode[]).every((t) => isClosedKeyType(t, program, depth + 1));
    case "TSTypeReference": {
      const name = type.typeName?.type === "Identifier" ? String(type.typeName.name) : null;
      if (name === null) return false;
      if (CODE_DEFINED_KEY.test(name)) return true;
      // Resolve an alias or enum declared in this file; an imported name stays open.
      for (const stmt of (program.body as AstNode[]) ?? []) {
        const decl = stmt.type === "ExportNamedDeclaration" ? (stmt.declaration as AstNode | null) : stmt;
        if (decl?.id?.name !== name) continue;
        if (decl.type === "TSEnumDeclaration") return true;
        if (decl.type === "TSTypeAliasDeclaration") return isClosedKeyType(decl.typeAnnotation, program, depth + 1);
      }
      return false;
    }
    default:
      return false;
  }
};

/** The key type of `new Map<K, V>()` or `const m: Map<K, V> = new Map()`. */
const keyTypeOf = (declarator: AstNode): AstNode | null => {
  const fromNew = (declarator.init?.typeArguments ?? declarator.init?.typeParameters) as AstNode | undefined;
  const annotation = declarator.id?.typeAnnotation?.typeAnnotation as AstNode | undefined;
  const fromAnnotation = (annotation?.typeArguments ?? annotation?.typeParameters) as AstNode | undefined;
  return ((fromNew ?? fromAnnotation)?.params as AstNode[] | undefined)?.[0] ?? null;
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

export const noUnboundedModuleCache = defineDiagnostic({
  id: "no-unbounded-module-cache",
  title: "Module-scope cache with no eviction",
  severity: "warn",
  category: "Reliability",
  tags: ["memory", "lifecycle"],
  recommendation:
    "Give the cache an eviction story: a TTL sweep (`setInterval(() => cache.clear(), ...)`), a bounded `LRUCache({ max })`, or a `WeakMap` that self-evicts. A write-only module-scope Map/Set grows without bound.",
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
        if (isClosedKeyType(keyTypeOf(node), ctx.program)) return;
        caches.set(node.id.name, node.id);
      },

      "Program:exit": () => {
        if (caches.size === 0) return;
        if (isShortLivedAceCommand(ctx.program, ctx.sourceText)) return;

        const writes = new Set<string>();
        const evicts = new Set<string>();
        const calls = collectDescendants(
          ctx.program,
          (n) =>
            n.type === "CallExpression" &&
            n.callee?.type === "MemberExpression" &&
            n.callee.object?.type === "Identifier" &&
            n.callee.property?.type === "Identifier",
        );
        for (const call of calls) {
          const obj = call.callee.object.name as string;
          const method = call.callee.property.name as string;
          if (WRITE_METHODS.has(method)) {
            // A write that runs while the module loads happens a fixed number of times.
            const fn = findEnclosingFunction(call);
            const key = (call.arguments as AstNode[])[0];
            const literalKey = method !== "push" && (isLiteralKey(key) || isSmallKey(key, ctx.scope) || isAlwaysLiteralParam(key, ctx.program, ctx.scope));
            if (fn && !literalKey && !REGISTRAR_RE.test(enclosingFunctionName(fn) ?? "")) writes.add(obj);
          }
          if (EVICT_METHODS.has(method)) evicts.add(obj);
        }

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
