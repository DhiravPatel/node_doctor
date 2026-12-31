import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getMethodName, isFunctionLike, rootObjectName } from "../../core/ast.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * A guard clause sends a response but does not `return`, so execution falls
 * through into the code the guard was meant to prevent — running the protected
 * logic anyway and then responding a second time (`ERR_HTTP_HEADERS_SENT`).
 *
 * ❌ if (!req.body.email) { res.status(400).json({ error: "email required" }); }
 *    const user = await db.user.findUnique(...); // runs even when email is missing
 * ✅ if (!req.body.email) { return res.status(400).json({ error: "email required" }); }
 *
 * FASTIFY IS THE SAME BUG, and the rule's logic always covered it — `reply` is in
 * `RESPONSE_ROOTS` and `send` is in `TERMINAL` — but `requires: ["express"]` meant
 * it never ran on a Fastify project. Verified against Fastify 5.12.1 through
 * `app.inject()`: a handler that calls `reply.send(a)` and then returns `b`
 * answers with **`a`**, silently discarding the return. So the guard's 400 is
 * what the caller sees while the protected code below it has already run — the
 * order was created, the mail was sent — and the value the author meant to
 * return is dropped without a warning. Fastify 5 does not throw here, which is
 * precisely why it survives: nothing in the logs says anything happened.
 *
 * ADONISJS IS THE SAME BUG AGAIN, and its precedence rule is written down in the
 * framework itself. `src/router/factories/use_return_value.ts` reads:
 *
 *     if (value !== undefined && !ctx.response.hasLazyBody && value !== ctx.response) {
 *       ctx.response.send(value);
 *     }
 *
 * So once a guard has called `response.unauthorized({ … })`, the response HAS a
 * lazy body and whatever the handler returns afterwards is **discarded**. The
 * caller does get the 401 — and the protected code below the guard has already
 * run, with every write and charge it performs. Adonis spells the terminals as
 * status helpers (`response.unauthorized()`, `response.notFound()`,
 * `response.created()`), so `TERMINAL` alone never matched them.
 *
 * Those helpers are gated on the `adonis` capability, because `ok`, `created`,
 * `conflict` and `gone` are ordinary words elsewhere. `response.abort()` is
 * deliberately excluded: it THROWS, so it really does stop the handler and needs
 * no `return`.
 *
 * The other branch shape is the same bug: `if (order) { … } else { res.send(notFound); }`
 * followed by the work and a second `res.send(…)`. An `if` with an `else` is not a guard
 * by itself, so there it takes proof: the later response must be one that always runs
 * after this one, with no way out in between. A way out that answers first
 * (`if (!valid) { res.status(400).send(e); return; }`) is not one: that path has answered
 * twice too. The message then promises less, since the code between may throw.
 *
 * The gate is now `requiresAny: ["express", "fastify", "adonis"]` — the family
 * form added for exactly this, since `requires` is ALL and dropping the gate
 * entirely would let the rule run on projects with no HTTP framework at all.
 */

const TERMINAL = new Set(["json", "send", "end", "redirect", "render", "sendFile", "sendStatus", "jsonp", "download"]);
const RESPONSE_ROOTS = new Set(["res", "response", "reply"]);

/**
 * AdonisJS's status helpers, which set the body and return — they do not stop the
 * handler. Gated on the `adonis` capability because `ok`, `created`, `conflict`
 * and `gone` are ordinary words that would otherwise fire on other stacks.
 *
 * `abort` is deliberately absent: it THROWS, so it does stop execution and needs
 * no `return`. `status`, `header` and `type` are absent because they set no body.
 */
const ADONIS_TERMINAL = new Set([
  "ok", "created", "accepted", "noContent", "badRequest", "unauthorized", "paymentRequired",
  "forbidden", "notFound", "methodNotAllowed", "notAcceptable", "requestTimeout", "conflict",
  "gone", "unprocessableEntity", "tooManyRequests", "internalServerError", "notImplemented",
  "badGateway", "serviceUnavailable", "gatewayTimeout", "stream",
]);

const isResponseTerminalCall = (expr: AstNode, adonis: boolean): boolean => {
  if (expr.type !== "CallExpression") return false;
  const method = getMethodName(expr);
  if (!method) return false;
  if (!TERMINAL.has(method) && !(adonis && ADONIS_TERMINAL.has(method))) return false;
  const root = rootObjectName(expr.callee);
  return !!root && RESPONSE_ROOTS.has(root);
};

/** `if (!res.headersSent) res.json(…)`: finishing a response that is still open, not refusing one. */
const onlyIfStillOpen = (test: AstNode): boolean =>
  test.type === "UnaryExpression" &&
  test.operator === "!" &&
  test.argument?.type === "MemberExpression" &&
  test.argument.property?.name === "headersSent";

const containingBody = (node: AstNode): AstNode[] | null => {
  const parent = node.parent;
  if (!parent) return null;
  if (parent.type === "BlockStatement" || parent.type === "Program") return parent.body as AstNode[];
  return null;
};

const EXITS = new Set(["ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement"]);

/** Does this expression answer on `root`? `res.end()` with nothing to add is harmless on a response already sent. */
const answersOn = (root: string | null, value: AstNode | null | undefined, adonis: boolean): boolean =>
  !!value &&
  isResponseTerminalCall(value, adonis) &&
  rootObjectName(value.callee) === root &&
  !(getMethodName(value) === "end" && (value.arguments as AstNode[]).length === 0);

/**
 * `res.status(400).send(…); return;` and `return res.send(…)`: whoever leaves here has
 * answered on the way out, so an earlier response makes this path answer twice as well.
 */
const answersBeforeLeaving = (exit: AstNode, root: string | null, adonis: boolean): boolean => {
  if (exit.type === "ReturnStatement" && answersOn(root, exit.argument, adonis)) return true;
  const block = containingBody(exit);
  const before = block?.[block.indexOf(exit) - 1];
  return before?.type === "ExpressionStatement" && answersOn(root, before.expression, adonis);
};

/**
 * The response that is certain to follow this one, or null. Climbs out of the branches
 * around it and reads what comes next in each block. Stops at a loop, a function, and at
 * any statement that might leave first without answering. `direct` is false when a branch
 * on the way may leave with an answer of its own.
 */
const certainSecondResponse = (statement: AstNode, adonis: boolean): { response: AstNode; direct: boolean } | null => {
  const root = rootObjectName(statement.expression.callee);
  let node = statement;
  let direct = true;
  while (node.parent) {
    const parent: AstNode = node.parent;
    if (parent.type === "BlockStatement") {
      const body = parent.body as AstNode[];
      for (const next of body.slice(body.indexOf(node) + 1)) {
        const value = (next.type === "ExpressionStatement" ? next.expression : next.type === "ReturnStatement" ? next.argument : null) as AstNode | null;
        if (value && isResponseTerminalCall(value, adonis) && rootObjectName(value.callee) === root) {
          return answersOn(root, value, adonis) ? { response: value, direct } : null;
        }
        if (EXITS.has(next.type)) return null;
        const exits = collectDescendants(next, (n) => EXITS.has(n.type), isFunctionLike);
        if (!exits.every((exit) => answersBeforeLeaving(exit, root, adonis))) return null;
        if (exits.length > 0) direct = false;
      }
    } else if (!["IfStatement", "TryStatement", "CatchClause"].includes(parent.type)) {
      return null;
    }
    node = parent;
  }
  return null;
};

export const expressMissingReturnAfterResponse = defineDiagnostic({
  id: "express-missing-return-after-response",
  title: "Response sent in a guard without a return",
  severity: "error",
  category: "Bugs",
  requiresAny: ["express", "fastify", "adonis"],
  tags: ["express", "fastify", "adonis"],
  recommendation:
    "Prefix the guard's response with `return` (`return res.status(400).json(...)`, `return reply.code(400).send(...)`, `return response.unauthorized(...)`). A response call does not stop the handler — without `return`, the 'rejected' request runs the protected logic anyway. Express then responds twice (`ERR_HTTP_HEADERS_SENT`); Fastify 5 silently keeps the first response; AdonisJS discards the handler's return value once the response has a lazy body, so the caller sees the 401 while everything below the guard has already run. In none of the three does anything appear in the logs.",
  create: (ctx) => {
    const reported = new Set<AstNode>();
    return {
      IfStatement: (node) => {
        const adonis = ctx.hasCapability("adonis");
        if (node.alternate) return; // has else → not a fall-through guard

        const consequent = node.consequent;
        const stmts = consequent.type === "BlockStatement" ? (consequent.body as AstNode[]) : [consequent];
        const last = stmts[stmts.length - 1];
        if (!last || last.type !== "ExpressionStatement") return;
        if (!isResponseTerminalCall(last.expression, adonis)) return;

        // There must be code after the guard for the fall-through to bite.
        const body = containingBody(node);
        if (!body) return;
        const idx = body.indexOf(node);
        if (idx === -1 || idx === body.length - 1) return;

        // Logging after the response is fine; answering twice is not.
        if (onlyIfStillOpen(node.test)) {
          const answers = (n: AstNode): boolean => isResponseTerminalCall(n, adonis);
          if (!body.slice(idx + 1).some((s) => findDescendant(s, answers, isFunctionLike) !== null)) return;
        }

        reported.add(last);
        // The consequence differs by framework, and the message says the one that
        // actually happens rather than Express's for all three.
        ctx.report(
          last.expression,
          adonis
            ? "This guard sends a response but does not `return` — execution falls through into the protected code, which runs with every write it performs. AdonisJS then DISCARDS whatever the handler returns, because the response already has a lazy body (`use_return_value.ts` sends the returned value only `if (!ctx.response.hasLazyBody)`), so the caller sees the guard's status and never learns the rest of the handler ran."
            : "This guard sends a response but does not `return` — execution falls through into the protected code and responds twice.",
        );
      },

      ExpressionStatement: (node) => {
        const adonis = ctx.hasCapability("adonis");
        if (reported.has(node) || !isResponseTerminalCall(node.expression, adonis)) return;
        const second = certainSecondResponse(node, adonis);
        // Two in a row in one block is not a branch that forgot to return.
        if (!second || second.response.parent?.parent === node.parent) return;
        const line = ctx.sourceText.slice(0, second.response.start).split("\n").length;
        ctx.report(
          node.expression,
          second.direct
            ? `This response is sent without a \`return\`, so the handler carries on past it, does the work below, and answers again on line ${line}. If this branch was refusing the request, the refused work still runs.`
            : `This response is sent without a \`return\`, so the handler carries on past it into code written for a request that still needs an answer (it sends one on line ${line}). If this branch was refusing the request, the refused work still starts.`,
        );
      },
    };
  },
});
