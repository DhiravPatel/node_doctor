import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { findAncestor, findEnclosingFunction, getMethodName, isFunctionLike, rootObjectName, unwrapChain } from "../../core/ast.ts";
import { constInitializer } from "../../core/scope.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * A caught exception reported to the client with a 2xx status.
 *
 *   ❌ } catch (error) {
 *        return response.status(200).json({ status: false, error: 'Combo completion failed',
 *                                           details: error?.message })
 *      }
 *   ✅ } catch (error) {
 *        return response.status(500).json({ error: 'Combo completion failed' })
 *      }
 *
 * The handler threw. Something is broken. And the response says everything is
 * fine — so every layer that reads the status instead of the body agrees:
 *
 *   - `fetch` sets `res.ok === true`; axios resolves rather than rejects, so a
 *     client's `catch` never runs and the error branch is dead code.
 *   - APM, load balancers and uptime checks record a success. The endpoint shows
 *     a 100% success rate while it is failing, so no alert ever fires. This is
 *     the expensive part: the outage is invisible in exactly the dashboard
 *     someone would look at.
 *   - Retry and circuit-breaker middleware never trigger — 200 is terminal.
 *
 * The bug is self-concealing, which is why it survives: the JSON body carries
 * `status: false` and a message, so anything reading the body looks correct in
 * review and in manual testing. Only the machinery that reads status codes is
 * misled, and that machinery is silent by nature.
 *
 * PRECISION MODEL. Two independent things must both be true, and either alone is
 * not enough.
 *
 * **The status must be provably 2xx.** An explicit literal `status(200)`/`code(2xx)`,
 * or no status set anywhere in the catch — where Express, Adonis and Fastify all
 * default to 200. A computed status (`res.status(err.statusCode)`) is unknown, and
 * unknown is silence.
 *
 * **The payload must evidence failure.** It has to carry the caught error, or an
 * `error`/`errors` key, or an explicit `success: false`/`status: false`/`ok: false`.
 * This is what keeps a legitimate fallback silent — a catch that recovers and
 * returns real data on 200 is correct, and it is correct precisely because its
 * payload makes no failure claim.
 *
 * AdonisJS names the status in the method: `response.ok({ status: false })` is a 200,
 * exactly as `response.status(200).json({ status: false })` is. A payload declared in
 * the catch and sent by name (`const body = { error: err.message }; res.json(body)`) is
 * read through its declaration.
 *
 * **A body filled in by the catch.** `result.error = err.message; res.send(result)` sends
 * the same answer as an object literal. Only assignments that always run before the send
 * count, and the last one to a key wins. It is one finding per file, with the number of
 * places in it: this is the habit of a whole codebase (464 places in one application),
 * and 464 findings would say no more than one.
 *
 * **A body returned from an AdonisJS action.** Adonis sends what an action returns, so
 * `return { status: false, error }` is a 200 as well. The method has to take the HTTP
 * context as its own parameter and be neither private nor called through `this.` in the
 * file: `buildContext(request)` returns `{ error }` to its caller, not to the client. A
 * method that takes `next` is middleware, whose return value Adonis drops.
 *
 * **A status set further out counts.** After `res.status(500)` in a catch, a send in a
 * `try`/`catch` nested below it is a 500 too, when that call always runs first.
 *
 * Excluded, each for a reason found in real code rather than imagined:
 *
 *   - **GraphQL.** `{ data, errors }` with HTTP 200 is what the spec requires. A
 *     `data`+`errors` payload, or a file that imports a GraphQL server, is silent.
 *   - **Webhook and OAuth-callback handlers.** Returning 2xx from a webhook's
 *     catch is deliberate — it stops the provider retrying a message already
 *     durably queued. Found in the corpus as an OAuth popup callback that renders
 *     an HTML error page for `window.opener`, which is also correct.
 *   - **String and template bodies.** `res.send(`<html>…`)` is a page for a
 *     browser to render, not an API error envelope. Only `.json()` and
 *     `.send(<object>)` are judged.
 */

/** Response objects, by the conventional names across Express/Adonis/Fastify. */
const RESPONSE_RECEIVERS = new Set(["res", "response", "reply"]);
/** Sinks that emit a structured body. `.end`/`.write` are raw streams. */
const BODY_SINKS = new Set(["json", "send"]);
/** Status setters: Express `status`, Fastify `code`, both `.status(n)`-shaped. */
const STATUS_SETTERS = new Set(["status", "code"]);
/** AdonisJS helpers that send a body with the 2xx status they are named after. */
const NAMED_SUCCESS = new Map([["ok", 200], ["created", 201], ["accepted", 202]]);
/** Keys whose presence is the payload declaring its own failure. */
const FAILURE_KEYS = new Set(["error", "errors", "err", "exception"]);
/** Flags whose `false` value declares failure. */
const SUCCESS_FLAGS = new Set(["success", "status", "ok", "succeeded", "isSuccess"]);
/** The same flags, spelled as a word or a number: `status: "error"`, `success: 0`. */
const FAILURE_WORDS = /^(?:error|fail|failed|failure)$/i;

/**
 * Handlers where a 2xx on the error path is the intended behaviour: webhook
 * receivers acknowledging a message they will not have re-delivered, and OAuth
 * callbacks rendering a result page into a popup.
 */
const DELIBERATE_2XX_CONTEXT = /webhook|callback|ipn|notify|notification|oauth|redirect/i;

/** Is this `<response>.<method>` on a conventionally-named response object? */
const isResponseCall = (node: AstNode, method: string, allowed: Set<string>): boolean => {
  if (!allowed.has(method)) return false;
  const root = rootObjectName(node.callee as AstNode);
  return root !== null && RESPONSE_RECEIVERS.has(root);
};

/** `response.ok(body)`, called on the response itself. */
const isNamedSuccess = (node: AstNode, method: string): boolean => {
  const object = (node.callee as AstNode).object as AstNode | undefined;
  const name = object?.type === "MemberExpression" ? object.property?.name : object?.name;
  return NAMED_SUCCESS.has(method) && RESPONSE_RECEIVERS.has(String(name));
};

/**
 * The status this response call carries, read from its own chain:
 * a number for a literal, `"dynamic"` for a computed one, `null` for none.
 */
const chainedStatus = (node: AstNode): number | "dynamic" | null => {
  let current = (node.callee as AstNode | undefined)?.type === "MemberExpression"
    ? ((node.callee as AstNode).object as AstNode | undefined)
    : undefined;
  while (current?.type === "CallExpression") {
    const method = getMethodName(current);
    if (method !== null && STATUS_SETTERS.has(method)) {
      const arg = ((current.arguments as AstNode[] | undefined) ?? [])[0];
      if (arg?.type === "Literal" && typeof arg.value === "number") return arg.value;
      return "dynamic";
    }
    const callee = current.callee as AstNode | undefined;
    current = callee?.type === "MemberExpression" ? (callee.object as AstNode | undefined) : undefined;
  }
  return null;
};

/** Adonis's request context, by the names of its type. */
const ADONIS_CONTEXT_TYPES = new Set(["HttpContext", "HttpContextContract"]);
/** Calls on the response that decide neither its status nor its body. */
const HEADER_SETTERS = new Set(["header", "safeHeader", "removeHeader", "append", "type", "cookie", "plainCookie", "encryptedCookie", "clearCookie", "vary"]);

/** Is this call made on the response, as `response.x()` or `ctx.response.x()`? */
const isOnResponse = (call: AstNode): boolean => {
  for (let at = unwrapChain(call.callee as AstNode); at; at = unwrapChain((at.type === "CallExpression" ? at.callee : at.object) as AstNode)) {
    if (at.type === "Identifier") return RESPONSE_RECEIVERS.has(String(at.name));
    if (at.type === "MemberExpression" && at.property?.name === "response") return true;
    if (at.type !== "MemberExpression" && at.type !== "CallExpression") return false;
  }
  return false;
};

/** `res.statusCode = 500`: the number, `"dynamic"` for a computed one, null for anything else. */
const assignedStatus = (n: AstNode): number | "dynamic" | null => {
  if (n.type !== "AssignmentExpression" || n.left.type !== "MemberExpression" || getMethodName(n.left) !== "statusCode") return null;
  if (!RESPONSE_RECEIVERS.has(rootObjectName(n.left) ?? "")) return null;
  return n.right.type === "Literal" && typeof n.right.value === "number" ? n.right.value : "dynamic";
};

/** `class CartController`, or a class in `controllers/`. A service may take the context too, and its caller answers. */
const isInController = (method: AstNode, path: string): boolean => {
  const owner = method.parent?.parent;
  return /Controller$/.test(String(owner?.id?.name ?? "")) || /(?:^|\/)controllers?\//i.test(path);
};

/** `ctx: HttpContext`, `{ request, response }: HttpContext`, or the same without a type. */
const takesHttpContext = (fn: AstNode): boolean => {
  const params = (fn.params as AstNode[] | undefined) ?? [];
  const first = params[0];
  if (!first || params.some((p) => p.type === "Identifier" && p.name === "next")) return false;
  const type = first.typeAnnotation?.typeAnnotation as AstNode | undefined;
  if (type?.type === "TSTypeReference") return ADONIS_CONTEXT_TYPES.has(String(type.typeName?.name));
  if (type && type.type !== "TSAnyKeyword") return false;
  return first.type === "ObjectPattern" && (first.properties as AstNode[]).some((p) => p.key?.name === "request" || p.key?.name === "response");
};

/** A key and the value given to it, in an object literal or by an assignment. */
type Field = [name: string, value: AstNode | undefined];

const fieldsOf = (object: AstNode): Field[] => {
  const fields: Field[] = [];
  for (const property of (object.properties as AstNode[] | undefined) ?? []) {
    if (property.type !== "Property") continue;
    const key = property.key as AstNode | undefined;
    const name = key?.type === "Identifier" ? (key.name as string) : key?.type === "Literal" && typeof key.value === "string" ? key.value : null;
    if (name !== null) fields.push([name, property.value as AstNode | undefined]);
  }
  return fields;
};

/** What a 2xx costs, whichever way the body was sent. */
const consequences =
  "Every layer that reads the status instead of the body then agrees nothing went wrong: `res.ok` is true and axios resolves, so the client's error branch never runs; APM, load balancers and uptime checks record a success, so the endpoint shows a 100% success rate while it is failing and no alert fires; retry and circuit-breaker middleware treat 200 as terminal. The `success: false` in the body is read by none of them. Return 500 for an unexpected failure, or a 4xx the caller can act on.";

/** A comment that gives the 200 as a choice. `// TODO: this should not be 200` does not. */
const CHOSEN_200_RE = /\b(?:returned? (?:as|with)|answer(?:ed)? with|always|keep|deliberately|intentionally)\s+(?:a |an |http |status )*200\b|\b200\b[^.\n]*\b(?:on purpose|by design|deliberate(?:ly)?|intentional(?:ly)?)\b/i;

export const noErrorResponseWithSuccessStatus = defineDiagnostic({
  id: "no-error-response-with-success-status",
  title: "Caught error returned to the client with a 2xx status",
  severity: "error",
  category: "Bugs",
  confidence: "high",
  tags: ["http", "error-handling", "observability"],
  recommendation:
    "Return a status that matches what happened — 500 for an unexpected failure, 4xx where the caller can fix it. A 2xx makes `res.ok` true, resolves axios instead of rejecting, and records a success in APM and uptime checks, so the endpoint reports a 100% success rate while it is failing and no alert fires. The JSON body saying `success: false` is read by nothing that routes, retries, or alerts.",
  create: (ctx) => {
    /** Names bound as caught errors: `catch (err) { … }`. */
    const errorNames = new Set<string>();
    /** Response calls that sit inside a catch block. */
    const inCatch = new Set<AstNode>();
    /** Catch clauses that set a non-2xx or computed status as a separate statement. */
    const statusSetOutOfChain = new Map<AstNode, number | "dynamic">();
    /** The catch clause each judged call belongs to. */
    const owningCatch = new Map<AstNode, AstNode>();
    /** Does this file speak GraphQL, where 200-with-errors is the spec? */
    let graphqlFile = false;

    /** Is any part of this expression the caught error? */
    const carriesCaughtError = (node: AstNode): boolean => {
      const isError = (n: AstNode): boolean => n.type === "Identifier" && errorNames.has(n.name as string);
      if (isError(node)) return true;
      return findDescendant(node, isError, isFunctionLike) !== null;
    };

    /**
     * Does an `error`/`errors` key's value actually hold an error? `null`,
     * `undefined`, `false`, `0`, `""` and `[]` are all the absence of one — a
     * response keeping its shape stable, not reporting a failure.
     */
    const carriesError = (value: AstNode | undefined): boolean => {
      if (!value) return false;
      if (value.type === "Literal" && !value.regex && !value.bigint && !value.value) return false;
      if (value.type === "Identifier" && value.name === "undefined") return false;
      if (value.type === "ArrayExpression" && ((value.elements as AstNode[] | undefined) ?? []).length === 0) {
        return false;
      }
      return true;
    };

    /** Do these fields declare a failure? */
    const fieldsDeclareFailure = (fields: Field[]): { failed: boolean; graphql: boolean } => {
      let failed = false;
      for (const [name, value] of fields) {
        // An `error` key only claims failure when it actually holds one. A
        // recovery path may return `{ data, error: null }` to keep the
        // response shape stable, and that is a success, not a defect.
        if (FAILURE_KEYS.has(name) && carriesError(value)) failed = true;
        if (!SUCCESS_FLAGS.has(name) || value?.type !== "Literal") continue;
        if (value.value === false || (typeof value.value === "string" && FAILURE_WORDS.test(value.value))) failed = true;
        // Not `status: 0`: that is a code, and some clients read it as "no error".
        if (value.value === 0 && name !== "status") failed = true;
      }
      const has = (key: string): boolean => fields.some(([name]) => name === key);
      // `{ data, errors }` is the GraphQL response envelope, where 200 is correct.
      return { failed, graphql: has("data") && has("errors") };
    };

    /** Does this payload declare its own failure? */
    const declaresFailure = (arg: AstNode): { failed: boolean; graphql: boolean } => {
      const { failed, graphql } = fieldsDeclareFailure(arg.type === "ObjectExpression" ? fieldsOf(arg) : []);
      return { failed: failed || carriesCaughtError(arg), graphql };
    };

    /**
     * What the catch has put into the variable `sent` by the time `node` runs. Reads the
     * statements before it in each block around it, so an assignment in another branch,
     * which may not have run, is not counted.
     */
    const fieldsAssigned = (sent: AstNode, node: AstNode, clause: AstNode): Field[] => {
      const variable = ctx.scope.resolveIdentifier(sent);
      const isSent = (n: AstNode | undefined): boolean =>
        n?.type === "Identifier" && n.name === sent.name && ctx.scope.resolveIdentifier(n) === variable;
      const before: AstNode[][] = [];
      for (let at = node, parent = node.parent; parent && at !== clause; at = parent, parent = parent.parent) {
        if (parent.type === "BlockStatement") before.unshift((parent.body as AstNode[]).slice(0, (parent.body as AstNode[]).indexOf(at)));
      }
      const fields = new Map<string, AstNode | undefined>();
      for (const statement of before.flat()) {
        const set = statement.type === "ExpressionStatement" ? (statement.expression as AstNode) : null;
        if (set?.type !== "AssignmentExpression" || set.operator !== "=") continue;
        const left = set.left as AstNode;
        if (isSent(left)) {
          fields.clear();
          if (set.right.type === "ObjectExpression") for (const [name, value] of fieldsOf(set.right)) fields.set(name, value);
        } else if (left.type === "MemberExpression" && isSent(left.object)) {
          const name = getMethodName(left);
          if (name !== null) fields.set(name, set.right);
        }
      }
      return [...fields];
    };

    /** A status set for sure before the `try` this catch belongs to: in an enclosing catch, or in the function itself. */
    const statusSetBefore = (clause: AstNode): number | "dynamic" | null => {
      for (let at = clause, parent = clause.parent; parent && !isFunctionLike(parent); at = parent, parent = parent.parent) {
        if (parent.type !== "BlockStatement") continue;
        const body = parent.body as AstNode[];
        for (const statement of body.slice(0, body.indexOf(at)).reverse()) {
          const call = statement.type === "ExpressionStatement" ? unwrapChain(statement.expression as AstNode) : null;
          const assigned = call && assignedStatus(call);
          if (assigned) return assigned;
          if (call?.type !== "CallExpression" || !isOnResponse(call)) continue;
          if (!STATUS_SETTERS.has(getMethodName(call) ?? "")) continue;
          const arg = (call.arguments as AstNode[])[0];
          return arg?.type === "Literal" && typeof arg.value === "number" ? arg.value : "dynamic";
        }
      }
      return null;
    };

    /** The status a body sent from this catch goes out with, when nothing in its own chain says. */
    const statusInCatch = (clause: AstNode | undefined): number | "dynamic" =>
      // No status anywhere in the catch: Express, Adonis and Fastify default to 200.
      clause ? (statusSetOutOfChain.get(clause) ?? statusSetBefore(clause) ?? 200) : 200;

    const isProvenSuccess = (status: number | "dynamic"): status is number =>
      status !== "dynamic" && status >= 200 && status <= 299;

    // Webhook acknowledgements and OAuth callbacks return 2xx on purpose.
    const isDeliberate = (node: AstNode): boolean =>
      DELIBERATE_2XX_CONTEXT.test(`${ctx.normalizedFilePath} ${functionNameAround(node)}`) || isExplained(node);

    /** `// Returned as 200 so the message reaches the UI`, in the catch and before the reply. */
    const isExplained = (node: AstNode): boolean => {
      const clause = findAncestor(node, (n) => n.type === "CatchClause");
      const before = clause ? ctx.sourceText.slice(clause.start, node.start) : "";
      return (before.match(/\/\/.*|\/\*[\s\S]*?\*\//g) ?? []).some((c) => CHOSEN_200_RE.test(c));
    };

    /** Bodies filled in by assignment, reported together at the end of the file. */
    const filledIn: Array<{ node: AstNode; name: string; status: number }> = [];

    /** `return { … }` in a catch, to the clause it is in. */
    const returnedInCatch = new Map<AstNode, AstNode>();
    /** Every `this.x` in the file. */
    let ownMembers: Set<string> | null = null;
    const actions = new Map<AstNode, boolean>();

    /** Is this the method of a controller, whose return value AdonisJS sends? */
    const isAdonisAction = (fn: AstNode | null): boolean => {
      if (!fn) return false;
      let answer = actions.get(fn);
      if (answer === undefined) {
        const method = fn.parent;
        const name = method?.key?.type === "Identifier" ? String(method.key.name) : null;
        answer = method?.type === "MethodDefinition" && method.kind === "method" && !method.static && name !== null && !/^(?:private|protected)$/.test(method.accessibility ?? "") && takesHttpContext(fn) && isInController(method, ctx.normalizedFilePath);
        if (answer) {
          ownMembers ??= new Set(
            collectDescendants(ctx.program, (n) => n.type === "MemberExpression" && n.object?.type === "ThisExpression").map((n) => String(n.property?.name ?? n.property?.value)),
          );
          answer = !ownMembers.has(name!);
        }
        actions.set(fn, answer);
      }
      return answer;
    };

    /** Is anything but a plain status or a header done to the response here? Then the returned value may not be the answer. */
    const answersItself = (clause: AstNode): boolean =>
      findDescendant(clause.body, (n) => {
        if (n.type !== "CallExpression" || !isOnResponse(n)) return false;
        const method = getMethodName(n) ?? "";
        if (HEADER_SETTERS.has(method)) return false;
        const code = STATUS_SETTERS.has(method) ? (n.arguments as AstNode[])[0] : null;
        return typeof code?.value !== "number" || code.value < 200 || code.value > 299;
      }) !== null;

    return {
      Program: (root) => {
        if (!ctx.sourceText.includes("catch")) return;
        graphqlFile = findDescendant(
          root,
          (n) =>
            (n.type === "ImportDeclaration" || n.type === "ImportExpression") &&
            typeof (n.source as AstNode | undefined)?.value === "string" &&
            /graphql|apollo|nexus|type-graphql|mercurius/i.test(String((n.source as AstNode).value)),
          () => false,
        ) !== null;

        for (const clause of collectDescendants(root, (n) => n.type === "CatchClause")) {
          const param = clause.param as AstNode | undefined;
          if (param?.type === "Identifier") errorNames.add(param.name as string);

          const body = clause.body as AstNode | undefined;
          if (!body) continue;
          if (ctx.hasCapability("adonis")) {
            // An inner clause comes later and takes over the returns that are its own.
            for (const statement of collectDescendants(body, (n) => n.type === "ReturnStatement", isFunctionLike)) returnedInCatch.set(statement, clause);
          }
          for (const call of collectDescendants(body, (n) => n.type === "CallExpression" || n.type === "AssignmentExpression")) {
            if (call.type === "AssignmentExpression") {
              const status = assignedStatus(call);
              if (status !== null) statusSetOutOfChain.set(clause, status);
              continue;
            }
            const method = getMethodName(call);
            if (method === null) continue;
            // A status set as its own statement — `res.status(500); res.json(…)`.
            if (isResponseCall(call, method, STATUS_SETTERS)) {
              const arg = ((call.arguments as AstNode[] | undefined) ?? [])[0];
              const value =
                arg?.type === "Literal" && typeof arg.value === "number" ? arg.value : ("dynamic" as const);
              const existing = statusSetOutOfChain.get(clause);
              // Any non-2xx or unknown status in the block ends the claim.
              if (existing === undefined || value === "dynamic" || (typeof value === "number" && (value < 200 || value > 299))) {
                statusSetOutOfChain.set(clause, value);
              }
              continue;
            }
            if (isResponseCall(call, method, BODY_SINKS) || isNamedSuccess(call, method)) {
              inCatch.add(call);
              owningCatch.set(call, clause);
            }
          }
        }
      },

      CallExpression: (node) => {
        if (!inCatch.has(node)) return;
        if (graphqlFile) return;

        const args = (node.arguments as AstNode[] | undefined) ?? [];
        const sent = args[0];
        if (!sent) return;
        const declared = sent.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(sent)) : null;
        // Built outside the catch, it is the answer as it was meant to be, not this failure.
        const isBuiltHere = declared?.type === "ObjectExpression" && findAncestor(declared, (n) => n === owningCatch.get(node)) !== null;
        const payload = isBuiltHere ? declared! : sent;
        // A string or template body is a page, not an API error envelope.
        if (payload.type === "Literal" && typeof payload.value === "string") return;
        if (payload.type === "TemplateLiteral") return;
        // So is a rendered view: `res.send(await view.render("form", { error }))`.
        const body = payload.type === "AwaitExpression" ? (payload.argument as AstNode) : payload;
        if (body.type === "CallExpression" && /^render/.test(getMethodName(body) ?? "")) return;

        const { failed, graphql } = declaresFailure(payload);
        const filled = !failed && sent.type === "Identifier";
        if (graphql || (!failed && !(filled && fillsInFailure(sent, node, owningCatch.get(node)!)))) return;

        // The status must be PROVABLY 2xx, from the chain or from the block.
        const status = NAMED_SUCCESS.get(getMethodName(node) ?? "") ?? chainedStatus(node) ?? statusInCatch(owningCatch.get(node));
        if (!isProvenSuccess(status) || isDeliberate(node)) return;

        if (filled) filledIn.push({ node, name: String(sent.name), status });
        else ctx.report(node, `The handler threw, and this reports it with HTTP ${status}. ${consequences}`);
      },

      ReturnStatement: (node) => {
        const clause = returnedInCatch.get(node);
        const sent = node.argument as AstNode | null;
        if (!clause || graphqlFile || (sent?.type !== "ObjectExpression" && sent?.type !== "Identifier")) return;
        if (!isAdonisAction(findEnclosingFunction(node)) || answersItself(clause)) return;
        const { failed, graphql } = declaresFailure(sent);
        const filled = !failed && sent.type === "Identifier";
        if (graphql || (!failed && !(filled && fillsInFailure(sent, node, clause)))) return;
        const status = statusInCatch(clause);
        if (!isProvenSuccess(status) || isDeliberate(node)) return;
        if (filled) filledIn.push({ node, name: String(sent.name), status });
        else ctx.report(node, `The handler threw, and AdonisJS sends the object this action returns with HTTP ${status}. ${consequences}`);
      },

      "Program:exit": () => {
        const first = filledIn[0];
        if (!first) return;
        const more = filledIn.length - 1;
        ctx.report(
          first.node,
          `The handler threw, and the failure written into \`${first.name}\` goes out with HTTP ${first.status}${more > 0 ? `, here and in ${more} more ${more === 1 ? "place" : "places"} in this file` : ""}. ${consequences}`,
        );
      },
    };

    /** `result.error = err.message` before `res.send(result)`. */
    function fillsInFailure(sent: AstNode, node: AstNode, clause: AstNode): boolean {
      const fields = fieldsAssigned(sent, node, clause);
      const { failed, graphql } = fieldsDeclareFailure(fields);
      return !graphql && (failed || fields.some(([, value]) => value !== undefined && carriesCaughtError(value)));
    }

    /** The nearest enclosing function's name, for the webhook/callback exclusion. */
    function functionNameAround(node: AstNode): string {
      let current: AstNode | null | undefined = node.parent;
      while (current) {
        if (isFunctionLike(current)) {
          const id = current.id as AstNode | undefined;
          if (id?.type === "Identifier") return id.name as string;
          const parent = current.parent as AstNode | undefined;
          if (parent?.type === "VariableDeclarator" && (parent.id as AstNode)?.type === "Identifier") {
            return (parent.id as AstNode).name as string;
          }
          if (parent?.type === "Property" || parent?.type === "MethodDefinition") {
            const key = parent.key as AstNode | undefined;
            if (key?.type === "Identifier") return key.name as string;
          }
          return "";
        }
        current = current.parent;
      }
      return "";
    }
  },
});
