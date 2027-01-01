import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findEnclosingFunction, getCalleeName, getMethodName, getObjectProperty, getStaticStringValue, isFunctionLike } from "../../core/ast.ts";
import { axiosCall, axiosLimitsOf, axiosUrl, isClientLimitedLater, isLimitedBySibling, isTimedByCaller } from "../../core/axios-calls.ts";
import { constInitializer } from "../../core/scope.ts";
import { requiredPath } from "../../core/value-resolver.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * An outbound `fetch` or axios call with no `signal` / timeout. Node's built-in `fetch` waits
 * five minutes for a server that accepts the socket and then never answers.
 * Measured on Node 22.21 against a TCP server that reads and never writes: the
 * call rejected after 301 s with `UND_ERR_HEADERS_TIMEOUT`, undici's default.
 * Each stalled call holds its request slot, its pooled connection, and whatever
 * the caller is waiting on for that long, so one slow upstream backs up the pool.
 *
 * ❌ const res = await fetch("https://partner.api/sync");
 * ✅ const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
 *
 * Also silent for a root-relative URL (`fetch("/api/x")`): Node's `fetch` throws on
 * one, so the call can only ever run in a browser.
 *
 * Also silent when `fetch` is the file's own function (`const fetch = async (id) => load(id)`),
 * unless it only passes its arguments on, as the usual node-fetch shim does.
 *
 * Also silent for `fetch(...args)`: the options, and any signal, are in `args`.
 *
 * Stays silent when a `signal` is present, or the options are spread/variable
 * (unanalyzable without types — we stay quiet rather than guess). Options spread
 * from a parameter are judged only when every caller is in this file, and a
 * `const options = { … }` only when nothing else can add a signal to it.
 *
 * ## axios
 *
 * axios is worse: its `timeout` is 0, which is no limit at all. Measured on Node 22
 * against the same kind of server: still pending when the test ended.
 *
 * ❌ await axios.post(url, body, { headers });
 * ❌ const api = axios.create({ baseURL });          // reported once, here
 * ✅ await axios.post(url, body, { headers, timeout: 5_000 });
 * ✅ axios.defaults.timeout = 5_000;                 // in any file of the project
 * ✅ axios.interceptors.request.use((c) => { c.timeout ??= 5_000; return c; });
 * ✅ timeout: 0                                      // written down, so somebody chose it
 * ✅ await Promise.race([axios.get(url), after(5_000)]);
 *
 * A file that leaves out the limit usually does so everywhere: one project had about
 * 160 such calls in 37 files. So the first call of a file is reported, with the number
 * of others. A config that cannot be read is not judged, and neither is a script.
 */
/** `"/api/users"` or `` `/api/users/${id}` `` — not the protocol-relative `//host`. */
const isRootRelative = (url: AstNode | undefined): boolean => {
  const text =
    url?.type === "TemplateLiteral"
      ? ((url.quasis as AstNode[])[0]?.value as { cooked?: string } | undefined)?.cooked
      : getStaticStringValue(url);
  return typeof text === "string" && /^\/(?!\/)./.test(text);
};

/** The variable, function or private member a function is reached through, unless other files can reach it. */
const fileLocalName = (fn: AstNode): string | null => {
  const holder = fn.type === "FunctionDeclaration" ? fn : (fn.parent as AstNode | undefined);
  if (holder?.type === "FunctionDeclaration" || holder?.type === "VariableDeclarator") {
    const statement = holder.type === "FunctionDeclaration" ? holder : (holder.parent as AstNode | undefined);
    return String(statement?.parent?.type).startsWith("Export") ? null : (holder.id?.name ?? null);
  }
  if (holder?.type !== "PropertyDefinition" && holder?.type !== "MethodDefinition") return null;
  return holder.accessibility === "private" || holder.key?.type === "PrivateIdentifier" ? (holder.key?.name ?? null) : null;
};

/**
 * `const request = (url, options) => fetch(url, { ...options })`, private to this
 * file, only ever called, in a file that never says `signal`: every caller is here
 * and none passes one. An exported wrapper has callers this rule cannot see.
 */
const callersPassNoSignal = (value: AstNode, ctx: DiagnosticContext): boolean => {
  const binding = value.type === "Identifier" ? ctx.scope.resolveIdentifier(value) : null;
  if (binding?.kind !== "param") return false;
  const fn = findEnclosingFunction(binding.declNode);
  const name = fn && fileLocalName(fn);
  if (!name || /\b(?:signal|timeout)\b/i.test(ctx.sourceText)) return false;
  return (
    findDescendant(ctx.program, (n) => {
      if ((n.type !== "Identifier" && n.type !== "PrivateIdentifier") || n.name !== name) return false;
      const parent = n.parent as AstNode;
      if (parent === fn || parent.id === n || parent.key === n) return parent.type === "Property"; // its declaration
      const callee = parent.type === "MemberExpression" && parent.property === n ? parent : n;
      return !(callee.parent?.type === "CallExpression" && callee.parent.callee === callee);
    }) === null
  );
};

/** Could this undici `dispatcher` have its own time limits? Only one built in this file is known not to. */
const dispatcherMayTimeOut = (raw: AstNode, ctx: DiagnosticContext): boolean => {
  const value = raw.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(raw)) : raw;
  if (value?.type !== "NewExpression") return true;
  return (value.arguments as AstNode[]).some((arg) =>
    arg.type === "ObjectExpression"
      ? (arg.properties as AstNode[]).some((p) => p.type !== "Property" || p.computed || /Timeout$/.test(String(p.key?.name ?? p.key?.value)))
      : getStaticStringValue(arg) === null && arg.type !== "TemplateLiteral",
  );
};

/** Could these options, or anything spread into them, bring a `signal` along? */
const mayCarrySignal = (value: AstNode | null | undefined, ctx: DiagnosticContext): boolean => {
  if (!value) return false;
  if (value.type === "ObjectExpression") {
    const dispatcher = getObjectProperty(value, "dispatcher")?.value as AstNode | undefined;
    if (dispatcher && dispatcherMayTimeOut(dispatcher, ctx)) return true;
    return (
      !!(getObjectProperty(value, "signal") || getObjectProperty(value, "timeout")) ||
      (value.properties as AstNode[]).some((p) => p.type === "SpreadElement" && mayCarrySignal(p.argument, ctx))
    );
  }
  if (value.type === "ConditionalExpression") return mayCarrySignal(value.consequent, ctx) || mayCarrySignal(value.alternate, ctx);
  if (value.type === "LogicalExpression") return mayCarrySignal(value.right, ctx) || (value.operator !== "&&" && mayCarrySignal(value.left, ctx));
  return value.type !== "Literal" && !callersPassNoSignal(value, ctx);
};

/**
 * `const options = { method: "POST" }`, every use of which is in sight: passed to a
 * `fetch`, read from, or given a plain property. Handed to anything else, it could
 * come back with a signal.
 */
const optionsLiteral = (opts: AstNode, ctx: DiagnosticContext): AstNode | null => {
  if (opts.type !== "Identifier") return null;
  const binding = ctx.scope.resolveIdentifier(opts);
  const init = constInitializer(binding);
  if (init?.type !== "ObjectExpression") return null;
  const uses = collectDescendants(ctx.program, (n) => n.type === "Identifier" && n.name === opts.name && n !== binding!.declNode);
  const contained = uses.every((use) => {
    const parent = use.parent as AstNode;
    if (parent.type === "CallExpression") return parent.callee !== use && getCalleeName(parent) === "fetch";
    if (parent.type !== "MemberExpression") return false;
    if (parent.property === use) return !parent.computed; // `other.options`, a different thing
    return !parent.computed && !/^(?:signal|timeout|dispatcher)$/.test(String(parent.property?.name));
  });
  return contained ? init : null;
};

/** `(...args) => import("node-fetch").then(({ default: f }) => f(...args))` is still the real thing. */
const passesArgumentsOn = (fn: AstNode): boolean => (fn.params as AstNode[]).some((p) => p.type === "RestElement");

/**
 * Is `fetch` here some other function of that name? The file's own, or a parameter
 * typed as a function that does not return a `Response`.
 */
const isAnotherFetch = (callee: AstNode, ctx: DiagnosticContext): boolean => {
  const binding = ctx.scope.resolveIdentifier(callee);
  if (!binding) return false;
  if (binding.kind === "param") {
    const type = binding.declNode.typeAnnotation?.typeAnnotation as AstNode | undefined;
    return type?.type === "TSFunctionType" && !/Response|\bany\b|\bunknown\b/.test(ctx.sourceText.slice(type.returnType?.start ?? type.start, type.end));
  }
  const holder = binding.declNode.parent as AstNode | null | undefined;
  const init = constInitializer(binding);
  const own =
    binding.kind === "function"
      ? [binding.declNode, holder].find((n) => isFunctionLike(n))
      : // `useCallback(async () => …, [])` returns the function it was given.
        init?.type === "CallExpression"
        ? (init.arguments as AstNode[])[0]
        : init;
  return isFunctionLike(own) && !passesArgumentsOn(own!);
};

/** `import fetch from "node-fetch"`, `const fetch = require("node-fetch")` */
const isNodeFetch = (callee: AstNode, ctx: DiagnosticContext): boolean => {
  const binding = ctx.scope.resolveIdentifier(callee);
  const from = binding?.kind === "import" ? (binding.declNode.parent?.source?.value ?? binding.initNode?.source?.value) : requiredPath(binding?.initNode ?? null);
  return from === "node-fetch";
};

/** Nobody waits on a script, and whoever started it can stop it. */
const SCRIPT_PATH = /(?:^|\/)(?:scripts?|commands)\//i;

const AXIOS_MESSAGE =
  "This axios call has no `timeout`, and axios sets none by default. If the other server accepts the connection and never answers, the call never settles, and whatever awaits it waits with it.";
const AXIOS_CLIENT_MESSAGE =
  "This axios client has no `timeout`, and axios sets none by default. A request made through it that sets none of its own never settles if the other server accepts the connection and never answers.";
const AXIOS_FIX =
  "Set a limit on the call, `axios.get(url, { timeout: 5_000 })` or `axios.post(url, body, { timeout: 5_000 })`, or one for the whole program at startup: `axios.defaults.timeout = 5_000`.";
const AXIOS_CLIENT_FIX = "Give the client a limit that every request inherits: `axios.create({ baseURL, timeout: 5_000 })`.";

/** `fetch(url, options).catch(() => {});` as a statement: nothing waits for it, and whatever becomes of it is dropped. */
const isForgotten = (call: AstNode): boolean => {
  const member = call.parent;
  const chained = member?.type === "MemberExpression" && member.object === call && member.property?.name === "catch" ? member.parent : null;
  const handler = chained?.type === "CallExpression" && chained.callee === member ? (chained.arguments as AstNode[])[0] : null;
  if (!isFunctionLike(handler) || handler!.body?.type !== "BlockStatement" || handler!.body.body.length > 0) return false;
  const by = chained!.parent;
  return by?.type === "ExpressionStatement" || (by?.type === "UnaryExpression" && by.operator === "void");
};

export const requireFetchTimeout = defineDiagnostic({
  id: "require-fetch-timeout",
  title: "Outbound request without a timeout or abort signal",
  severity: "warn",
  category: "Reliability",
  tags: ["async", "network"],
  recommendation:
    "Pass an abort signal: `fetch(url, { signal: AbortSignal.timeout(5_000) })` (Node 18+). Without it a stalled upstream pins a request slot, then a connection, then the whole pool.",
  // The limit for all of axios is usually set in another file.
  refute: (node, { module, graph }) => {
    if (getCalleeName(node) === "fetch") return false;
    const limits = axiosLimitsOf(graph);
    return limits.defaults || (getMethodName(node) === "create" ? limits.clients : limits.interceptor) || isLimitedBySibling(module.filePath, graph);
  },
  create: (ctx) => {
    const usesAxios = ctx.sourceText.includes("axios") && !SCRIPT_PATH.test(ctx.normalizedFilePath);
    const unlimited: AstNode[] = [];

    return {
      CallExpression: (node) => {
        const axios = usesAxios ? axiosCall(node, ctx) : null;
        if (axios?.unlimited) {
          if (axios.method !== "create") {
            const url = axiosUrl(node);
            if (!isRootRelative(url) && getStaticStringValue(url) !== "" && !isTimedByCaller(node)) unlimited.push(node);
          } else if (!isClientLimitedLater(node, ctx)) ctx.report(node, AXIOS_CLIENT_MESSAGE, { recommendation: AXIOS_CLIENT_FIX });
          return;
        }

        // Only bare, global `fetch(...)` — not `client.fetch(...)`.
        if (getCalleeName(node) !== "fetch") return;

        if (isRootRelative((node.arguments as AstNode[])[0]) || isAnotherFetch(node.callee as AstNode, ctx)) return;

        if ((node.arguments as AstNode[])[0]?.type === "SpreadElement" || isForgotten(node)) return;

        // node-fetch has no limit of its own, not even the one Node's own `fetch` has.
        const waits = isNodeFetch(node.callee as AstNode, ctx)
          ? "node-fetch sets no limit of its own, so a stalled upstream holds the request and its connection for as long as it likes."
          : "Node waits five minutes for a stalled upstream before it gives up, holding the request and its connection the whole time.";

        const opts = (node.arguments as AstNode[])[1];
        if (!opts) {
          ctx.report(
            node,
            `This \`fetch\` has no options and so no timeout. ${waits}`,
          );
          return;
        }
        // Only reason about an object literal; other options are opaque.
        const literal = opts.type === "ObjectExpression" ? opts : optionsLiteral(opts, ctx);
        if (!literal || mayCarrySignal(literal, ctx)) return;

        ctx.report(
          node,
          `This \`fetch\` passes options but no \`signal\`. ${waits}`,
        );
      },

      "Program:exit": () => {
        const first = unlimited.sort((a, b) => a.start - b.start)[0];
        if (!first) return;
        // Reported on the name `axios`, which reads the same in every call, so that
        // fixing the first call does not make the second look like a new finding.
        let name = first.callee as AstNode;
        while (name.type === "MemberExpression") name = name.object as AstNode;
        const others = unlimited.length - 1;
        const more = others === 0 ? "" : ` ${others} more axios ${others === 1 ? "call" : "calls"} in this file ${others === 1 ? "has" : "have"} none either.`;
        ctx.report(name, AXIOS_MESSAGE, { recommendation: AXIOS_FIX, message: AXIOS_MESSAGE + more });
      },
    };
  },
});
