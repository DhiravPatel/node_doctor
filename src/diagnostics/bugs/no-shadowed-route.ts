import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getMethodName, getStaticStringValue, isFunctionLike, unwrapChain } from "../../core/ast.ts";
import type { ProjectGraph } from "../../core/graph.ts";
import { calleeSource } from "../../core/import-source.ts";
import { constInitializer } from "../../core/scope.ts";
import type { ScopeResolver } from "../../core/scope.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * A route made unreachable by an earlier, more general route on the same router
 * (§4). Express, Fastify, Koa-router and friends match registrations top-to-bottom
 * and stop at the first hit, so a parameter route registered *before* a static one
 * it covers turns that static route into dead code:
 *
 *   router.get("/users/:id", show);   // matches "me" too
 *   router.get("/users/me",  me);     // never runs — ":id" already caught it
 *
 * The handler you wrote is never called; the request quietly hits the wrong one.
 * It is the routing bug that survives review because both lines look correct in
 * isolation — only their *order* is wrong.
 *
 * Gated to **Express or Hono**, and off when **Fastify** is present, because the
 * whole claim rests on *order-based* matching. Fastify and hapi resolve routes by
 * a radix tree where a static route wins over a parameter route regardless of
 * registration order — so `fastify.get("/users/:id")` before `/users/me` is NOT a
 * bug there, and firing on it would be a false positive. Express, Koa-router and
 * restify match top-to-bottom.
 *
 * HONO IS ORDER-BASED TOO, measured on 4.13.5 by serving each pair:
 *
 *   get("*")        then get("/health")  → GET /health  serves "wild"  (dead route)
 *   get("/health")  then get("*")        → GET /health  serves "health"
 *   get("/u/:id")   then get("/u/me")    → GET /u/me    serves the param handler
 *   get("/u/me")    then get("/u/:id")   → GET /u/me    serves "me"
 *   get("/a")       then get("/a")       → the FIRST registration wins
 *
 * Hono has no specificity preference at all: the first matching registration
 * wins, so an earlier wildcard or parameter route makes every later route it
 * covers unreachable.
 *
 * Hono spells a constrained parameter `:id{\d+}` where Express spells it
 * `:id(\d+)`, and `classifySegment` treats BOTH as constrained. That is not
 * cosmetic: measured, `get("/u/:id{\d+}")` before `get("/u/me")` serves "me"
 * correctly — the constraint cannot match — so reading the brace form as an
 * ordinary parameter would have reported working code.
 *
 * ADONISJS IS ORDER-BASED as well. Its matcher (`@poppinss/matchit`) walks the routes in
 * the order they were registered and returns the first that fits; a static path gets no
 * preference. Its routes sit in `router.group(() => { … }).prefix("/users")`, so a path is
 * read with the prefixes around it. A prefix that is not a literal, a `.domain()` and a
 * `.where()` constraint are things we cannot weigh, and the route is left out. So are two
 * routes registered by two different functions, which may run in either order.
 *
 * Precision, sound toward silence:
 *  - Only routes on the **same router instance** — resolved through `ctx.scope` to
 *    the same binding, not just the same variable *name*. Two `express.Router()`
 *    built in two factory functions are both called `router` but are different
 *    routers, so they are never compared; a receiver we cannot resolve to a
 *    binding is left alone entirely. Reassigning the receiver to a fresh router
 *    resets its collected routes.
 *  - Same **file**, in source order, with the **same method** (or an earlier
 *    `.all`), and **literal** paths.
 *  - The shadowed route must be fully static — reasoning about one parameter route
 *    shadowing another is subtler and left alone.
 *  - A **constrained** parameter (`:id(\\d+)`) is NOT assumed to match anything: we
 *    cannot evaluate the constraint, so `:id(\\d+)` does not shadow `/me`. This is
 *    what keeps the rule from a false positive on the common numeric-id pattern.
 *    `/:from-:to` and `/:id.json` want their separator and cover nothing else either.
 *  - An earlier handler that calls `next()` with nothing in it passes the request on. A
 *    wildcard whose handler is not in this file probably is such a middleware.
 *  - An exact duplicate is `no-duplicate-route-definition`'s job, not this one.
 *
 * ❌ r.get("/u/:id", show); r.get("/u/me", me);        // "/u/me" is dead
 * ✅ r.get("/u/me", me);  r.get("/u/:id", show);        // specific first — correct
 * ✅ r.get("/u/:id(\\d+)", show); r.get("/u/me", me);   // constraint can't match "me"
 * ✅ r.get("/u/:id", show); adminR.get("/u/me", me);    // different routers
 */

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "options", "head", "all"]);

interface Route {
  receiver: string;
  /** The resolved binding of the receiver — its identity, not its name. */
  binding: unknown;
  method: string;
  /** Path segments, no leading empty. */
  segments: string[];
  /** The function that registers it, groups aside. Null for the top of the file. */
  registeredIn: AstNode | null;
  /** May its handler let a later route answer? Asked only once something would be reported. */
  passesOn: () => boolean;
}

/** A segment shape: a literal, an unconstrained param, a constrained param, or a wildcard. */
type SegKind = { kind: "literal"; value: string } | { kind: "param" } | { kind: "constrained" } | { kind: "wildcard" };

const classifySegment = (seg: string): SegKind => {
  if (seg === "*" || seg === "(.*)" || seg === "(.*)?") return { kind: "wildcard" };
  if (seg.startsWith(":")) {
    // `:id` matches any single segment; a CONSTRAINED param only matches its
    // regex, which we cannot evaluate — treat as "might not match" so it never
    // shadows. Express spells the constraint `:id(\\d+)` and Hono spells it
    // `:id{\\d+}`, so both brackets count. Measured on Hono 4.13.5:
    // `get("/u/:id{\\d+}")` before `get("/u/me")` serves "me" correctly, while the
    // unconstrained `get("/u/:id")` swallows it — so reading the brace form as an
    // ordinary param would report working code.
    return /^:\w+\??$/.test(seg) ? { kind: "param" } : { kind: "constrained" };
  }
  return { kind: "literal", value: seg };
};

const splitSegments = (path: string): string[] => path.split("/").filter((s) => s.length > 0);

/**
 * Does the earlier route `a` provably match every request the fully-static route
 * `b` matches (making `b` dead), while being strictly more general than `b`?
 */
const shadows = (a: Route, b: Route): boolean => {
  // Method: same, or an earlier catch-all `.all`.
  if (a.method !== b.method && a.method !== "all") return false;

  const as = a.segments.map(classifySegment);
  const bs = b.segments;

  // `b` must be fully static for a sound "this route is dead" claim.
  if (bs.some((s) => classifySegment(s).kind !== "literal")) return false;

  // A trailing wildcard on `a` matches any deeper path sharing the static prefix.
  const aHasTrailingWildcard = as.length > 0 && as[as.length - 1]!.kind === "wildcard";
  if (!aHasTrailingWildcard && as.length !== bs.length) return false;
  if (aHasTrailingWildcard && bs.length < as.length - 1) return false;

  let strictlyMoreGeneral = false;
  const compareLen = aHasTrailingWildcard ? as.length - 1 : as.length;
  for (let i = 0; i < compareLen; i++) {
    const seg = as[i]!;
    if (seg.kind === "literal") {
      if (seg.value !== bs[i]) return false; // a static segment that differs → no match
    } else if (seg.kind === "param" || seg.kind === "wildcard") {
      strictlyMoreGeneral = true; // a covers a static segment of b
    } else {
      // constrained param — cannot prove it matches b's literal → no shadow
      return false;
    }
  }
  if (aHasTrailingWildcard) strictlyMoreGeneral = true;

  return strictlyMoreGeneral;
};

const ADONIS_ROUTERS = new Set(["@adonisjs/core/services/router", "@ioc:Adonis/Core/Route"]);

/** The calls chained onto this one: `.prefix("/a")`, then `.use(auth)`. */
const chainedCalls = (call: AstNode): AstNode[] => {
  const out: AstNode[] = [];
  for (let at = call; at.parent?.type === "MemberExpression" && at.parent.object === at; ) {
    const outer = at.parent.parent;
    if (outer?.type !== "CallExpression" || outer.callee !== at.parent) break;
    out.push((at = outer));
  }
  return out;
};

/** The prefix a chain adds, or null when the chain says something we cannot weigh. */
const prefixOf = (call: AstNode): string | null => {
  let prefix = "";
  for (const link of chainedCalls(call)) {
    const name = getMethodName(link);
    if (name === "domain" || name === "where") return null;
    if (name !== "prefix") continue;
    const text = getStaticStringValue((link.arguments as AstNode[])[0]);
    if (text === null) return null;
    prefix = `${text}/${prefix}`;
  }
  return prefix;
};

/**
 * Where an AdonisJS route really lives: the prefixes around it, and the function that
 * registers it once the group callbacks are looked through.
 */
const placeInGroups = (call: AstNode, router: unknown, scope: ScopeResolver): { prefix: string; registeredIn: AstNode | null } | null => {
  let prefix = prefixOf(call);
  if (prefix === null) return null;
  for (let at = call.parent; at; at = at.parent) {
    if (!isFunctionLike(at)) continue;
    const group = at.parent;
    const receiver = group?.type === "CallExpression" && getMethodName(group) === "group" && (group.arguments as AstNode[])[0] === at ? group.callee.object : null;
    if (receiver?.type !== "Identifier" || scope.resolveIdentifier(receiver) !== router) return { prefix, registeredIn: at };
    const outer = prefixOf(group!);
    if (outer === null) return null;
    prefix = `${outer}/${prefix}`;
  }
  return { prefix, registeredIn: null };
};

/** Does this handler call `next()` with no error in it, or can we not see it at a wildcard? */
const mayPassOn = (raw: AstNode | undefined, isWildcard: boolean, scope: ScopeResolver): boolean => {
  const handler = unwrapChain(raw);
  const fn = handler?.type === "Identifier" ? functionBehind(handler, scope) : handler;
  // Brought in from another file, or made by a call: `app.get("*", checkUser)`.
  if (!isFunctionLike(fn)) return isWildcard && (handler?.type !== "Identifier" || scope.resolveIdentifier(handler) !== null);
  // Express hands over `next` third, Hono second.
  const names = (fn!.params as AstNode[]).slice(1).flatMap((p) => (p.type === "Identifier" ? [p.name as string] : []));
  return !!fn!.body && findDescendant(fn!.body, (n) => {
    if (n.type !== "CallExpression" || n.callee?.type !== "Identifier" || !names.includes(n.callee.name)) return false;
    const [first] = n.arguments as AstNode[];
    return !first || getStaticStringValue(first) === "route";
  }) !== null;
};

const functionBehind = (name: AstNode, scope: ScopeResolver): AstNode | null => {
  const binding = scope.resolveIdentifier(name);
  return isFunctionLike(binding?.declNode) ? binding!.declNode : constInitializer(binding);
};

const isAdonisRouter = (call: AstNode, scope: ScopeResolver): boolean => ADONIS_ROUTERS.has(calleeSource(call, { scope }) ?? "");

const constrained = new WeakMap<ProjectGraph, boolean>();

/** `router.where("id", …)` in any file constrains `:id` in every route of an AdonisJS app. */
const hasGlobalMatchers = (graph: ProjectGraph): boolean => {
  let found = constrained.get(graph);
  if (found === undefined) {
    found = [...graph.modules.values()].some(
      (m) => findDescendant(m.program, (n) => n.type === "CallExpression" && getMethodName(n) === "where" && n.callee.object?.type === "Identifier" && isAdonisRouter(n, m.scope)) !== null,
    );
    constrained.set(graph, found);
  }
  return found;
};

/** `router.route("/a").get(show).post(save)`: the `route("/a")` call a method hangs on. */
const routeCallUnder = (call: AstNode): AstNode | null => {
  let at = unwrapChain(call.callee?.object);
  while (at?.type === "CallExpression" && HTTP_VERBS.has(getMethodName(at) ?? "")) at = unwrapChain(at.callee?.object);
  return at?.type === "CallExpression" && getMethodName(at) === "route" && (at.arguments as AstNode[]).length === 1 ? at : null;
};

export const noShadowedRoute = defineDiagnostic({
  id: "no-shadowed-route",
  title: "Route made unreachable by an earlier, more general route",
  severity: "warn",
  category: "Bugs",
  confidence: "high",
  // Order-based matching only — see the doc comment. One such router guaranteed present;
  // Fastify's tree-router guaranteed absent.
  requiresAny: ["express", "hono", "adonis"],
  disabledWhen: ["fastify"],
  tags: ["express", "routing"],
  recommendation:
    "Register the specific route BEFORE the parameter route on the same router — matching is top-to-bottom and stops at the first hit, so `/users/:id` before `/users/me` swallows `/users/me`. Move the static route up, or add a constraint (`:id(\\d+)`) so the param cannot match it.",
  refute: (node, { module, graph }) => isAdonisRouter(node, module.scope) && hasGlobalMatchers(graph),
  create: (ctx) => {
    let routes: Route[] = [];
    return {
      // Reassigning the receiver to a new router instance (`router = Router()`)
      // invalidates everything registered on the old one — a fresh instance
      // starts with an empty match table, so earlier routes cannot shadow.
      AssignmentExpression: (node) => {
        const left = node.left as AstNode;
        if (left?.type !== "Identifier") return;
        const binding = ctx.scope.getBinding(left.name as string, left);
        if (binding) routes = routes.filter((r) => r.binding !== binding);
      },
      CallExpression: (node) => {
        let method = getMethodName(node);
        // Resolve the receiver to its binding — `router` in two factory functions
        // is two different routers. A receiver we cannot resolve (a bare global, a
        // `this.x` member) is not compared: we cannot prove it is the same instance.
        const routeCall = method && HTTP_VERBS.has(method) ? routeCallUnder(node) : null;
        const callee = (routeCall ?? node).callee as AstNode | undefined;
        const receiverNode = callee?.type === "MemberExpression" ? (callee.object as AstNode) : undefined;
        if (!method || receiverNode?.type !== "Identifier") return;
        const receiver = receiverNode.name as string;
        const binding = ctx.scope.getBinding(receiver, receiverNode);
        if (!binding) return;

        const args = node.arguments as AstNode[];
        const isAdonis = isAdonisRouter(routeCall ?? node, ctx.scope);
        if (isAdonis && method === "any") method = "all";
        if (!HTTP_VERBS.has(method)) return;
        const written = getStaticStringValue(routeCall ? (routeCall.arguments as AstNode[])[0] : args[0]);
        if (written === null || args.length < (routeCall ? 1 : 2)) return;
        const place = isAdonis ? placeInGroups(node, binding, ctx.scope) : { prefix: "", registeredIn: null };
        if (!place) return;

        const segments = splitSegments(`${place.prefix}/${written}`);
        const isWildcard = segments.some((s) => classifySegment(s).kind === "wildcard");
        const route: Route = {
          receiver, binding, method, segments,
          registeredIn: place.registeredIn,
          passesOn: () => !isAdonis && mayPassOn(args.at(-1), isWildcard, ctx.scope),
        };
        // Registration order is walk order (pre-order over the program), so any
        // route already collected was registered earlier.
        for (const earlier of routes) {
          if (earlier.binding !== route.binding || earlier.registeredIn !== route.registeredIn) continue;
          if (shadows(earlier, route) && !earlier.passesOn()) {
            // `any` is how AdonisJS spells `all`.
            const as = isAdonis && earlier.method === "all" ? "any" : earlier.method;
            const earlierPath = "/" + earlier.segments.join("/");
            ctx.report(
              node,
              `This route is unreachable — \`${earlier.receiver}.${as}("${earlierPath}")\` is registered earlier and already matches it, so this handler never runs. Register the specific route before the parameter route.`,
            );
            return; // one shadower is enough
          }
        }
        routes.push(route);
      },
    };
  },
});
