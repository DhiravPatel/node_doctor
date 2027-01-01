import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import type { ScopeResolver } from "../../core/scope.ts";
import { constInitializer } from "../../core/scope.ts";
import { calleeSource } from "../../core/import-source.ts";
import { isDbReceiver } from "../../core/db-receiver.ts";
import { findAncestor, getMethodName, getReceiverName, isFunctionLike, rootObjectName, unwrapChain } from "../../core/ast.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";
import { isUnderEnvGuard } from "../api/context.ts";

/**
 * Sending a caught error's stack trace, or the raw error object, back in the HTTP
 * response. A stack trace gives away absolute paths, dependency versions and
 * internal structure.
 *
 * ❌ } catch (err) { res.status(500).send(err.stack); }
 * ❌ } catch (e) { res.json({ error: e }); }
 * ❌ } catch (e) { return response.internalServerError({ message: "failed", error: e }); }   // AdonisJS
 * ✅ } catch (err) { logger.error(err); res.status(500).json({ error: "Internal error" }); }
 *
 * What the raw error object gives away depends on who threw it. `JSON.stringify` turns
 * a plain `Error` into `{}`, a driver error into its own fields (`code`, `sql`,
 * `keyValue`), and an axios, got or superagent error into the request it came from.
 * Read in axios 1.16: `AxiosError.toJSON()` returns `config`, so the headers and the
 * body of the outgoing call, API keys and tokens included, go to whoever called us.
 * So it is an error when the `try` makes such a call, directly or through an inner
 * `catch` that throws the same error on, and a warning otherwise.
 *
 * An error given to a callback counts as well: `.catch((err) => res.send(err))` and
 * `readFile(path, (err) => …)`. In Express error middleware only the stack does.
 *
 * Silent, each because the object is not a raw error or is not sent whole:
 *  - `err.message`, `err.message ?? err`, `error.response?.data`;
 *  - a reply inside `if (err instanceof ZodError)`, or another class made to be shown;
 *  - what only development gets: `...(env.NODE_ENV === "development" ? { stack: err.stack } : {})`;
 *  - `catch ({ message }) { res.json({ message }) }`, which picks one field;
 *  - a `try` whose helper throws or rejects with an object literal (`reject({ status:
 *    false, message })`): that object was written to be sent. The helper is followed
 *    into another file once the project is known (`refute`). Not when the same `try`
 *    waits for the database, whose errors then take the same way.
 */

const RESPONSE_SINKS = new Set(["send", "json", "jsonp", "end", "write"]);
/** `NextResponse.json(…)` is how a Next.js route handler answers. */
const RESPONSE_RECEIVERS = new Set(["res", "response", "reply", "nextresponse"]);

/** AdonisJS names a method after each status that carries a body. */
const ADONIS_SINKS = new Set([
  "ok", "created", "accepted", "nonAuthoritativeInformation", "partialContent", "multipleChoices",
  "badRequest", "unauthorized", "paymentRequired", "forbidden", "notFound", "methodNotAllowed", "notAcceptable",
  "proxyAuthenticationRequired", "requestTimeout", "conflict", "gone", "lengthRequired", "preconditionFailed",
  "requestEntityTooLarge", "requestUriTooLong", "unsupportedMediaType", "requestedRangeNotSatisfiable",
  "expectationFailed", "unprocessableEntity", "tooManyRequests", "internalServerError", "notImplemented",
  "badGateway", "serviceUnavailable", "gatewayTimeout", "httpVersionNotSupported",
]);

/** `res`, or the `response` in `ctx.response.status(500).json(…)`: what the reply is sent through, in lower case. */
const replyObject = (call: AstNode): string | null => {
  for (let n = unwrapChain(call.callee as AstNode); n; ) {
    const name: unknown = n.type === "Identifier" ? n.name : n.type === "MemberExpression" && !n.computed ? n.property?.name : null;
    if (typeof name === "string" && RESPONSE_RECEIVERS.has(name.toLowerCase())) return name.toLowerCase();
    n = unwrapChain((n.type === "MemberExpression" ? n.object : n.type === "CallExpression" ? n.callee : null) as AstNode | null);
  }
  return null;
};

type ScopeContext = Pick<DiagnosticContext, "scope">;

const TS_WRAPPERS = new Set(["TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSTypeAssertion", "ParenthesizedExpression"]);

/** Look through `?.`, `as any` and `!`, which change nothing at run time. */
const bare = (node: AstNode | null | undefined): AstNode | null => {
  let n = unwrapChain(node);
  while (n && TS_WRAPPERS.has(n.type)) n = unwrapChain(n.expression as AstNode);
  return n;
};

/** The `catch (err)` this name was bound by. A destructured `catch ({ message })` holds a field, not the error. */
const catchClauseOf = (node: AstNode | null | undefined, scope: ScopeResolver): AstNode | null => {
  const id = bare(node);
  if (id?.type !== "Identifier") return null;
  const param = scope.resolveIdentifier(id)?.declNode;
  const clause = param?.parent;
  return clause?.type === "CatchClause" && clause.param === param ? clause : null;
};

/** `instanceof` one of these says little: a driver's error passes as well. */
const BROAD_ERROR_RE = /^(?:Error|AxiosError|HTTPError|RequestError|AggregateError)$|Database|Driver|Mongo|Mongoose|Prisma|Query|Sequelize|Sql/i;

/** Inside `if (err instanceof ZodError)`: the error is of a known class, made to be shown. */
const isKnownClass = (error: AstNode, clause: AstNode): boolean => {
  const narrows = (test: AstNode | null | undefined): boolean => {
    if (test?.type === "LogicalExpression" && test.operator === "&&") return narrows(test.left) || narrows(test.right);
    return test?.type === "BinaryExpression" && test.operator === "instanceof" && test.left?.name === error.name && !BROAD_ERROR_RE.test(String(test.right?.name ?? test.right?.property?.name ?? "Error"));
  };
  for (let from = error, at = error.parent; at && at !== clause; from = at, at = at.parent) {
    if ((at.type === "IfStatement" || at.type === "ConditionalExpression") && at.consequent === from && narrows(at.test)) return true;
  }
  return false;
};

/**
 * An error that arrives as an argument: `run().catch((err) => …)`, `readFile(path, (err) => …)`,
 * and Express's `(err, req, res, next)`. The function it is given to, or null.
 */
const errorCallbackOf = (node: AstNode | null | undefined, scope: ScopeResolver): AstNode | null => {
  const id = bare(node);
  const param = id?.type === "Identifier" ? scope.resolveIdentifier(id)?.declNode : null;
  const fn = param?.parent;
  if (!fn || !isFunctionLike(fn) || fn.params[0] !== param) return null;
  if (!/^_?(?:e|er|err|error|ex|exception)$/i.test(String(param!.name))) return null;
  const call = fn.parent;
  const isArgument = call?.type === "CallExpression" && (call.arguments as AstNode[]).includes(fn);
  return isArgument || (fn.params as AstNode[]).length === 4 ? fn : null;
};

/** `axios.get(url).catch((err) => …)`: the client whose failure this callback is given. */
const clientOfCallback = (fn: AstNode, ctx: ScopeContext): string | null => {
  if (getMethodName(fn.parent as AstNode) !== "catch") return null;
  for (const call of collectDescendants(fn.parent!.callee as AstNode, (n) => n.type === "CallExpression", isFunctionLike)) {
    const client = requestClient(call, ctx);
    if (client !== null) return client;
  }
  return null;
};

const HTTP_CLIENT_RE = /^(axios|got|superagent)(?:\/|$)/;
/** What makes a client of one's own out of one of them. */
const MAKES_CLIENT = new Set(["create", "extend", "agent"]);
const REQUEST_METHODS = new Set([
  "get", "post", "put", "patch", "delete", "del", "head", "options", "request", "postForm", "putForm", "patchForm",
]);

/** `axios` when this expression is `axios.create(…)`, whatever the import is called. */
const madeClient = (node: AstNode | null | undefined, ctx: ScopeContext): string | null => {
  const call = bare(node);
  if (call?.type !== "CallExpression" || !MAKES_CLIENT.has(getMethodName(call) ?? "")) return null;
  return HTTP_CLIENT_RE.exec(calleeSource(call, ctx) ?? "")?.[1] ?? null;
};

/** What each class gives its own fields: `http = axios.create()`, or `this.http = …` in the constructor. */
const fieldValues = new WeakMap<AstNode, Map<string, AstNode>>();

const fieldValue = (member: AstNode): AstNode | null => {
  const body = findAncestor(member, (n) => n.type === "ClassBody");
  const name = member.computed ? null : (member.property?.name as string | undefined);
  if (!body || !name) return null;
  let fields = fieldValues.get(body);
  if (!fields) {
    fieldValues.set(body, (fields = new Map()));
    for (const part of body.body as AstNode[]) {
      if (part.type === "PropertyDefinition" && part.value && part.key?.name) fields.set(part.key.name, part.value);
      if (part.type !== "MethodDefinition" || part.kind !== "constructor") continue;
      for (const set of collectDescendants(part, (n) => n.type === "AssignmentExpression")) {
        if (set.left?.type === "MemberExpression" && set.left.object?.type === "ThisExpression" && set.left.property?.name) fields.set(set.left.property.name, set.right);
      }
    }
  }
  return fields.get(name) ?? null;
};

/** The client library this call sends a request with, or null. */
const requestClient = (call: AstNode, ctx: ScopeContext): string | null => {
  const callee = unwrapChain(call.callee as AstNode);
  const on = callee?.type === "MemberExpression" ? unwrapChain(callee.object as AstNode) : callee;
  if (on !== callee && !REQUEST_METHODS.has(getMethodName(call) ?? "")) return null;
  if (on?.type === "MemberExpression" && on.object?.type === "ThisExpression") return madeClient(fieldValue(on), ctx);
  if (on?.type !== "Identifier") return null;
  const direct = HTTP_CLIENT_RE.exec(calleeSource(call, ctx) ?? "")?.[1];
  return direct ?? madeClient(constInitializer(ctx.scope.resolveIdentifier(on)), ctx);
};

/** Does this handler throw the very error it caught? A new error made from it holds no request. */
const throwsOn = (handler: AstNode, scope: ScopeResolver): boolean =>
  findDescendant(handler.body as AstNode, (n) => n.type === "ThrowStatement" && catchClauseOf(n.argument as AstNode, scope) === handler, isFunctionLike) !== null;

/** When this call fails, does its error arrive in the `catch` of `block`, unchanged? */
const failsInto = (call: AstNode, block: AstNode, scope: ScopeResolver): boolean => {
  let awaited = false;
  for (let from = call, at = call.parent; at; from = at, at = at.parent) {
    if (from === block) return true;
    switch (at.type) {
      case "AwaitExpression":
        awaited = true;
        break;
      case "MemberExpression": {
        const next = at.object === from && at.parent?.type === "CallExpression" ? at.property?.name : null;
        // `.catch(…)` and `.then(ok, failed)` deal with the failure themselves.
        if (!awaited && (next === "catch" || (next === "then" && at.parent!.arguments.length > 1))) return false;
        break;
      }
      case "CallExpression":
        if (getMethodName(at) === "allSettled") return false;
        break;
      case "ExpressionStatement":
      case "ReturnStatement":
        // Nobody waits for it here. A returned promise fails in the caller, past this `catch`.
        if (!awaited && (at.type === "ExpressionStatement" || !insideMapped(at, block))) return false;
        break;
      case "TryStatement":
        if (at.handler && at.block === from && !throwsOn(at.handler, scope)) return false;
        break;
      default:
        if (isFunctionLike(at) && !isMapped(at)) return false;
        if (isFunctionLike(at)) awaited = false;
    }
  }
  return false;
};

/** `rows.map(async (row) => …)`: its promises are collected and awaited together. */
const isMapped = (fn: AstNode): boolean => fn.parent?.type === "CallExpression" && fn.parent.arguments[0] === fn && getMethodName(fn.parent) === "map";

const insideMapped = (node: AstNode, block: AstNode): boolean => {
  for (let n: AstNode | null | undefined = node; n && n !== block; n = n.parent) if (isFunctionLike(n)) return isMapped(n);
  return false;
};

const isObjectLiteral = (node: AstNode | null | undefined): boolean => bare(node)?.type === "ObjectExpression";

/** `throw { status, message }`, `reject({ … })`, `Promise.reject({ … })`. */
const throwsObjectLiteral = (n: AstNode): boolean =>
  (n.type === "ThrowStatement" && isObjectLiteral(n.argument as AstNode)) ||
  (n.type === "CallExpression" && isObjectLiteral(n.arguments[0]) && (n.callee?.type === "Identifier" ? n.callee.name : getMethodName(n)) === "reject");

const QUERIES_RE = /^(?:query|execute|exec|rawQuery|save|create|find\w*|insert\w*|update\w*|delete\w*|aggregate)$/;

/** Does the `try` itself wait for the database? Its errors reach the same `catch`. */
const waitsForDatabase = (block: AstNode): boolean =>
  collectDescendants(block, (n) => n.type === "CallExpression" && QUERIES_RE.test(getMethodName(n) ?? ""), isFunctionLike).some((call) => {
    const receiver = getReceiverName(call);
    return receiver !== null && isDbReceiver(receiver) && findAncestor(call, (n) => n === block || n.type === "AwaitExpression")?.type === "AwaitExpression";
  });

/** The function a call runs, as far as the caller of `sendsOwnObject` can tell. */
type ResolveFunction = (call: AstNode) => AstNode | null;

/** Is what this `catch` receives an object somebody wrote to be sent, not an error? */
const sendsOwnObject = (clause: AstNode, resolve: ResolveFunction): boolean => {
  const block = clause.parent!.block as AstNode;
  if (waitsForDatabase(block)) return false;
  if (findDescendant(block, throwsObjectLiteral, isFunctionLike)) return true;
  return collectDescendants(block, (n) => n.type === "AwaitExpression", isFunctionLike).some((wait) => {
    const call = unwrapChain(wait.argument as AstNode);
    const fn = call?.type === "CallExpression" ? resolve(call) : null;
    return !!fn && findDescendant(fn, throwsObjectLiteral) !== null;
  });
};

/** `helper()` and `this.helper()`, when the helper is written in this file. */
const functionInFile = (call: AstNode, ctx: ScopeContext): AstNode | null => {
  const callee = unwrapChain(call.callee as AstNode);
  if (callee?.type === "Identifier") {
    const init = ctx.scope.resolveIdentifier(callee)?.initNode;
    return isFunctionLike(init) ? init! : null;
  }
  if (callee?.type !== "MemberExpression" || callee.computed || callee.object?.type !== "ThisExpression") return null;
  const body = findAncestor(callee, (n) => n.type === "ClassBody");
  const method = (body?.body as AstNode[] | undefined)?.find((m) => m.type === "MethodDefinition" && m.key?.name === callee.property?.name);
  return (method?.value as AstNode | undefined) ?? null;
};

/** What the caught error may hold: the request of an HTTP client, or only its own fields. */
const clientBehind = (clause: AstNode, ctx: ScopeContext): string | null => {
  const block = clause.parent!.block as AstNode;
  for (const call of collectDescendants(block, (n) => n.type === "CallExpression")) {
    const client = requestClient(call, ctx);
    if (client !== null && failsInto(call, block, ctx.scope)) return client;
  }
  return null;
};

export const noErrorLeakToClient = defineDiagnostic({
  id: "no-error-leak-to-client",
  title: "Error stack or raw error sent to the client",
  severity: "error",
  category: "Security",
  tags: ["error-handling", "info-leak"],
  recommendation:
    "Log the error server-side and return a generic message (`res.status(500).json({ error: 'Internal error' })`). Never send `err.stack` or the raw error object — they leak paths, versions, and internal details.",
  refute: (node, { module, graph }) => {
    const clause = catchClauseOf(node, module.scope);
    if (!clause || clientBehind(clause, module) !== null) return false;
    return sendsOwnObject(clause, (call) => graph.resolveCall(call, module.filePath)?.fn ?? null);
  },
  create: (ctx) => {
    /** Several replies in one `catch` ask the same question about its `try`. */
    const judged = new Map<AstNode, { client: string | null; own: boolean }>();

    const isCaughtError = (n: AstNode | null | undefined): boolean => catchClauseOf(n, ctx.scope) !== null || errorCallbackOf(n, ctx.scope) !== null;

    /** Error middleware is where an application writes its own error classes out, so only the stack counts there. */
    const isRawError = (n: AstNode | null | undefined): boolean => {
      const fn = errorCallbackOf(n, ctx.scope);
      return catchClauseOf(n, ctx.scope) !== null || (fn !== null && fn.params.length !== 4);
    };

    const isErrorStack = (n: AstNode): boolean =>
      n.type === "MemberExpression" && !n.computed && n.property?.name === "stack" && isCaughtError(n.object as AstNode) && !isUnderEnvGuard(n);

    /** The caught error itself, as the whole body or as one field of it. */
    const rawErrorIn = (arg: AstNode): AstNode | null => {
      const body = bare(arg);
      if (isRawError(body)) return body;
      if (body?.type === "CallExpression" && rootObjectName(body.callee) === "JSON" && getMethodName(body) === "stringify") return body.arguments[0] ? rawErrorIn(body.arguments[0]) : null;
      if (body?.type !== "ObjectExpression") return null;
      const field = (body.properties as AstNode[]).find((p) => p.type === "Property" && isRawError(p.value as AstNode));
      return field ? bare(field.value as AstNode) : null;
    };

    return {
      CallExpression: (node) => {
        const method = getMethodName(node);
        if (!method || !(RESPONSE_SINKS.has(method) || ADONIS_SINKS.has(method))) return;
        const receiver = replyObject(node);
        if (receiver === null || (receiver === "nextresponse" && method !== "json") || (ADONIS_SINKS.has(method) && receiver !== "response")) return;

        for (const arg of (node.arguments as AstNode[] | undefined) ?? []) {
          if (isErrorStack(arg) || findDescendant(arg, isErrorStack, isFunctionLike) !== null) {
            ctx.report(arg, "A caught error's stack (or the raw error) is sent to the client — this leaks internal paths and details.");
            return;
          }
          const raw = rawErrorIn(arg);
          if (!raw || isUnderEnvGuard(raw)) continue;

          const clause = catchClauseOf(raw, ctx.scope);
          const origin = clause ?? errorCallbackOf(raw, ctx.scope)!;
          if (isKnownClass(raw, origin)) return;
          let found = judged.get(origin);
          if (!found) {
            found = clause
              ? { client: clientBehind(clause, ctx), own: sendsOwnObject(clause, (call) => functionInFile(call, ctx)) }
              : { client: clientOfCallback(origin, ctx), own: false };
            judged.set(origin, found);
          }
          if (found.client !== null) {
            ctx.report(
              raw,
              `\`${raw.name}\` goes into the response whole, and the code before it makes a request with \`${found.client}\`. The error of a failed \`${found.client}\` call can carry that request with it, headers and body included, so the API key or token sent there is returned to the caller.`,
              {
                severity: "error",
                recommendation: `Log the error on the server and answer with a fixed message. If the caller needs the other service's reason, send only that part: \`${raw.name}.response?.data\` or \`${raw.name}.message\`.`,
              },
            );
          } else if (!found.own) {
            ctx.report(
              raw,
              `\`${raw.name}\` goes into the response whole. A database or driver error then shows the caller its own fields, such as \`code\`, \`sql\` or \`keyValue\`, while a plain \`Error\` becomes \`{}\` and tells them nothing.`,
              { severity: "warn", recommendation: "Log the error on the server and answer with a fixed message, or with a short code the caller can act on." },
            );
          }
          return;
        }
      },
    };
  },
});
