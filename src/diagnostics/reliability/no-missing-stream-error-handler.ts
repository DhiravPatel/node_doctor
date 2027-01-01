import { defineDiagnostic } from "../../core/types.ts";
import type { Binding } from "../../core/scope.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findAncestor, findEnclosingFunction, getCalleeName, getMethodName, getStaticStringValue, unwrapChain } from "../../core/ast.ts";
import { bare, isAxiosStream } from "../../core/axios-calls.ts";
import { constInitializer } from "../../core/scope.ts";
import { requiredPath } from "../../core/value-resolver.ts";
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
 *
 * ## A download that breaks off
 *
 * ❌ new Promise((resolve, reject) => { https.get(url, (response) => {
 *      response.pipe(file); file.on("finish", resolve); file.on("error", reject); }); });
 *
 * Every handler here is on the file. Measured on Node 22: when the server drops the
 * connection halfway, the file gets neither an error nor `finish`, nothing crashes, and
 * the promise is still pending seconds later. It has its own text, since the usual one
 * promises a crash. Reported only when a promise waits for the file to finish and nothing
 * else could end the wait: no listener on the response, no timer, no call it is handed to.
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

const isListener = (n: AstNode, events: RegExp): boolean =>
  n.type === "CallExpression" &&
  /^(?:on|once|addListener|prependListener)$/.test(getMethodName(n) ?? "") &&
  events.test(getStaticStringValue((n.arguments as AstNode[])[0]) ?? "");

const isHttpModule = (raw: AstNode | null | undefined, ctx: DiagnosticContext, hops = 6): boolean => {
  const n = bare(raw);
  // `var https = typeof https !== "undefined" ? https : require("https")` leads back to itself.
  if (hops === 0) return false;
  // `const client = url.startsWith("https") ? https : http`
  if (n?.type === "ConditionalExpression") return isHttpModule(n.consequent, ctx, hops - 1) && isHttpModule(n.alternate, ctx, hops - 1);
  const binding = n?.type === "Identifier" ? ctx.scope.resolveIdentifier(n) : null;
  if (binding?.kind === "import") return /^(?:node:)?https?$/.test(String(binding.initNode?.source?.value));
  if (binding) return binding.initNode !== null && binding.initNode !== n && isHttpModule(binding.initNode, ctx, hops - 1);
  return /^(?:node:)?https?$/.test(requiredPath(n) ?? "");
};

/** The variable that holds a response still arriving, or the one with it in `.data`: `https.get(url, (res) => …)`, `await axios(…)`. */
const downloadBinding = (source: AstNode | null, ctx: DiagnosticContext): Binding | null => {
  let n = bare(source);
  const alias = n?.type === "Identifier" ? bare(constInitializer(ctx.scope.resolveIdentifier(n))) : null;
  if (alias?.type === "MemberExpression") n = alias; // `const body = response.data`
  if (n?.type === "MemberExpression") {
    const holder = getMethodName(n) === "data" ? bare(n.object) : null;
    const binding = holder?.type === "Identifier" ? ctx.scope.resolveIdentifier(holder) : null;
    return binding && isAxiosStream(binding.initNode, ctx) ? binding : null;
  }
  const binding = n?.type === "Identifier" ? ctx.scope.resolveIdentifier(n) : null;
  if (!binding) return null;
  if (binding.kind !== "param") return isAxiosStream(binding.initNode, ctx) ? binding : null; // `const { data } = await axios(…)`
  const callback = binding.declNode.parent as AstNode;
  const call = callback.parent as AstNode | undefined;
  if (call?.type !== "CallExpression" || callback.params?.[0] !== binding.declNode || !(call.arguments as AstNode[]).includes(callback)) return null;
  const callee = unwrapChain(call.callee as AstNode);
  return callee?.type === "MemberExpression" && /^(?:get|request)$/.test(getMethodName(callee) ?? "") && isHttpModule(callee.object, ctx) ? binding : null;
};

/** Every mention of a variable, in the function that declares it. */
const usesOf = (binding: Binding, ctx: DiagnosticContext): AstNode[] =>
  collectDescendants(
    findEnclosingFunction(binding.declNode) ?? ctx.program,
    (n) => n.type === "Identifier" && n.name === binding.name && n !== binding.declNode && ctx.scope.resolveIdentifier(n) === binding,
  );

/**
 * `const body = req.pipe(createGunzip()); await getRawBody(body)`: a request that breaks
 * off does not crash the process when nobody listens, and the stream it goes into is in
 * the hands of a function that reads it, which has to listen to know when it ends.
 */
const isReadElsewhere = (pipe: AstNode, source: AstNode | null, ctx: DiagnosticContext): boolean => {
  const from = bare(source);
  const name = from?.type === "Identifier" ? from.name : from?.type === "MemberExpression" ? getMethodName(from) : null;
  if (name !== "req" && name !== "request") return false;
  const holder = pipe.parent?.type === "VariableDeclarator" ? pipe.parent.id : pipe.parent?.type === "AssignmentExpression" && pipe.parent.right === pipe ? pipe.parent.left : null;
  const binding = holder?.type === "Identifier" ? ctx.scope.resolveIdentifier(holder) : null;
  return !!binding && usesOf(binding, ctx).some((use) => use.parent?.type === "CallExpression" && use.parent.callee !== use && !/^console\./.test(getCalleeName(use.parent) ?? ""));
};

/** What tells a program that a response broke off, or shows that it checks. */
const NOTICES_END = /^(?:complete|aborted|destroyed|closed|errored|readableEnded|setTimeout|destroy)$/;

/** Does a promise wait for this file to finish, with nothing to tell it that the download broke off? */
const waitsForLostDownload = (source: AstNode | null, dest: AstNode, ctx: DiagnosticContext): boolean => {
  const download = downloadBinding(source, ctx);
  const file = dest.type === "Identifier" ? ctx.scope.resolveIdentifier(dest) : null;
  if (!download || !file || getMethodName(unwrapChain(file.initNode)) !== "createWriteStream") return false;

  const finish = usesOf(file, ctx).find((use) => use.parent?.type === "MemberExpression" && isListener(use.parent.parent as AstNode, /^(?:finish|close)$/));
  const promise = finish && findAncestor(finish, (n) => n.type === "NewExpression" && getCalleeName(n) === "Promise");
  if (!promise) return false;

  // The response, or an alias of it, with a listener or in the hands of another function.
  const watched = (binding: Binding, hops: number): boolean =>
    usesOf(binding, ctx).some((use) => {
      let at = use;
      while (at.parent?.type === "MemberExpression" && at.parent.object === at) {
        if (NOTICES_END.test(getMethodName(at.parent) ?? "")) return true;
        at = at.parent;
        if (at.parent && isListener(at.parent, /^(?:error|aborted|close)$/)) return true;
      }
      const user = at.parent as AstNode;
      if (user.type === "VariableDeclarator" && user.init === at && user.id?.type === "Identifier") {
        const alias = ctx.scope.resolveIdentifier(user.id);
        return hops > 0 && !!alias && watched(alias, hops - 1);
      }
      if (user.type === "CallExpression" && user.callee !== at) return !/^(?:console\.|JSON\.)/.test(getCalleeName(user) ?? "");
      return user.type === "SpreadElement" || user.type === "Property" || user.type === "ReturnStatement";
    });
  if (watched(download, 2)) return false;

  // A timer near the promise, or a limit on the request itself, may end the wait.
  const request = download.kind === "param" ? (download.declNode.parent!.parent as AstNode) : download.initNode!;
  const isTimer = (n: AstNode): boolean =>
    (n.type === "CallExpression" && /^(?:setTimeout|finished|pipeline)$/.test(getMethodName(n) ?? "")) || isListener(n, /^timeout$/);
  const isLimit = (n: AstNode): boolean => n.type === "Property" && /^(?:timeout|signal|cancelToken)$/.test(String(n.key?.name ?? n.key?.value));
  return (
    ![promise, findEnclosingFunction(download.declNode)].some((n) => n && findDescendant(n, isTimer) !== null) &&
    findDescendant(request, isLimit, (n) => n === download.declNode.parent) === null
  );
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
        if (guarded && !isUnheardFileStream(source, ctx)) {
          if (!waitsForLostDownload(source, dest!, ctx)) return;
          ctx.report(
            node,
            "`.pipe()` does not tell the file that the download broke off. If the connection is cut halfway, neither `finish` nor an error reaches the file, so this promise never settles and half a file stays on disk.",
            { recommendation: "Use `await pipeline(response, file)` from `node:stream/promises`: it rejects when either side fails and closes the other. Or reject on the response's own `error` and `aborted` events too." },
          );
          return;
        }
        if (isReadElsewhere(node, source, ctx)) return;

        ctx.report(
          node,
          "`.pipe()` does not forward stream errors — an `'error'` with no handler becomes an uncaughtException and crashes the process. Use `stream.pipeline(...)` or attach `.on('error', ...)`.",
        );
      },
    };
  },
});
