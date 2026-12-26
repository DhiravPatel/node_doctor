import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getCalleeName, getMethodName, isFunctionLike, unwrapChain } from "../../core/ast.ts";
import { isLocalCall } from "../../core/local-work.ts";
import { constInitializer } from "../../core/scope.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * `Promise.all` (or allSettled/race/any) over `collection.map(asyncFn)` with no
 * concurrency limit. This opens one connection *per element* simultaneously. On
 * a caller-supplied collection it is a self-inflicted DoS — socket exhaustion,
 * pool starvation, or an upstream rate-limit ban.
 *
 * ❌ await Promise.all(restaurants.map((r) => fetch(`.../${r.id}`)));
 * ✅ const limit = pLimit(5);
 *    await Promise.all(restaurants.map((r) => limit(() => fetch(`.../${r.id}`))));
 * ✅ await Promise.all([fetchA(), fetchB()]);  // literal, known-small
 * ✅ for (const batch of chunk(ids, 50)) await Promise.all(batch.map(load));
 * ✅ const page = await db.order.findMany({ take: 50 }); await Promise.all(page.map(load));
 * ✅ await Promise.all(ids.map((id) => decryptToken(id)));  // in-process, opens nothing
 * ✅ await Promise.all(files.map(async (file) => await import(file)));  // the program's own modules
 * ✅ await Promise.all(keys.map((key) => getSignedUrl(s3, get(key))));  // signing is local too
 *
 * A helper written elsewhere in the project is read before it is blamed: an `async`
 * function that only builds a string opens nothing (`refute`, `core/local-work.ts`).
 */

const COMBINATORS = new Set(["Promise.all", "Promise.allSettled", "Promise.race", "Promise.any"]);
const LIMITER_RE = /(limit|semaphore|throttle|pqueue|pmap|pall|bottleneck|maplimit)/i;

const usesConcurrencyLimiter = (mapper: AstNode): boolean =>
  findDescendant(mapper, (n) => {
    if (n.type !== "CallExpression") return false;
    const name = getCalleeName(n) ?? getMethodName(n) ?? "";
    return LIMITER_RE.test(name);
  }) !== null;

/** One slice of a larger list — mapping it IS the concurrency limit. */
const BATCH_NAME_RE = /^(?:batch|chunk|slice)$|(?:Batch|Chunk|Slice)$/;

const GROWING_METHODS = new Set(["push", "unshift", "splice"]);

/** `for (let i = 0; i < 10; i++)`, or up to a `const CODES = 10`: a count the code fixes. */
const countsToConstant = (loop: AstNode, ctx: DiagnosticContext): boolean => {
  const { test, update } = loop;
  if (loop.type !== "ForStatement" || test?.type !== "BinaryExpression" || (test.operator !== "<" && test.operator !== "<=")) return false;
  if (update?.type !== "UpdateExpression" || update.operator !== "++") return false;
  const right = test.right as AstNode;
  const limit = right.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(right)) : right;
  return limit?.type === "Literal" && typeof limit.value === "number" && limit.value <= 100;
};

/** `for (let i = 0; i < 10; i++) codes.push(code());` beside the array itself: at most ten. */
const pushesFixedCount = (push: AstNode, list: AstNode, ctx: DiagnosticContext): boolean => {
  if (getMethodName(push) !== "push" || (push.arguments as AstNode[]).some((a) => a.type === "SpreadElement")) return false;
  const block = list.parent?.parent?.parent as AstNode | null | undefined; // declarator, declaration, block
  for (let n = push.parent as AstNode | null | undefined; n; n = n.parent as AstNode | null | undefined) {
    if (n === block) return true;
    if (isFunctionLike(n) || (/^(?:For|While|DoWhile)/.test(n.type) && !countsToConstant(n, ctx))) return false;
  }
  return false;
};

/** `const jobs = []; for (…) jobs.push(…)` — the literal says nothing about the final size. */
const growsLater = (id: AstNode, ctx: DiagnosticContext): boolean => {
  const list = ctx.scope.resolveIdentifier(id)?.declNode;
  return (
    findDescendant(
      ctx.program,
      (n) =>
        n.type === "CallExpression" &&
        GROWING_METHODS.has(getMethodName(n) ?? "") &&
        n.callee?.object?.type === "Identifier" &&
        n.callee.object.name === id.name &&
        !(list && pushesFixedCount(n, list, ctx)),
    ) !== null
  );
};

const PAGE_SIZE_KEYS = new Set(["take", "limit", "pageSize", "perPage", "$limit"]);

const hasPageSizeOption = (options: AstNode | null | undefined): boolean =>
  options?.type === "ObjectExpression" &&
  (options.properties as AstNode[]).some(
    (p) =>
      p.type === "Property" &&
      !p.computed &&
      PAGE_SIZE_KEYS.has(String(p.key?.name ?? p.key?.value)) &&
      !(p.value?.type === "Identifier" && p.value.name === "undefined"),
  );

/** One page of rows: `.find(q).limit(n)`, `findMany({ take })`, `aggregate([…, { $limit }])`. */
const isPageOfRows = (raw: AstNode | null | undefined): boolean => {
  for (let n = unwrapChain(raw); n; ) {
    if (n.type === "AwaitExpression") n = unwrapChain(n.argument);
    else if (n.type === "TSAsExpression" || n.type === "ParenthesizedExpression" || n.type === "TSNonNullExpression") n = unwrapChain(n.expression);
    else if (n.type === "MemberExpression") n = unwrapChain(n.object);
    else if (n.type === "CallExpression") {
      const args = (n.arguments as AstNode[]) ?? [];
      if (getMethodName(n) === "limit" && args.length === 1) return true;
      if (args.some((a) => hasPageSizeOption(a) || (a.type === "ArrayExpression" && (a.elements as AstNode[]).some(hasPageSizeOption)))) return true;
      n = n.callee?.type === "MemberExpression" ? unwrapChain(n.callee) : null;
    } else return false;
  }
  return false;
};

/** What a `const` holds, including one element of `const [total, rows] = await Promise.all([…])`. */
const heldValue = (id: AstNode, ctx: DiagnosticContext): AstNode | null => {
  const binding = ctx.scope.resolveIdentifier(id);
  const whole = constInitializer(binding);
  if (whole || binding?.kind !== "const") return whole;
  const pattern = binding.declNode.parent as AstNode | null | undefined;
  const call = binding.initNode?.type === "AwaitExpression" ? (binding.initNode.argument as AstNode) : null;
  if (pattern?.type !== "ArrayPattern" || pattern.parent?.type !== "VariableDeclarator") return null;
  if (call?.type !== "CallExpression" || getCalleeName(call) !== "Promise.all") return null;
  const list = (call.arguments as AstNode[])[0];
  if (list?.type !== "ArrayExpression" || (list.elements as AstNode[]).some((e) => e?.type === "SpreadElement")) return null;
  return (list.elements as AstNode[])[(pattern.elements as (AstNode | null)[]).indexOf(binding.declNode)] ?? null;
};

/** Is the collection's size fixed by the code rather than by the data? */
const isBoundedCollection = (raw: AstNode | null | undefined, ctx: DiagnosticContext, hops: number): boolean => {
  const node = unwrapChain(raw);
  if (!node) return false;
  if (node.type === "TSAsExpression" || node.type === "ParenthesizedExpression") return isBoundedCollection(node.expression, ctx, hops);
  // `(rows ?? [])`, `Array.isArray(xs) ? xs : []`: as bounded as its largest branch.
  if (node.type === "LogicalExpression") return isBoundedCollection(node.left, ctx, hops) && isBoundedCollection(node.right, ctx, hops);
  if (node.type === "ConditionalExpression") return isBoundedCollection(node.consequent, ctx, hops) && isBoundedCollection(node.alternate, ctx, hops);
  if (isPageOfRows(node)) return true;
  if (node.type === "ArrayExpression") return !(node.elements as Array<AstNode | null>).some((e) => e?.type === "SpreadElement");
  if (node.type === "Identifier") {
    if (BATCH_NAME_RE.test(node.name)) return true;
    const init = hops > 0 ? heldValue(node, ctx) : null;
    return init !== null && isBoundedCollection(init, ctx, hops - 1) && !growsLater(node, ctx);
  }
  if (node.type !== "CallExpression" || node.callee?.type !== "MemberExpression") return false;
  const args = (node.arguments as AstNode[]) ?? [];
  const method = getMethodName(node);
  // `.slice(0, n)` and `.slice(i, i + n)` both cap the length; `.slice(n)` does not.
  if (method === "slice") return args.length === 2;
  if (method === "splice") return args.length >= 2;
  if (method === "filter" || method === "sort" || method === "reverse") return isBoundedCollection(node.callee.object, ctx, hops);
  if (/^Object\.(?:keys|values|entries)$/.test(getCalleeName(node) ?? "")) {
    const init = args[0]?.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(args[0])) : args[0];
    return init?.type === "ObjectExpression" && !(init.properties as AstNode[]).some((p) => p.type === "SpreadElement");
  }
  return false;
};

/** Is this call finished before the next line runs, or at least without leaving the process? */
type IsLocal = (call: AstNode | null | undefined) => boolean;

/** Could this expression be a promise for outside work — a call, a construction, or a choice between them? */
const mayBePromise = (raw: AstNode | null | undefined, isLocal: IsLocal): boolean => {
  const node = unwrapChain(raw);
  if (!node) return false;
  switch (node.type) {
    case "CallExpression":
      return !isLocal(node);
    case "AwaitExpression":
      return node.argument?.type !== "ImportExpression" && !isLocal(node.argument);
    case "NewExpression":
      return true;
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return mayBePromise(node.expression, isLocal);
    case "ConditionalExpression":
      return mayBePromise(node.consequent, isLocal) || mayBePromise(node.alternate, isLocal);
    case "LogicalExpression":
      return mayBePromise(node.left, isLocal) || mayBePromise(node.right, isLocal);
    default:
      return false;
  }
};

/**
 * Does each element start asynchronous work? An `async` mapper that awaits, or
 * any mapper that returns a call or makes one as a statement. `rows.map((r) => { totals[r.id] = sum(r); })`
 * and `users.map(async (u) => ({ id: u.id }))` both call things, and settle
 * every element synchronously — there is nothing in flight to bound.
 */
const producesWork = (mapper: AstNode, isLocal: IsLocal): boolean => {
  const body = (mapper.body ?? mapper) as AstNode;
  const awaits = collectDescendants(body, (n) => n.type === "AwaitExpression" || (n.type === "ForOfStatement" && n.await === true), isFunctionLike, true);
  if (mapper.async && awaits.some((n) => n.type === "ForOfStatement" || (n.argument?.type !== "ImportExpression" && !isLocal(n.argument)))) return true;
  if (body.type !== "BlockStatement") return mayBePromise(body, isLocal);
  // A call made as a statement is started and not waited for — `sendWebhook(s);`
  // still opens one request per element, so it counts as work too.
  return collectDescendants(
    body,
    (n) => (n.type === "ReturnStatement" || n.type === "ExpressionStatement") && mayBePromise(n.argument ?? n.expression, isLocal),
    isFunctionLike,
  ).length > 0;
};

/** `Promise.all(xs.map(fn))` → the `.map` call. */
const mappedCollection = (node: AstNode): AstNode | null => {
  const callee = getCalleeName(node);
  if (!callee || !COMBINATORS.has(callee)) return null;
  const arg0 = (node.arguments as AstNode[])[0];
  return arg0?.type === "CallExpression" && getMethodName(arg0) === "map" ? arg0 : null;
};

export const noUnboundedPromiseAll = defineDiagnostic({
  id: "no-unbounded-promise-all",
  title: "Unbounded Promise.all over a mapped collection",
  severity: "warn",
  category: "Reliability",
  tags: ["async", "concurrency", "network"],
  recommendation:
    "Bound the fan-out instead of removing the parallelism: wrap each task with a concurrency limiter (`p-limit`), e.g. `collection.map((x) => limit(() => work(x)))`, so at most N run at once.",
  // `rows.map((r) => this.imageUrl(r.key))`, where `imageUrl` is an `async` method of a
  // parent class that joins two strings: nothing leaves the process.
  refute: (node, { module, settles }) => {
    const isLocal: IsLocal = (raw) => {
      const call = unwrapChain(raw);
      if (call?.type !== "CallExpression") return false;
      const mapper = (mappedCollection(call)?.arguments as AstNode[] | undefined)?.[0];
      return isFunctionLike(mapper) ? !producesWork(mapper!, isLocal) : settles(call, module);
    };
    return isLocal(node);
  },
  create: (ctx) => ({
    CallExpression: (node) => {
      const arg0 = mappedCollection(node);
      if (!arg0) return;

      const mapCallee = unwrapChain(arg0.callee);
      if (!mapCallee || mapCallee.type !== "MemberExpression") return;
      const collection = mapCallee.object as AstNode;
      // A literal array, a capped slice or one batch of a chunked list is known-small.
      if (collection.type === "ArrayExpression" || isBoundedCollection(collection, ctx, 2)) return;

      const mapper = (arg0.arguments as AstNode[])[0];
      if (!isFunctionLike(mapper)) return;

      if (!producesWork(mapper, isLocalCall)) return;

      if (usesConcurrencyLimiter(mapper)) return;

      ctx.report(
        node,
        "`Promise.all` over a mapped collection opens one operation per element with no concurrency limit — an unbounded fan-out on caller-sized input.",
      );
    },
  }),
});
