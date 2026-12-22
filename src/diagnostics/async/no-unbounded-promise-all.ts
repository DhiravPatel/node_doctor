import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getCalleeName, getMethodName, getReceiverName, isFunctionLike, unwrapChain } from "../../core/ast.ts";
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
 * ✅ await Promise.all(keys.map((key) => getSignedUrl(s3, get(key))));  // signing is local too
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

/** `const jobs = []; for (…) jobs.push(…)` — the literal says nothing about the final size. */
const growsLater = (name: string, ctx: DiagnosticContext): boolean =>
  findDescendant(
    ctx.program,
    (n) =>
      n.type === "CallExpression" &&
      GROWING_METHODS.has(getMethodName(n) ?? "") &&
      n.callee?.object?.type === "Identifier" &&
      n.callee.object.name === name,
  ) !== null;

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
    return init !== null && isBoundedCollection(init, ctx, hops - 1) && !growsLater(node.name, ctx);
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

/**
 * `decryptToken(id)`, `auth.encrypt_refresh_token(x)`: cipher work in this
 * process, usually behind an `async` that never awaits. Measured: 29 sites, and
 * each helper was a plain `createCipheriv`. A KMS or vault client is a request.
 */
const LOCAL_CIPHER_RE = /^(?:en|de)crypt(?=[A-Z_]|$)/;
const REMOTE_CIPHER_RE = /kms|vault|client/i;

const isLocalCipherCall = (raw: AstNode | null | undefined): boolean => {
  const call = unwrapChain(raw);
  if (call?.type !== "CallExpression") return false;
  const name = getMethodName(call) ?? getCalleeName(call) ?? "";
  return LOCAL_CIPHER_RE.test(name) && !REMOTE_CIPHER_RE.test(`${getReceiverName(call) ?? ""} ${name}`);
};

/**
 * `getSignedUrl(client, command)`, `s3.generatePresignedGetUrl(key)`: the AWS SDK
 * signs a URL with HMAC in this process; the request happens when somebody opens
 * it. Only the bare SDK function and "presigned" names: `createSignedUrl` is an
 * HTTP call in Supabase, and `file.getSignedUrl()` can be one in Google Cloud.
 */
const PRESIGN_RE = /^(?:get|generate|create|build|make)[A-Za-z]*Presigned[A-Za-z]*Url$/;

const isLocalPresign = (raw: AstNode | null | undefined): boolean => {
  const call = unwrapChain(raw);
  if (call?.type !== "CallExpression") return false;
  if (call.callee?.type === "Identifier" && call.callee.name === "getSignedUrl") return true;
  return PRESIGN_RE.test(getMethodName(call) ?? getCalleeName(call) ?? "");
};

const isLocalWork = (raw: AstNode | null | undefined): boolean => isLocalCipherCall(raw) || isLocalPresign(raw);

/** Could this expression be a promise — a call, a construction, or a choice between them? */
const mayBePromise = (raw: AstNode | null | undefined): boolean => {
  const node = unwrapChain(raw);
  if (!node) return false;
  switch (node.type) {
    case "CallExpression":
      return !isLocalWork(node);
    case "AwaitExpression":
      return !isLocalWork(node.argument);
    case "NewExpression":
      return true;
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return mayBePromise(node.expression);
    case "ConditionalExpression":
      return mayBePromise(node.consequent) || mayBePromise(node.alternate);
    case "LogicalExpression":
      return mayBePromise(node.left) || mayBePromise(node.right);
    default:
      return false;
  }
};

/**
 * Does each element start asynchronous work? An \`async\` mapper that awaits, or
 * any mapper that returns a call or makes one as a statement. \`rows.map((r) => { totals[r.id] = sum(r); })\`
 * and \`users.map(async (u) => ({ id: u.id }))\` both call things, and settle
 * every element synchronously — there is nothing in flight to bound.
 */
const producesWork = (mapper: AstNode): boolean => {
  const body = (mapper.body ?? mapper) as AstNode;
  const awaits = collectDescendants(body, (n) => n.type === "AwaitExpression" || (n.type === "ForOfStatement" && n.await === true), isFunctionLike, true);
  if (mapper.async && awaits.some((n) => n.type === "ForOfStatement" || !isLocalWork(n.argument))) return true;
  if (body.type !== "BlockStatement") return mayBePromise(body);
  // A call made as a statement is started and not waited for — \`sendWebhook(s);\`
  // still opens one request per element, so it counts as work too.
  return collectDescendants(
    body,
    (n) => (n.type === "ReturnStatement" || n.type === "ExpressionStatement") && mayBePromise(n.argument ?? n.expression),
    isFunctionLike,
  ).length > 0;
};

export const noUnboundedPromiseAll = defineDiagnostic({
  id: "no-unbounded-promise-all",
  title: "Unbounded Promise.all over a mapped collection",
  severity: "warn",
  category: "Reliability",
  tags: ["async", "concurrency", "network"],
  recommendation:
    "Bound the fan-out instead of removing the parallelism: wrap each task with a concurrency limiter (`p-limit`), e.g. `collection.map((x) => limit(() => work(x)))`, so at most N run at once.",
  create: (ctx) => ({
    CallExpression: (node) => {
      const callee = getCalleeName(node);
      if (!callee || !COMBINATORS.has(callee)) return;

      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0 || arg0.type !== "CallExpression" || getMethodName(arg0) !== "map") return;

      const mapCallee = unwrapChain(arg0.callee);
      if (!mapCallee || mapCallee.type !== "MemberExpression") return;
      const collection = mapCallee.object as AstNode;
      // A literal array, a capped slice or one batch of a chunked list is known-small.
      if (collection.type === "ArrayExpression" || isBoundedCollection(collection, ctx, 2)) return;

      const mapper = (arg0.arguments as AstNode[])[0];
      if (!isFunctionLike(mapper)) return;

      if (!producesWork(mapper)) return;

      if (usesConcurrencyLimiter(mapper)) return;

      ctx.report(
        node,
        "`Promise.all` over a mapped collection opens one operation per element with no concurrency limit — an unbounded fan-out on caller-sized input.",
      );
    },
  }),
});
