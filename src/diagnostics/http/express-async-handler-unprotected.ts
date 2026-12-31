import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import type { ModuleFacts, ProjectGraph } from "../../core/graph.ts";
import { importedName } from "../../core/import-source.ts";
import { getCalleeName, getMethodName, isFunctionLike, containsOwnAwait, containsTryStatement } from "../../core/ast.ts";
import { collectDescendants } from "../../core/walk.ts";
import { rejectionsIn, throwsItself } from "../async/no-async-executor.ts";

/**
 * An `async` Express route handler with no `try/catch` and no async wrapper.
 *
 * Express 4 wraps handler invocation in a *synchronous* try/catch. An `async`
 * handler returns a promise immediately, so any rejection *after the first
 * `await`* escapes that catch: the error middleware never fires, the response is
 * never sent, and the client hangs. Express 5 awaits handler return values, so
 * the diagnostic retires itself on `express:5`. So does the `express-async-errors`
 * package, which patches Express 4 to pass every rejection on.
 *
 * ❌ app.get("/u/:id", async (req, res) => { const u = await db.find(req.params.id); res.json(u); });
 * ✅ app.get("/u/:id", asyncHandler(async (req, res) => { ... }));
 * ✅ app.get("/u/:id", async (req, res, next) => { try { ... } catch (e) { next(e); } });
 *
 * ## A handler passed by name
 *
 * ❌ async function getMenu(req, res) { res.send(await load(req.params.id)); }
 *    router.get("/menu/:id", getMenu);
 *
 * The same hang. The handler and its route are usually in two files, so an async
 * `(req, res)` function with a name is put forward here, and `refute` drops it unless
 * the project shows both halves: a route in a file that imports Express is given this
 * very function with nothing around it, and something in the function can fail. A
 * function no route is seen to use, one that is wrapped (`asyncHandler(getMenu)`), and
 * one that only calls helpers which catch their own errors are not reported.
 */

const REGISTER_METHODS = new Set([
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

/** `(req, res)` or `(req, res, next)`. Not `reply`: Fastify awaits its handlers. */
const RESPONSE_NAME = /^_?res(?:ponse)?$/;
const takesResponse = (fn: AstNode): boolean => {
  const params = (fn.params as AstNode[] | undefined) ?? [];
  return (params.length === 2 || params.length === 3) && params[1]!.type === "Identifier" && RESPONSE_NAME.test(params[1]!.name);
};

/** Is this function kept under a name, for a route to use? As an argument it is judged where it stands. */
const NAMED_BY = new Set(["VariableDeclarator", "AssignmentExpression", "Property", "MethodDefinition", "PropertyDefinition"]);
const hasName = (fn: AstNode): boolean => fn.type === "FunctionDeclaration" || NAMED_BY.has(fn.parent?.type ?? "");

const IMPORTS_EXPRESS = /(?:\bfrom\s*|\brequire\s*\(\s*)["']express["']/;
/** Either of these changes how Express calls every handler. */
const PATCHES_EXPRESS = /["']express-async-errors["']|["']express\/lib\/router/;

/**
 * Is the thing `.get(…)` is called on an ordinary app or router? Not one a helper has
 * wrapped, and not the `Router` of `express-promise-router`, which passes rejections on.
 */
const isPlainRouter = (call: AstNode, module: ModuleFacts): boolean => {
  let on = call.callee?.object as AstNode | undefined;
  while (on?.type === "CallExpression" && on.callee?.type === "MemberExpression") on = on.callee.object as AstNode; // `router.route("/x").get(…)`
  if (on?.type !== "Identifier") return true;
  const made = module.scope.resolveIdentifier(on)?.initNode;
  if (made?.type !== "CallExpression" && made?.type !== "NewExpression") return true;
  // `express()`, `new express.Router()` and `require("express")()`.
  const from = importedName(made.callee, module.scope);
  if (from) return from.module === "express";
  // `require("./app")`.
  return getMethodName(made) === "require";
};

/** Every function a route is given bare, by name. Found once per project. */
const bareHandlers = new WeakMap<ProjectGraph, Set<AstNode>>();

const bareHandlersOf = (graph: ProjectGraph): Set<AstNode> => {
  let found = bareHandlers.get(graph);
  if (found) return found;
  bareHandlers.set(graph, (found = new Set()));
  const modules = [...graph.modules.values()];
  if (modules.some((m) => PATCHES_EXPRESS.test(m.sourceText))) return found;
  for (const module of modules) {
    if (!IMPORTS_EXPRESS.test(module.sourceText)) continue;
    for (const call of collectDescendants(module.program, (n) => n.type === "CallExpression" && n.callee?.type === "MemberExpression")) {
      if (!REGISTER_METHODS.has(getMethodName(call) ?? "") || !isPlainRouter(call, module)) continue;
      for (const arg of (call.arguments as AstNode[]).flatMap((a) => (a.type === "ArrayExpression" ? (a.elements as AstNode[]) : [a]))) {
        // `users.list.bind(users)` is still the bare function.
        const handler = arg?.type === "CallExpression" && arg.callee?.type === "MemberExpression" && getMethodName(arg) === "bind" ? (arg.callee.object as AstNode) : arg;
        if (handler?.type !== "Identifier" && handler?.type !== "MemberExpression") continue;
        const called = graph.resolveCall({ type: "CallExpression", start: handler.start, end: handler.end, parent: call, callee: handler, arguments: [] }, module.filePath);
        if (called) found.add(called.fn);
      }
    }
  }
  return found;
};

/** `JSON.parse(req.body.user)`, `readFileSync(path)`: calls that throw on bad input. */
const throwsOnBadInput = (call: AstNode): boolean =>
  getCalleeName(call) === "JSON.parse" || /^(?:read|open|stat|copyFile|unlink)\w*Sync$/.test(getMethodName(call) ?? "");

export const expressAsyncHandlerUnprotected = defineDiagnostic({
  id: "express-async-handler-unprotected",
  title: "Async route handler with no error path",
  severity: "error",
  category: "Reliability",
  requires: ["express"],
  disabledWhen: ["express:5", "express-async-errors"],
  tags: ["async", "express", "lifecycle"],
  recommendation:
    "Wrap the handler (`asyncHandler(fn)` / express-async-errors), or add a `try/catch` that calls `next(error)`, or upgrade to Express 5. A rejection after the first `await` otherwise escapes Express 4 error handling and the request hangs.",
  // Only a named handler has a second look: an inline one is seen with its route.
  refute: (fn, { module, graph }) => {
    if (!hasName(fn)) return false;
    if (!bareHandlersOf(graph).has(fn)) return true;
    const rejections = rejectionsIn(graph);
    // An `async` function turns what it throws into a rejection too, and so what a helper throws.
    const throws = (call: AstNode): boolean => {
      if (throwsOnBadInput(call)) return true;
      const called = rejections.calledBy(call, module);
      return called !== null && throwsItself(called.fn);
    };
    const calls = collectDescendants(fn.body, (n) => n.type === "CallExpression", isFunctionLike, true);
    return rejections.handlesItsOwn(fn, module) && !calls.some(throws);
  },
  create: (ctx) => {
    const checkNamed = (fn: AstNode): void => {
      if (!fn.async || !hasName(fn) || !takesResponse(fn) || !containsOwnAwait(fn) || containsTryStatement(fn)) return;
      ctx.report(
        fn,
        "This async handler has no try/catch, and a route uses it without a wrapper — a rejection after the first `await` escapes Express 4 error handling and the request hangs.",
      );
    };

    return {
      FunctionDeclaration: checkNamed,
      FunctionExpression: checkNamed,
      ArrowFunctionExpression: checkNamed,
      CallExpression: (node) => {
        const method = getMethodName(node);
        if (!method || !REGISTER_METHODS.has(method)) return;

        for (const arg of (node.arguments as AstNode[]) ?? []) {
          // Only a *direct* async function is unprotected — a wrapper call
          // (asyncHandler(fn)) makes `arg` a CallExpression, not a function.
          if (!isFunctionLike(arg) || !arg.async) continue;
          if (!containsOwnAwait(arg)) continue; // no post-await window
          if (containsTryStatement(arg)) continue; // handled inline
          ctx.report(
            arg,
            "This async handler has no try/catch and is not wrapped — a rejection after the first `await` escapes Express 4 error handling and the request hangs.",
          );
        }
      },
    };
  },
});
