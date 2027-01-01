import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import type { ModuleFacts, ProjectGraph } from "../../core/graph.ts";
import type { ScopeResolver } from "../../core/scope.ts";
import { findEnclosingFunction, getCalleeName, getMethodName, isFunctionLike, rootObjectName, unwrapChain } from "../../core/ast.ts";
import { calleeImport } from "../../core/import-source.ts";
import { isLocalCall } from "../../core/local-work.ts";
import { isTestFile } from "../../core/test-file.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * An `async` function passed as the executor of `new Promise(...)`, or an async callback
 * inside a synchronous one.
 *
 * Why it matters: the Promise constructor ignores its executor's return value,
 * so it also ignores the promise an async executor returns — including its
 * rejection. An error in it, before the first `await` or after, rejects that ignored
 * promise, not the one you constructed, which then hangs unresolved forever while the
 * error surfaces as an unhandledRejection. A plain executor is better off: what it throws
 * the constructor catches and turns into a rejection.
 * An async executor that awaits nothing and only settles or sets timers is left alone.
 *
 * ❌ new Promise(async (resolve, reject) => { const x = await load(); resolve(x); });
 * ✅ new Promise((resolve, reject) => { load().then(resolve, reject); });
 * ✅ (async () => { try { ... } catch (e) { ... } })();  // async IIFE, not an executor
 * ✅ new Promise(async (resolve, reject) => { try { … } catch (e) { reject(e); } });
 *
 * ## The same hole one level down
 *
 * ❌ new Promise((resolve) => { req.on("end", async () => { resolve(await save(body)); }); });
 * ❌ new Promise((resolve) => { void (async () => { resolve(await load()); })(); });
 * ✅ new Promise((resolve, reject) => { req.on("end", async () => { try { … } catch (e) { reject(e); } }); });
 *
 * Nobody looks at the promise an event, a timer or a node-style function gets back from
 * its callback, or at the one a discarded `(async () => …)()` returns. Reported when an
 * `await` that nothing catches comes before the call to `resolve` or `reject`. Silent:
 *
 *   - an `await` inside `try`, or on something with its own `.catch(…)`,
 *   - a call whose own promise is used (`limit(async () => …).catch(reject)`),
 *   - array callbacks (`no-async-array-callback`) and `.then` callbacks,
 *   - an executor with a timer that settles the promise anyway,
 *   - an awaited helper that catches its own errors, in whatever file it is (`refute`),
 *   - test files, where the runner's own timeout reports it.
 *
 * It is an error when the callback never mentions `reject`. A callback that does use it
 * for some failures gets a warning: the helper it awaits may be one that cannot fail.
 * A failed `setInterval` tick does not strand the promise, since a later one may still
 * settle it, so the message says something else there.
 */

/**
 * Is the whole body one `try` whose `catch` hands the error to `reject`? Then nothing
 * can be thrown past the promise. The `catch` must start with that call: a statement
 * before it could throw, or return early. Statements beside the `try` could throw too.
 */
const rejectsEveryFailure = (executor: AstNode): boolean => {
  const reject = ((executor.params as AstNode[]) ?? [])[1];
  const body = executor.body as AstNode;
  if (reject?.type !== "Identifier" || body.type !== "BlockStatement" || (body.body as AstNode[]).length !== 1) return false;
  const only = (body.body as AstNode[])[0]!;
  if (only.type !== "TryStatement" || !only.handler) return false;
  // `finally { await release(); }` runs after the catch and may fail on its own.
  if (only.finalizer && collectDescendants(only.finalizer, (n) => ["CallExpression", "AwaitExpression", "ThrowStatement"].includes(n.type)).length > 0) return false;
  const first = ((only.handler.body?.body as AstNode[]) ?? [])[0];
  const call = first?.type === "ExpressionStatement" || first?.type === "ReturnStatement" ? ((first.expression ?? first.argument) as AstNode | null) : null;
  if (call?.type !== "CallExpression" || call.callee?.type !== "Identifier" || call.callee.name !== reject.name) return false;
  // `reject(describe(error))` could throw before it rejects; `reject(new Error(…))` does not.
  return (call.arguments as AstNode[]).every((a) => collectDescendants(a, (n) => n.type === "CallExpression" || n.type === "AwaitExpression", isFunctionLike, true).length === 0);
};

const TIMERS = new Set(["setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval"]);

/**
 * Is there nothing in the executor's own code that could fail? It awaits nothing and only
 * settles the promise or sets timers. What its callbacks do is a matter of its own.
 */
const cannotFail = (executor: AstNode): boolean => {
  const params = ((executor.params as AstNode[]) ?? []).filter((p) => p.type === "Identifier").map((p) => p.name as string);
  if (params.length !== executor.params.length) return false;
  const mayFail = (n: AstNode): boolean => {
    if (n.type === "CallExpression") return n.callee?.type !== "Identifier" || !(params.includes(n.callee.name) || TIMERS.has(n.callee.name));
    return ["AwaitExpression", "ThrowStatement", "NewExpression", "MemberExpression", "ForOfStatement", "TaggedTemplateExpression", "SpreadElement", "ImportExpression", "ObjectPattern", "ArrayPattern"].includes(n.type);
  };
  return findDescendant(executor.body, mayFail, isFunctionLike) === null && !mayFail(executor.body);
};

// ---------------------------------------------------------------------------
// Can this promise reject?
// ---------------------------------------------------------------------------

/** Is `node` in a `try` block, inside `fn`, with a `catch` that takes what it throws? */
export const isCaught = (node: AstNode, fn: AstNode): boolean => {
  for (let at = node, parent = node.parent; parent && at !== fn; at = parent, parent = parent.parent) {
    if (parent.type === "TryStatement" && parent.block === at && parent.handler) return true;
  }
  return false;
};

/**
 * `catch (e) { await log(e); … }`: the failure has been dealt with, and this only notes it.
 * That the note could fail as well is no reason to call the function unprotected.
 */
const isNoteInCatch = (awaited: AstNode, fn: AstNode): boolean => {
  if (awaited.parent?.type !== "ExpressionStatement") return false;
  for (let at = awaited.parent; at !== fn && at.parent; at = at.parent) if (at.type === "CatchClause") return true;
  return false;
};

/** Does this function have a `throw` of its own that it does not catch? */
export const throwsItself = (fn: AstNode): boolean =>
  !!fn.body && findDescendant(fn.body, (n) => n.type === "ThrowStatement" && !isCaught(n, fn), isFunctionLike) !== null;

/** `load.call(this, id)` runs `load`. */
const unbound = (call: AstNode): AstNode => {
  const callee = unwrapChain(call.callee as AstNode);
  if (callee?.type !== "MemberExpression" || !["call", "apply"].includes(getMethodName(call) ?? "")) return call;
  return { type: "CallExpression", start: call.start, end: call.end, parent: call.parent, callee: callee.object, arguments: [] };
};

/** Pauses, by the names everyone gives them. */
const PAUSE_RE = /^(?:sleep|delay|wait|pause|nextTick|setTimeout|setImmediate)$/i;
/** `return res.send(result)`: the response, not a promise. */
const RESPONSE_NAMES = new Set(["res", "response", "reply"]);

const CALLS_DEEP = 4;

/** What the project's own functions do with their failures. */
export interface Rejections {
  /** The project function a call runs, or null. */
  calledBy(call: AstNode, module: ModuleFacts): { fn: AstNode; module: ModuleFacts } | null;
  /** Does awaiting this never throw? Only when shown: an unknown function may always reject. */
  isHarmless(awaited: AstNode, module: ModuleFacts | null): boolean;
  /**
   * Does this function deal with every failure itself? Each `await`, `throw` and returned
   * call has to be inside a `try` with a `catch`, or be harmless on its own. An ordinary
   * call outside the `try` is let through: it could throw, but nothing says that it does.
   */
  handlesItsOwn(fn: AstNode, module: ModuleFacts): boolean;
}

const createRejections = (graph: ProjectGraph | null): Rejections => {
  const known = new Map<AstNode, boolean>();
  const calledBy: Rejections["calledBy"] = (call, module) => graph && graph.resolveCall(unbound(call), module.filePath);

  const isHarmless = (raw: AstNode | null | undefined, module: ModuleFacts | null, depth: number): boolean => {
    const n = unwrapChain(raw);
    if (!n || depth <= 0) return false;
    const also = (x: AstNode | null | undefined): boolean => isHarmless(x, module, depth);
    switch (n.type) {
      case "Literal":
      case "TemplateLiteral":
      case "ObjectExpression":
        return true;
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
        return also(n.expression);
      case "ConditionalExpression":
        return also(n.consequent) && also(n.alternate);
      case "LogicalExpression":
        return also(n.left) && also(n.right);
      case "NewExpression": {
        // `new Promise((done) => setTimeout(done, 100))` has no way to say no.
        const executor = (n.arguments as AstNode[])[0];
        if (getCalleeName(n) !== "Promise" || !isFunctionLike(executor) || executor!.async) return false;
        const reject = (executor!.params as AstNode[])[1];
        return !reject || (reject.type === "Identifier" && !findDescendant(executor!.body, (x) => x.type === "Identifier" && x.name === reject.name));
      }
      case "CallExpression": {
        const method = getMethodName(n) ?? "";
        const callee = unwrapChain(n.callee as AstNode);
        if (callee?.type === "MemberExpression") {
          if (method === "catch") return true;
          if (method === "then") return (n.arguments as AstNode[]).length > 1 || also(callee.object);
          if (method === "finally") return also(callee.object);
          if (getCalleeName(n) === "Promise.allSettled") return true;
        }
        // `await fs.unlinkSync(p)` waits for nothing. It can throw, as any plain call can.
        if (PAUSE_RE.test(method) || method.endsWith("Sync")) return true;
        const called = module && calledBy(n, module);
        return !!called && handlesItsOwn(called.fn, called.module, depth - 1);
      }
      default:
        return false;
    }
  };

  const handlesItsOwn = (fn: AstNode, module: ModuleFacts, depth: number): boolean => {
    const before = known.get(fn);
    if (before !== undefined) return before;
    if (depth <= 0 || !fn.body) return false;
    known.set(fn, false); // a function that reaches itself proves nothing
    const returnsSafely = (value: AstNode | null | undefined): boolean => {
      const n = unwrapChain(value);
      if (n?.type === "ConditionalExpression") return returnsSafely(n.consequent) && returnsSafely(n.alternate);
      if (n?.type === "LogicalExpression") return returnsSafely(n.left) && returnsSafely(n.right);
      const isPromise = n?.type === "CallExpression" || (n?.type === "NewExpression" && getCalleeName(n) === "Promise");
      return !isPromise || isLocalCall(n) || RESPONSE_NAMES.has(rootObjectName(n) ?? "") || isHarmless(n, module, depth);
    };
    const fails = (n: AstNode): boolean => {
      if (n.type === "ThrowStatement") return !isCaught(n, fn);
      if (n.type === "AwaitExpression") return !isCaught(n, fn) && !isNoteInCatch(n, fn) && !isHarmless(n.argument, module, depth);
      if (n.type === "ForOfStatement") return n.await === true && !isCaught(n, fn);
      // `return load()` inside `try` hands the promise on; the `catch` never sees it fail.
      return n.type === "ReturnStatement" && !returnsSafely(n.argument);
    };
    const body = fn.body as AstNode;
    const answer = !fails(body) && !findDescendant(body, fails, isFunctionLike) && (body.type === "BlockStatement" || returnsSafely(body));
    // An answer cut short by the depth limit is not a fact about the function.
    if (answer || depth === CALLS_DEEP) known.set(fn, answer);
    else known.delete(fn);
    return answer;
  };

  return {
    calledBy,
    isHarmless: (awaited, module) => isHarmless(awaited, module, CALLS_DEEP),
    handlesItsOwn: (fn, module) => handlesItsOwn(fn, module, CALLS_DEEP),
  };
};

const byGraph = new WeakMap<ProjectGraph, Rejections>();

/** The answers for one project, kept as long as its graph is. */
export const rejectionsIn = (graph: ProjectGraph): Rejections => {
  let found = byGraph.get(graph);
  if (!found) byGraph.set(graph, (found = createRejections(graph)));
  return found;
};

/** While only one file is open, a helper is known by its name alone. */
const oneFile = createRejections(null);

// ---------------------------------------------------------------------------
// Async callbacks inside a synchronous executor
// ---------------------------------------------------------------------------

/** The executor a function is, or null: the first argument of `new Promise`. */
const isExecutor = (fn: AstNode): boolean =>
  fn.parent?.type === "NewExpression" && getCalleeName(fn.parent) === "Promise" && (fn.parent.arguments as AstNode[])[0] === fn;

/** Run once per element, or with their promise passed along the chain. */
const OTHER_CALLBACKS = new Set(["map", "forEach", "filter", "some", "every", "find", "findIndex", "findLast", "flatMap", "reduce", "reduceRight", "sort", "then", "catch", "finally"]);

/** What these return is a handle, not a promise somebody could be watching. */
const RETURNS_HANDLE = new Set(["setTimeout", "setInterval", "setImmediate", "on", "once", "addListener", "request", "get", "createServer", "exec", "execFile", "spawn"]);

/** Does nobody look at what this call returns? Then a promise it returns fails unseen. */
const isIgnored = (call: AstNode, executor: AstNode): boolean => {
  let at = call;
  for (;;) {
    const parent = at.parent;
    if (parent?.type === "ChainExpression" || parent?.type === "ParenthesizedExpression") at = parent;
    else if (parent?.type === "MemberExpression" && parent.object === at && parent.parent?.type === "CallExpression" && parent.parent.callee === parent) {
      if (["then", "catch", "finally"].includes(getMethodName(parent) ?? "")) return false;
      at = parent.parent; // `req.on("data", …).on("end", …)`
    } else break;
  }
  const parent = at.parent;
  if (!parent) return false;
  switch (parent.type) {
    case "ExpressionStatement":
      return true;
    case "UnaryExpression":
      return parent.operator === "void";
    case "ArrowFunctionExpression":
      return parent === executor;
    case "ReturnStatement":
      return findEnclosingFunction(parent) === executor;
    case "VariableDeclarator":
    case "AssignmentExpression":
      return RETURNS_HANDLE.has(getMethodName(call) ?? "");
    default:
      return false;
  }
};

/** Is this async function called with nobody waiting for it: as a callback, or on the spot? */
const runsUnwatched = (fn: AstNode, executor: AstNode): boolean => {
  let at = fn;
  while (at.parent?.type === "ParenthesizedExpression") at = at.parent;
  const call = at.parent;
  if (call?.type !== "CallExpression") return false;
  if (call.callee !== at && OTHER_CALLBACKS.has(getMethodName(call) ?? "")) return false;
  return isIgnored(call, executor);
};

const LEAVES = new Set(["ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement"]);

const ancestorsOf = (node: AstNode): AstNode[] => {
  const out: AstNode[] = [];
  for (let at: AstNode | null | undefined = node; at; at = at.parent) out.push(at);
  return out;
};

/** Would `site` have run next, had `awaited` not thrown? */
const isSkippedBy = (awaited: AstNode, site: AstNode): boolean => {
  const above = ancestorsOf(awaited);
  if (above.includes(site)) return true; // `resolve(await load())`
  if (site.start < awaited.end) return false;
  const siteAbove = ancestorsOf(site);
  const at = above.findIndex((n) => siteAbove.includes(n));
  const shared = above[at]!;
  const [mine, its] = [above[at - 1], siteAbove[siteAbove.indexOf(shared) - 1]];
  // The two arms of one `if`: whichever runs, the other does not.
  if (shared.type === "IfStatement" || shared.type === "ConditionalExpression") {
    if (mine === shared.consequent && its === shared.alternate) return false;
  } else if (shared.type === "SwitchStatement") return false;
  // `try { await end(); } finally { resolve(); }` settles whatever happens.
  else if (shared.type === "TryStatement" && its === shared.finalizer) return false;
  // `if (cached) { await touch(); return; } … resolve(x)`: that branch never gets there.
  return !above.slice(0, at).some((n, i) => {
    const block = above[i + 1];
    if (i + 1 >= at || block?.type !== "BlockStatement") return false;
    return (block.body as AstNode[]).slice((block.body as AstNode[]).indexOf(n)).some((s) => LEAVES.has(s.type));
  });
};

interface Settling {
  /** Each use of `resolve` or `reject`: the call, or the name where it is passed on. */
  sites: AstNode[];
  usesReject: boolean;
}

/** Where a function uses the `resolve` and `reject` of `executor`. */
const settlingIn = (root: AstNode, executor: AstNode, scope: ScopeResolver, skip?: (n: AstNode) => boolean): Settling => {
  const params = ((executor.params as AstNode[]) ?? []).slice(0, 2).filter((p) => p.type === "Identifier");
  const isUse = (n: AstNode): boolean => {
    if (n.type !== "Identifier" || (n.parent?.type === "MemberExpression" && n.parent.property === n && !n.parent.computed)) return false;
    return params.some((p) => p.name === n.name && scope.resolveIdentifier(n)?.declNode === p);
  };
  const uses = collectDescendants(root, isUse, skip);
  const reject = (executor.params as AstNode[])[1];
  return {
    sites: uses.map((n) => (n.parent?.type === "CallExpression" && n.parent.callee === n ? n.parent : n)),
    usesReject: uses.some((n) => n.name === reject?.name),
  };
};

/** Has the promise been settled, on every path, by the time this runs? */
const isSettledBefore = (node: AstNode, sites: AstNode[]): boolean => {
  const above = ancestorsOf(node);
  return sites.some((s) => s.end <= node.start && s.parent?.type === "ExpressionStatement" && above.includes(s.parent.parent!));
};

interface Stranding {
  awaited: AstNode;
  usesReject: boolean;
}

/** The first `await` in `fn` whose failure leaves the promise of `executor` hanging, or null. */
const strandingAwait = (fn: AstNode, executor: AstNode, scope: ScopeResolver, harmless: (awaited: AstNode) => boolean): Stranding | null => {
  const { sites, usesReject } = settlingIn(fn, executor, scope);
  if (sites.length === 0) return null;
  const awaited = collectDescendants(fn.body, (n) => n.type === "AwaitExpression", isFunctionLike, true).find(
    (n) => !isCaught(n, fn) && !isMadeSafe(n.argument, scope) && !isNoteInCatch(n, fn) && !isSettledBefore(n, sites) && sites.some((s) => isSkippedBy(n, s)) && !harmless(n.argument),
  );
  return awaited ? { awaited, usesReject } : null;
};

/** `const [error, rows] = await to(load())`: `await-to-js` hands the failure back as a value. */
const isMadeSafe = (awaited: AstNode, scope: ScopeResolver): boolean =>
  awaited.type === "CallExpression" && calleeImport(awaited, { scope })?.module === "await-to-js";

/** `setTimeout(() => reject(new Error("timeout")), 5000)`: the promise settles whatever happens. */
const hasDeadline = (executor: AstNode, except: AstNode | null, scope: ScopeResolver, before = Infinity): boolean =>
  collectDescendants(executor.body, (n) => n.type === "CallExpression" && getMethodName(n) === "setTimeout", (n) => n === except, true).some(
    (timer) => timer.start < before && settlingIn(timer, executor, scope, (n) => n === except).sites.length > 0,
  );

/** Called more than once, so one failed run is not the end. */
const REPEATS_RE = /^(?:setInterval|on|addListener|addEventListener|subscribe|watch|each|forEach)$|retry|poll|repeat/i;
/** Events that come once. */
const LAST_EVENTS = new Set(["end", "close", "finish", "exit", "error", "connect", "ready", "open", "listening"]);

const runsRepeatedly = (fn: AstNode): boolean => {
  const call = fn.parent!;
  if (call.callee === fn || !REPEATS_RE.test(getMethodName(call) ?? "")) return false;
  return !LAST_EVENTS.has(String((call.arguments as AstNode[])[0]?.value));
};

export const noAsyncExecutor = defineDiagnostic({
  id: "no-async-executor",
  title: "Async function passed as a Promise executor",
  severity: "error",
  category: "Bugs",
  tags: ["async"],
  recommendation:
    "Keep the executor synchronous and do the async work inside with explicit `resolve`/`reject` (`new Promise((resolve, reject) => { work().then(resolve, reject); })`), or drop the constructor and use an async IIFE wrapped in try/catch.",
  // The helper being awaited may catch its own errors, in this file or another.
  refute: (fn, { module, graph }) => {
    if (isExecutor(fn)) return false;
    let executor = fn.parent;
    while (executor && !(isFunctionLike(executor) && isExecutor(executor))) executor = executor.parent;
    if (!executor) return false;
    return strandingAwait(fn, executor, module.scope, (awaited) => rejectionsIn(graph).isHarmless(awaited, module)) === null;
  },
  create: (ctx) => {
    const checkCallbacks = (executor: AstNode): boolean => {
      let hasFound = false;
      // An executor inside this one has a promise of its own and is visited by itself.
      const callbacks = collectDescendants(
        executor.body,
        (n) => isFunctionLike(n) && n.async === true && !isExecutor(n) && runsUnwatched(n, executor),
        (n) => isFunctionLike(n) && isExecutor(n),
        true,
      );
      for (const fn of callbacks) {
        const found = strandingAwait(fn, executor, ctx.scope, (awaited) => oneFile.isHarmless(awaited, null));
        if (!found || hasDeadline(executor, fn, ctx.scope) || isTestFile(ctx.program, ctx.normalizedFilePath)) continue;
        hasFound = true;
        const line = ctx.sourceText.slice(0, found.awaited.start).split("\n").length;
        ctx.report(
          fn,
          runsRepeatedly(fn)
            ? `Nothing passes on a failure of the \`await\` on line ${line}: a run of this async callback that fails never calls \`reject\`. The error becomes an unhandled rejection, which stops a Node process by default, and as long as the runs keep failing whoever awaits this promise waits without being told.`
            : `Nothing passes on a failure of the \`await\` on line ${line}: this async callback stops there, before it settles the promise around it. Whoever awaits that promise waits forever, and the error becomes an unhandled rejection, which stops a Node process by default.`,
          {
            severity: found.usesReject ? "warn" : "error",
            recommendation:
              "Put the body of the async callback in `try { … } catch (error) { reject(error); }`, or await the event first and do the async work after the `new Promise`, where an error reaches the caller by itself.",
          },
        );
      }
      return hasFound;
    };

    return {
      NewExpression: (node) => {
        if (getCalleeName(node) !== "Promise") return;
        const executor = (node.arguments as AstNode[])?.[0];
        if (!isFunctionLike(executor)) return;
        const isCallbackAtFault = checkCallbacks(executor!);
        if (!executor!.async || rejectsEveryFailure(executor!) || cannotFail(executor!)) return;
        const awaits = collectDescendants(executor!.body, (n) => n.type === "AwaitExpression", isFunctionLike, true);
        const awaited = awaits.find((n) => !isCaught(n, executor!));
        const isTimed = hasDeadline(executor!, null, ctx.scope, awaited?.start);
        // With no `await` left to fail, the callback is the finding, or the timer is the answer.
        if (!awaited && (isCallbackAtFault || isTimed)) return;
        const end = isTimed ? "nobody hears of it until the timer settles this Promise with something else" : "this Promise never settles";
        ctx.report(
          executor!,
          awaited
            ? `Async function used as a Promise executor — the constructor ignores the promise it returns. If the \`await\` on line ${ctx.sourceText.slice(0, awaited.start).split("\n").length} fails, or anything around it throws, the error becomes an unhandled rejection and ${end}.`
            : `Async function used as a Promise executor — the constructor ignores the promise it returns. Anything this function throws outside a \`try\` becomes an unhandled rejection and ${end}.${awaits.length === 0 ? " It awaits nothing itself: without \`async\` the constructor would catch the error and reject." : ""}`,
        );
      },
    };
  },
});
