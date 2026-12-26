import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getCalleeName, getMethodName, getStaticStringValue, findEnclosingFunction, unwrapChain } from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * `a.pipe(b)` with no error handler anywhere near it. `.pipe()` does NOT forward
 * errors: if the source or destination emits `'error'` and nothing is listening,
 * the error becomes an `uncaughtException` and crashes the whole process (taking
 * every other in-flight request with it). `stream.pipeline(...)` forwards errors
 * to a single callback and cleans up dangling streams; a bare `.pipe()` needs an
 * explicit `.on('error', ...)` on each stream.
 *
 * `.pipe` is also how Zod refines a schema, LangChain composes a chain and RxJS
 * applies operators, and none of those is a stream. So one end of the pipe has to
 * look like a Node stream before anything is reported.
 *
 * ❌ fs.createReadStream(path).pipe(res);
 * ❌ fs.createReadStream(path).pipe(csv()).on("error", reject);  // listens to the parser only
 * ✅ pipeline(fs.createReadStream(path), res, (err) => { if (err) next(err); });
 * ✅ const rs = fs.createReadStream(path); rs.on("error", next); rs.pipe(res);
 */

// RxJS/Observable operator names — `obs.pipe(map(...))` is not a stream pipe.
const RXJS_OPERATORS = new Set([
  "map", "filter", "tap", "catchError", "switchMap", "mergeMap", "concatMap",
  "exhaustMap", "take", "takeUntil", "takeWhile", "skip", "debounceTime",
  "throttleTime", "distinctUntilChanged", "startWith", "scan", "reduce",
  "retry", "retryWhen", "finalize", "share", "shareReplay", "delay", "pluck",
  "first", "last", "mapTo", "withLatestFrom", "combineLatestWith", "mergeAll",
  "toArray", "bufferTime", "auditTime", "sampleTime",
]);

/** Names that hold a stream: `readStream`, `res`, `gzip`, `file`, `socket`. */
const STREAM_NAME_RE =
  /streams?$|[a-z]Socket$|^(?:req|request|res|resp|response|reply|raw|socket|sock|file|gzip|gunzip|zip|unzip|archive|tar|upload|download|proxy(?:req|res)?|stdin|stdout|stderr|passthrough|cipher|decipher|writer|readable|writable)_?$/i;
const STREAM_FACTORY_RE = /^create(?:Read|Write|Gzip|Gunzip|Deflate|Inflate|Brotli|Cipher|Decipher|Hash|Hmac)|stream/i;
const STREAM_CLASS_RE = /Stream$|^(?:Readable|Writable|Duplex|Transform|PassThrough|BusBoy)$/i;

const looksLikeStream = (raw: AstNode | null | undefined, ctx: DiagnosticContext, hops: number): boolean => {
  const node = unwrapChain(raw);
  if (!node) return false;
  if (node.type === "Identifier") {
    if (STREAM_NAME_RE.test(node.name)) return true;
    const init = hops > 0 ? constInitializer(ctx.scope.getBinding(node.name, node)) : null;
    return init !== null && looksLikeStream(init, ctx, hops - 1);
  }
  if (node.type === "MemberExpression") {
    return !node.computed && node.property?.type === "Identifier" && STREAM_NAME_RE.test(node.property.name);
  }
  if (node.type === "AwaitExpression") return looksLikeStream(node.argument, ctx, hops);
  if (node.type === "NewExpression") return STREAM_CLASS_RE.test((getCalleeName(node) ?? "").split(".").pop()!);
  if (node.type !== "CallExpression") return false;
  const method = getMethodName(node) ?? getCalleeName(node)?.split(".").pop() ?? "";
  if (STREAM_FACTORY_RE.test(method)) return true;
  const args = (node.arguments as AstNode[]) ?? [];
  const receiver = node.callee?.type === "MemberExpression" ? (node.callee.object as AstNode) : null;
  // `a.pipe(b)` evaluates to `b`, and `.on(…)` returns its own stream.
  if (method === "pipe") return looksLikeStream(args[0], ctx, hops) || looksLikeStream(receiver, ctx, hops);
  if (method === "on" || method === "once") return looksLikeStream(receiver, ctx, hops);
  // `request(url)` — the callee is itself named like a stream.
  return receiver === null && STREAM_NAME_RE.test(method);
};

/**
 * A file stream nothing can listen to: `createReadStream(p).pipe(…)`, or a `const`
 * whose one use is this `.pipe`. A handler nearby is then on some other stream, and
 * a missing file still crashes the process.
 */
const isUnheardFileStream = (raw: AstNode | null | undefined, ctx: DiagnosticContext): boolean => {
  let node = unwrapChain(raw);
  if (node?.type === "Identifier") {
    const { name } = node;
    const binding = ctx.scope.resolveIdentifier(node);
    const init = constInitializer(binding);
    const uses = init ? collectDescendants(ctx.program, (n) => n.type === "Identifier" && n.name === name && n !== binding!.declNode) : [];
    if (uses.length !== 1) return false;
    node = unwrapChain(init);
  }
  while (node?.type === "CallExpression") {
    const method = getMethodName(node) ?? getCalleeName(node);
    if (method === "createReadStream") return true;
    if ((method !== "on" && method !== "once") || getStaticStringValue((node.arguments as AstNode[])[0]) === "error") return false;
    node = unwrapChain(unwrapChain(node.callee as AstNode)?.object as AstNode | undefined);
  }
  return false;
};

export const noMissingStreamErrorHandler = defineDiagnostic({
  id: "no-missing-stream-error-handler",
  title: "Stream pipe without an error handler",
  severity: "warn",
  category: "Reliability",
  tags: ["lifecycle"],
  recommendation:
    "Use `stream.pipeline(src, dest, cb)` (it forwards errors and cleans up), or attach `.on('error', handler)` to both the source and destination stream.",
  create: (ctx) => {
    const isErrorHandler = (n: AstNode): boolean => {
      if (n.type !== "CallExpression") return false;
      const m = getMethodName(n);
      if (m !== "on" && m !== "once" && m !== "addListener") return false;
      return getStaticStringValue((n.arguments as AstNode[])?.[0]) === "error";
    };
    const isPipeline = (n: AstNode): boolean =>
      n.type === "CallExpression" && getMethodName(n) === "pipeline";

    return {
      CallExpression: (node) => {
        if (getMethodName(node) !== "pipe") return;

        // A stream pipe writes to exactly one destination per call. RxJS pipe
        // typically takes operator calls — exclude a single operator argument.
        const args = (node.arguments as AstNode[]) ?? [];
        if (args.length !== 1) return;
        const dest = args[0];
        if (dest?.type === "CallExpression") {
          const m = getMethodName(dest);
          if (m && RXJS_OPERATORS.has(m)) return; // RxJS observable, not a stream
        }

        const source = node.callee?.type === "MemberExpression" ? (node.callee.object as AstNode) : null;
        if (!looksLikeStream(source, ctx, 2) && !looksLikeStream(dest, ctx, 2)) return;

        // Search the enclosing function (or whole module) for a nearby error
        // handler or a pipeline() usage — either makes this safe.
        const scope = findEnclosingFunction(node) ?? ctx.program;
        const guarded = findDescendant(scope, (n) => isErrorHandler(n) || isPipeline(n));
        if (guarded && !isUnheardFileStream(source, ctx)) return;

        ctx.report(
          node,
          "`.pipe()` does not forward stream errors — an `'error'` with no handler becomes an uncaughtException and crashes the process. Use `stream.pipeline(...)` or attach `.on('error', ...)`.",
        );
      },
    };
  },
});
