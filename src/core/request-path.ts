/**
 * Request-handler detection — the load-bearing primitive.
 *
 * We identify the functions that run in request context by recognizing:
 *   - method-call registrations: `app.get("/x", handler)`, `router.use(mw)`;
 *   - object-route form: `fastify.route({ handler, preHandler })`;
 *   - decorator handlers: a class method carrying `@Get()`, `@Post()`, …;
 *   - **exported** handlers, which register by file convention rather than by a
 *     call: Next.js App Router / SvelteKit `export async function GET(request)`,
 *     and Remix `export async function loader({ request })`;
 *   - a `(req, res)` / `(request, reply)` signature fallback for split-file
 *     controllers whose registration lives in another module.
 *
 * Wrapper calls (`asyncHandler(fn)`) and same-file named references are followed
 * one level so the *inner* function is still marked as a handler.
 *
 * Detection is direct-lexical and sound in that direction: everything it marks
 * really is written inside a request path. It does not yet follow a call from a
 * handler into a helper in another file — that is the Phase B call graph.
 */

import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { AstNode } from "./types.ts";
import type { ScopeResolver } from "./scope.ts";
import { walk, findDescendant } from "./walk.ts";
import { getMethodName, getReceiverName, getStaticStringValue, isFunctionLike, findAncestor, unwrapChain } from "./ast.ts";
import { importedName } from "./import-source.ts";
import { readSettingsFile } from "./safe-fs.ts";

/** Router/app method names that register a request handler. */
const HTTP_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "del",
  "options",
  "head",
  "all",
  "use",
]);

/** Decorator names (Nest/Adonis) that mark a class method as a handler. */
const HTTP_DECORATORS = new Set([
  "Get",
  "Post",
  "Put",
  "Patch",
  "Delete",
  "Options",
  "Head",
  "All",
  // GraphQL, decorator form (Nest, TypeGraphQL). A resolver runs per request
  // exactly as an HTTP handler does, and `@ResolveField` runs per PARENT ROW —
  // which is what makes an N+1 there worse than in a REST handler, not better.
  "Query",
  "Mutation",
  "Subscription",
  "ResolveField",
  "ResolveProperty",
  "FieldResolver",
]);

/**
 * The root keys of a GraphQL resolver map — `{ Query: { user() {} } }`.
 *
 * Without this the engine is close to SILENT on a GraphQL backend: there is no
 * registration call to find, so `no-query-in-loop`, `no-sync-io-in-request-path`
 * and every other request-path rule never sees a resolver at all. Recognizing
 * the map costs one extension point and covers all of them at once.
 *
 * Only the three root operation types are matched, and only when the value is an
 * object of functions. A type-level resolver map (`{ User: { posts() {} } }`)
 * needs the schema to identify, and guessing that any capitalized key is a
 * GraphQL type would sweep in every ordinary namespace object in the file.
 */
const GRAPHQL_ROOT_TYPES = new Set(["Query", "Mutation", "Subscription"]);

/** Object-route properties whose function values are handlers. */
const ROUTE_HANDLER_KEYS = new Set(["handler", "preHandler", "onRequest", "preValidation"]);

/**
 * Frameworks that register by *convention* export a function whose name is the
 * HTTP method — Next.js App Router (an `app/` route.ts) and SvelteKit
 * (`+server.ts`) both do this. There is no registration call to find, so without
 * this the whole request-path analysis silently does nothing on those stacks:
 * we would detect Next.js and then miss the `readFileSync` in every route.
 *
 * Matching on an exported uppercase HTTP-method name is deliberately narrow —
 * JavaScript reserves that casing for constructors and components, so a function
 * actually named `GET` is a route handler essentially every time.
 */
const EXPORTED_METHOD_HANDLERS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

/**
 * Remix / React Router data functions. `loader` and `action` are ordinary words
 * — a Redux action creator is also called `action` — so the name alone is not
 * enough. The signature is: Remix passes a single `DataFunctionArgs` object, so
 * we additionally require the first parameter to destructure `request`,
 * `params` or `context`. That shape is specific to the convention.
 */
const DATA_FUNCTION_NAMES = new Set(["loader", "action", "clientLoader", "clientAction"]);
const DATA_FUNCTION_ARG_KEYS = new Set(["request", "params", "context"]);

const FIRST_PARAM_NAMES = new Set(["req", "request"]);
const SECOND_PARAM_NAMES = new Set(["res", "response", "reply"]);

/** `_req` is how code says it does not read `req`: the parameter is still the request. */
const paramName = (param: AstNode | null | undefined): string | null => {
  const id = param?.type === "AssignmentPattern" ? param.left : param;
  return id?.type === "Identifier" ? id.name.replace(/^_(?=[a-z])/, "") : null;
};

/** Does a function's parameter list look like an Express/Fastify handler? */
export const looksLikeExpressHandler = (fn: AstNode | null | undefined): boolean => {
  if (!isFunctionLike(fn)) return false;
  const params = (fn!.params as AstNode[]) ?? [];
  if (params.length < 2) return false;
  const first = paramName(params[0]);
  const second = paramName(params[1]);
  return !!first && FIRST_PARAM_NAMES.has(first) && !!second && SECOND_PARAM_NAMES.has(second);
};

/** Receivers whose `get`/`all`/`post` is not route registration, by last path segment. */
const NON_ROUTER_RECEIVER = /^(?:promise|bluebird|https?|axios|got|superagent|request|_|lodash|reflect)$|cache|redis|memo|client$/i;

/** Array callbacks run in place; `xs.map(fn)` is not a middleware wrapper around `fn`. */
const ITERATION_METHODS = new Set(["map", "filter", "forEach", "reduce", "flatMap", "some", "every", "find", "sort"]);

/**
 * Is this `x.get(…)` / `x.all(…)` / `x.use(…)` really a route registration?
 *
 * The method names are ordinary words. `Promise.all(xs.map(async (x) => …))`
 * used to make every such callback a "request handler", and with it every CLI
 * and build script that fans out; so did `http.get(url, cb)`,
 * `cache.get(key, loader)` and sqlite's `db.all("SELECT …", cb)`. A callback
 * genuinely inside a handler is still found, through its enclosing function.
 */
const isRouteRegistration = (call: AstNode, scope: ScopeResolver): boolean => {
  const receiver = getReceiverName(call);
  if (receiver !== null && NON_ROUTER_RECEIVER.test(receiver.split(".").pop() ?? "")) return false;
  // `const fetcher = require("request")`: a client by another name.
  const module = importedName(unwrapChain(call.callee as AstNode)?.object as AstNode | undefined, scope)?.module;
  if (module && NON_ROUTER_RECEIVER.test(module)) return false;
  // A route path never contains whitespace or a scheme; SQL and URLs do.
  const first = getStaticStringValue(((call.arguments as AstNode[]) ?? [])[0]);
  return first === null || !/\s|:\/\//.test(first);
};

/** Pull function-like handler nodes out of a registration argument. */
const handlersFromArg = (arg: AstNode | null | undefined, scope: ScopeResolver, out: Set<AstNode>): void => {
  if (!arg) return;
  if (isFunctionLike(arg)) {
    out.add(arg);
    return;
  }
  // Wrapper call: asyncHandler(fn) / catchAsync(fn) — descend into its args.
  if (arg.type === "CallExpression") {
    if (arg.callee?.type === "MemberExpression" && ITERATION_METHODS.has(getMethodName(arg) ?? "")) return;
    for (const inner of (arg.arguments as AstNode[]) ?? []) handlersFromArg(inner, scope, out);
    return;
  }
  // Array of middleware: [a, b, handler]
  if (arg.type === "ArrayExpression") {
    for (const el of (arg.elements as (AstNode | null)[]) ?? []) handlersFromArg(el ?? undefined, scope, out);
    return;
  }
  // Same-file named reference: resolve to a function binding.
  if (arg.type === "Identifier") {
    const binding = scope.getBinding(arg.name, arg);
    if (binding && binding.initNode && isFunctionLike(binding.initNode)) {
      out.add(binding.initNode);
    }
    return;
  }
};

/**
 * Collect every function node that runs in request context in this file.
 */
/** Does this function take a single `{ request }`-shaped argument? */
const takesDataFunctionArgs = (fn: AstNode): boolean => {
  const first = ((fn.params as AstNode[]) ?? [])[0];
  if (!first) return false;
  if (first.type !== "ObjectPattern") return false;
  for (const prop of (first.properties as AstNode[]) ?? []) {
    const key = prop?.key as AstNode | undefined;
    const name = key?.type === "Identifier" ? (key.name as string) : undefined;
    if (name && DATA_FUNCTION_ARG_KEYS.has(name)) return true;
  }
  return false;
};

/**
 * Handlers a framework picks up from the module's exports rather than from a
 * registration call.
 */
const collectExportedHandlers = (program: AstNode, handlers: Set<AstNode>): void => {
  const consider = (name: string | undefined, fn: AstNode | null | undefined): void => {
    if (!name || !fn || !isFunctionLike(fn)) return;
    if (EXPORTED_METHOD_HANDLERS.has(name)) {
      handlers.add(fn);
      return;
    }
    if (DATA_FUNCTION_NAMES.has(name) && takesDataFunctionArgs(fn)) handlers.add(fn);
  };

  for (const stmt of (program.body as AstNode[]) ?? []) {
    if (stmt.type !== "ExportNamedDeclaration" || !stmt.declaration) continue;
    const decl = stmt.declaration as AstNode;
    if (decl.type === "FunctionDeclaration" && decl.id?.type === "Identifier") {
      consider(decl.id.name as string, decl);
      continue;
    }
    if (decl.type !== "VariableDeclaration") continue;
    for (const d of (decl.declarations as AstNode[]) ?? []) {
      if (d.id?.type === "Identifier") consider(d.id.name as string, d.init as AstNode | null);
    }
  }
};

/** Adonis's request-context type, across the versions that name it differently. */
const ADONIS_CONTEXT_TYPES = new Set(["HttpContext", "HttpContextContract"]);

/** Does this file import Adonis's HTTP context type? */
const importsAdonisContext = (program: AstNode): boolean => {
  for (const statement of (program.body as AstNode[] | undefined) ?? []) {
    if (statement.type !== "ImportDeclaration") continue;
    const source = (statement.source as AstNode | undefined)?.value;
    if (typeof source !== "string" || !/adonis/i.test(source)) continue;
    for (const specifier of (statement.specifiers as AstNode[] | undefined) ?? []) {
      const imported = (specifier.imported ?? specifier.local) as AstNode | undefined;
      if (imported?.type === "Identifier" && ADONIS_CONTEXT_TYPES.has(String(imported.name))) return true;
    }
  }
  return false;
};

/** Is this parameter annotated as Adonis's HTTP context? */
const isAdonisContextParameter = (param: AstNode): boolean => {
  // `{ request, response }: HttpContext` and `ctx: HttpContext` are both real.
  const holder = param.typeAnnotation as AstNode | undefined;
  const reference = (holder?.typeAnnotation as AstNode | undefined) ?? holder;
  if (reference?.type !== "TSTypeReference") return false;
  const name = reference.typeName as AstNode | undefined;
  if (name?.type !== "Identifier") return false;
  return ADONIS_CONTEXT_TYPES.has(String(name.name));
};

/**
 * Koa middleware, recognized by its `(ctx, next)` signature.
 *
 * Koa middleware registered inline is already found — `use` is one of the
 * registration methods, so `app.use(async (ctx, next) => …)` is covered. The gap
 * is the standard project layout, where middleware lives in its own file and is
 * registered somewhere else:
 *
 *   // middleware/auth.ts
 *   export async function auth(ctx, next) { … }
 *
 * Express gets this for free, because `looksLikeExpressHandler` matches
 * `(req, res, …)` wherever it appears. Measured on a standalone middleware file:
 * the Express spelling produced two findings and the identical Koa spelling
 * produced **zero**. That asymmetry is the whole reason this exists.
 *
 * `(ctx, next)` is a GENERIC middleware shape, though, so the signature alone is
 * nowhere near enough. `collectRequestHandlers` is substrate — nine rules gate on
 * `isOnRequestPath`, and the handler set also feeds `collectModuleFacts` and the
 * Phase-B project graph — so a wrong answer here surfaces as noise in rules that
 * have nothing to do with Koa.
 *
 * The first attempt at this gate was wrong in two ways, both caught by an
 * adversarial review and reproduced before being fixed:
 *
 *   - **A bare type NAME carried the evidence.** Matching an annotation called
 *     `Context` or `Next` with no check of where the type came from promotes a
 *     locally-declared `export type Context = { files: string[] }` in a build
 *     pipeline, `import { Context } from "telegraf"`, and
 *     `import type { Context } from "@opentelemetry/api"` — and because this
 *     module never sees the capability set, it did so in projects with **no koa
 *     dependency at all**. Confirmed misfires on correct non-HTTP code:
 *     `no-sync-io-in-request-path` on a boot-time build step,
 *     `no-process-exit-in-request-path` on CLI middleware (where `process.exit`
 *     is the correct behaviour), `no-cross-request-state-mutation` on a
 *     single-process CLI, `no-listener-added-per-request` on a job pipeline.
 *     The docblock claimed to follow the Adonis discipline while doing no such
 *     thing: `importsAdonisContext` requires an adonis-named module source AND
 *     the specifier name together. This now does the same — an annotation counts
 *     only when its type RESOLVES to an import from `koa`/`@koa/*`.
 *   - **File-level evidence leaked across the file.** One `import Koa from "koa"`
 *     promoted every `(ctx, next)` function in it — a fixture helper in a test
 *     file, a migration script, a closure nested in an unrelated factory, and an
 *     in-memory reducer 400 lines below a `@koa/router` import. Evidence is now
 *     per-FUNCTION: the file-level import must be joined by the function's own
 *     body touching a distinctive Koa context member (`ctx.body`, `ctx.throw`,
 *     `ctx.state`, …). A reducer reading `ctx.snapshot` no longer qualifies.
 *
 * The remaining recall gap is stated rather than hidden: a plain-JS standalone
 * middleware that neither annotates its parameters nor touches a distinctive
 * context member is not recognized, and neither is a CommonJS `require("koa")`
 * app (`importsKoa` walks only `ImportDeclaration`, exactly as the Adonis helper
 * does). Both under-report, which is the acceptable direction.
 */
const KOA_FIRST_PARAMS = new Set(["ctx", "context"]);

/**
 * Context members distinctive enough to be per-function evidence of Koa.
 *
 * Deliberately excludes the generic ones a non-Koa pipeline might also use
 * (`set`, `status`, `type`) and keeps the ones that only a Koa context has.
 */
const KOA_CONTEXT_MEMBERS = new Set([
  "body",
  "throw",
  "state",
  "request",
  "response",
  "cookies",
  "assert",
  "redirect",
]);

/** Local names imported from `koa` / `@koa/*`, type-only imports included. */
const koaImportedNames = (program: AstNode): Set<string> => {
  const names = new Set<string>();
  for (const statement of (program.body as AstNode[] | undefined) ?? []) {
    if (statement.type !== "ImportDeclaration") continue;
    const source = (statement.source as AstNode | undefined)?.value;
    if (typeof source !== "string" || !/^koa$|^@koa\//.test(source)) continue;
    for (const specifier of (statement.specifiers as AstNode[] | undefined) ?? []) {
      const local = specifier.local as AstNode | undefined;
      if (local?.type === "Identifier") names.add(String(local.name));
    }
  }
  return names;
};

/**
 * Is a parameter annotated with a type that RESOLVES to a koa import?
 *
 * Both `ctx: Context` (from `import type { Context } from "koa"`) and
 * `ctx: Koa.Context` (from `import Koa from "koa"`) qualify, because in each the
 * head of the type name is a local binding introduced by a koa import. A type of
 * the same name from telegraf, grammY or the local file does not.
 */
const hasKoaTypeAnnotation = (params: AstNode[], koaNames: ReadonlySet<string>): boolean => {
  if (koaNames.size === 0) return false;
  return params.some((param) => {
    const holder = param.typeAnnotation as AstNode | undefined;
    const reference = (holder?.typeAnnotation as AstNode | undefined) ?? holder;
    if (reference?.type !== "TSTypeReference") return false;
    const name = reference.typeName as AstNode | undefined;
    if (name?.type === "Identifier") return koaNames.has(String(name.name));
    if (name?.type === "TSQualifiedName") {
      // `Koa.Context` — the NAMESPACE is what must come from koa.
      let head: AstNode | undefined = name;
      while (head?.type === "TSQualifiedName") head = head.left as AstNode | undefined;
      return head?.type === "Identifier" && koaNames.has(String(head.name));
    }
    return false;
  });
};

/** Does this function's own body touch a distinctive Koa context member? */
const touchesKoaContext = (fn: AstNode, contextName: string): boolean =>
  findDescendant(
    fn,
    (n) =>
      n.type === "MemberExpression" &&
      !n.computed &&
      (n.object as AstNode | undefined)?.type === "Identifier" &&
      String((n.object as AstNode).name) === contextName &&
      (n.property as AstNode | undefined)?.type === "Identifier" &&
      KOA_CONTEXT_MEMBERS.has(String((n.property as AstNode).name)),
  ) !== null;

/**
 * Does this function have Koa's middleware signature — exactly `(ctx, next)`?
 *
 * Exactly two parameters is load-bearing. Express middleware is `(req, res, next)`
 * and its error form is `(err, req, res, next)`; requiring arity 2 keeps this off
 * both, so a project running Koa and Express side by side is not double-counted.
 */
export const looksLikeKoaMiddleware = (fn: AstNode | null | undefined): boolean => {
  if (!isFunctionLike(fn)) return false;
  const params = (fn!.params as AstNode[]) ?? [];
  if (params.length !== 2) return false;
  const first = paramName(params[0]);
  const second = paramName(params[1]);
  return !!first && KOA_FIRST_PARAMS.has(first) && second === "next";
};

export const collectRequestHandlers = (program: AstNode, scope: ScopeResolver): Set<AstNode> => {
  const handlers = new Set<AstNode>();
  const adonisContextImported = importsAdonisContext(program);
  const koaNames = koaImportedNames(program);

  collectExportedHandlers(program, handlers);

  // Asked last, below: the order handlers are added in is the order they are followed in.
  const functions: AstNode[] = [];

  walk(program, {
    enter: (node) => {
      if (isFunctionLike(node)) {
        functions.push(node);
        return;
      }
      // Method-call registrations and object-route form.
      if (node.type === "CallExpression") {
        const method = getMethodName(node);
        if (method && HTTP_METHODS.has(method)) {
          if (isRouteRegistration(node, scope)) {
            for (const arg of (node.arguments as AstNode[]) ?? []) handlersFromArg(arg, scope, handlers);
          }
        } else if (method === "route") {
          const options = (node.arguments as AstNode[])?.[0];
          if (options?.type === "ObjectExpression") {
            for (const prop of options.properties as AstNode[]) {
              if (prop.type !== "Property") continue;
              const key = prop.key;
              const keyName = key?.type === "Identifier" ? key.name : key?.value;
              if (typeof keyName === "string" && ROUTE_HANDLER_KEYS.has(keyName)) {
                handlersFromArg(prop.value, scope, handlers);
              }
            }
          }
        }
      }

      // GraphQL resolver map: `{ Query: { user() {…} }, Mutation: { … } }`.
      // The property value must be an object literal whose own values are
      // functions — that shape is a resolver map and very little else.
      if (node.type === "ObjectExpression") {
        for (const prop of (node.properties as AstNode[] | undefined) ?? []) {
          if (prop.type !== "Property" || prop.computed) continue;
          const key = prop.key as AstNode | undefined;
          const keyName = key?.type === "Identifier" ? (key.name as string) : (key?.value as string | undefined);
          if (typeof keyName !== "string" || !GRAPHQL_ROOT_TYPES.has(keyName)) continue;
          const value = prop.value as AstNode | undefined;
          if (value?.type !== "ObjectExpression") continue;
          for (const field of (value.properties as AstNode[] | undefined) ?? []) {
            if (field.type !== "Property") continue;
            handlersFromArg(field.value as AstNode, scope, handlers);
          }
        }
      }

      // AdonisJS controller methods, recognized by their CONTEXT TYPE.
      //
      // Adonis registers routes in a different file, as a tuple naming a class
      // and a method by string: `router.post("/x", [AuthController, "encrypt"])`.
      // Nothing in the controller file marks the method, and nothing in the route
      // file contains a function — so neither `handlersFromArg` nor the
      // Express-signature fallback can see it, and every request-path rule was a
      // silent no-op on the whole stack. Eight rules were affected.
      //
      // The type annotation is what makes this decidable in one file, and it is
      // deliberately the annotation rather than the destructured parameter NAMES:
      // `{ request, response }` is a shape plenty of ordinary helpers have, while
      // `HttpContext` is Adonis's own and appears on essentially nothing else. The
      // import is required as well, so the name alone can never carry it.
      if (
        adonisContextImported &&
        (node.type === "MethodDefinition" || node.type === "PropertyDefinition") &&
        isFunctionLike(node.value)
      ) {
        const first = ((node.value as AstNode).params as AstNode[] | undefined)?.[0];
        if (first && isAdonisContextParameter(first)) handlers.add(node.value as AstNode);
      }

      // Decorator handlers (Nest/Adonis), and GraphQL decorators.
      if (node.type === "MethodDefinition" || node.type === "PropertyDefinition") {
        const decorators = (node.decorators as AstNode[]) ?? [];
        for (const dec of decorators) {
          const expr = dec.expression;
          const decName =
            expr?.type === "CallExpression"
              ? getMethodName(expr)
              : expr?.type === "Identifier"
                ? expr.name
                : null;
          if (decName && HTTP_DECORATORS.has(decName) && isFunctionLike(node.value)) {
            handlers.add(node.value);
          }
        }
      }
    },
  });

  // Signature fallback for split-file controllers and middleware.
  for (const node of functions) {
    if (looksLikeExpressHandler(node)) {
      handlers.add(node);
      continue;
    }
    // Koa's `(ctx, next)` is a generic middleware shape, so the signature needs
    // PER-FUNCTION proof: a parameter whose type resolves to a koa import, or a
    // koa import in the file plus this function's own body touching a
    // distinctive Koa context member. File-level evidence alone leaked across
    // unrelated functions — see the note above.
    if (!looksLikeKoaMiddleware(node)) continue;
    const params = (node.params as AstNode[]) ?? [];
    const context = params[0]!.type === "AssignmentPattern" ? params[0]!.left : params[0]!;
    const proven = hasKoaTypeAnnotation(params, koaNames) || (koaNames.size > 0 && touchesKoaContext(node, String(context.name)));
    if (proven) handlers.add(node);
  }

  return handlers;
};

/**
 * The request handler that lexically contains `node`, or null. Any node inside a
 * handler (including nested inline callbacks) is considered on the request path.
 */
export const findEnclosingRequestHandler = (
  node: AstNode,
  handlers: Set<AstNode>,
): AstNode | null => {
  if (handlers.has(node)) return node;
  return findAncestor(node, (n) => handlers.has(n));
};

/** Is `node` on a request path? */
export const isOnRequestPath = (node: AstNode, handlers: Set<AstNode>): boolean =>
  findEnclosingRequestHandler(node, handlers) !== null;

/**
 * Is `node` at module scope — outside every function? A one-time boot cost, the
 * inverse verdict of "on the request path" for position-sensitive diagnostics.
 */
export const isModuleScopePosition = (node: AstNode): boolean =>
  findAncestor(node, isFunctionLike) === null;

/** True when a handler function contains its own request-shaped work. */
export const handlerHasAwait = (handler: AstNode): boolean =>
  findDescendant(handler, (n) => n.type === "AwaitExpression", isFunctionLike) !== null;

/** How far above a file the package that ships it may be. */
const MAX_FOLDERS_UP = 8;

/** An Electron app says which file starts it and lists `electron`; a server that only tests with it has no `main`. */
const startsElectron = (pkg: Record<string, any>): boolean =>
  typeof pkg.main === "string" && ("electron" in (pkg.dependencies ?? {}) || "electron" in (pkg.devDependencies ?? {}));

const desktopFolders = new WeakMap<object, Map<string, boolean>>();

/**
 * Does this file run inside an Electron app? Its HTTP server then answers the person at the
 * screen, and a call that blocks keeps nobody else waiting. Known from the nearest
 * `package.json`, or from one above it that names this folder among the files it packs
 * (`build.files`). `scan` is the project graph, which keeps the answers for one scan.
 */
export const isDesktopApp = (filePath: string, scan: object): boolean => {
  if (!isAbsolute(filePath)) return false;
  const known = desktopFolders.get(scan) ?? new Map<string, boolean>();
  desktopFolders.set(scan, known);
  const start = dirname(filePath);
  const answer = known.get(start);
  if (answer !== undefined) return answer;
  let own: string | null = null; // the folder of the nearest package
  let found = false;
  for (let at = start, up = 0; up <= MAX_FOLDERS_UP && !found; at = dirname(at), up++) {
    const text = readSettingsFile(join(at, "package.json"));
    if (text === null) continue;
    let pkg: Record<string, any>;
    try {
      pkg = JSON.parse(text) ?? {};
    } catch {
      break;
    }
    const packs = own === null || JSON.stringify(pkg.build?.files ?? "").includes(`"${relative(at, own).split(sep).join("/")}/`);
    found = packs && startsElectron(pkg);
    own ??= at;
  }
  known.set(start, found);
  return found;
};
