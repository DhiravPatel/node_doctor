import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import {
  findEnclosingFunction,
  getCalleeName,
  getMethodName,
  getReceiverName,
  isFunctionLike,
} from "../../core/ast.ts";
import { isDbReceiver, isTransactionHandle } from "../../core/db-receiver.ts";
import { rootOf } from "../../core/query-calls.ts";
import { QUERY_METHODS } from "../../core/signals.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * A db-shaped query used as a bare statement — never awaited, returned, chained,
 * or assigned. The promise (and any rejection it carries) floats.
 *
 * Why it matters: `db.user.update({ ... })` written as its own statement returns
 * a promise that nothing consumes. The write may still be in flight when the
 * handler responds, ordering guarantees are gone, and a rejection becomes an
 * unhandledRejection that can crash the process instead of being caught. The fix
 * is one keyword: `await` it (or `return` its promise).
 *
 * ❌ db.user.update({ where: { id }, data: { seen: true } });   // floating
 * ✅ await db.user.update({ where: { id }, data: { seen: true } });
 * ✅ return db.user.create({ data });
 * ✅ db.user.create({ data }).catch(next);   // chained
 *
 * ❌ db.$transaction(async (tx) => { tx.user.update({ … }); });   // may run after the commit
 *
 * Fires when: a `QUERY_METHODS` call on a db-shaped receiver, or on the connection an
 * `async` transaction callback is handed, is a standalone ExpressionStatement.
 * Stays silent when: awaited, returned, chained, assigned, or voided; or when
 * the call returns no promise — it takes a callback, or the store is synchronous.
 */

/** Option names under which a driver takes its completion callback (Snowflake `complete`). */
const CALLBACK_OPTION = /^(?:complete|callback|cb|done|onComplete)$/;

/** A callback-style driver call returns no promise, so there is nothing to await. */
const takesCallback = (call: AstNode): boolean =>
  ((call.arguments as AstNode[]) ?? []).some(
    (arg) =>
      isFunctionLike(arg) ||
      (arg.type === "ObjectExpression" &&
        (arg.properties as AstNode[]).some(
          (p) => p.type === "Property" && isFunctionLike(p.value) && CALLBACK_OPTION.test(String(p.key?.name ?? "")),
        )),
  );

/**
 * `pool.on("connection", (c) => { c.query("SET time_zone = …"); })` — the
 * documented way to initialize a pooled session. The event hands over the raw
 * callback-style connection, and an emitter could not wait for a promise anyway.
 */
const isConnectionEventSetup = (call: AstNode, receiver: string): boolean => {
  const fn = findEnclosingFunction(call);
  const registration = fn?.parent as AstNode | undefined;
  return (
    registration?.type === "CallExpression" &&
    getMethodName(registration) === "on" &&
    ((fn!.params as AstNode[]) ?? []).some((p) => p.type === "Identifier" && p.name === receiver)
  );
};

/** `tx.user.update(…)` in an `async` transaction callback. A callback that is not async belongs to a synchronous driver. */
const isOnTransaction = (call: AstNode, ctx: DiagnosticContext): boolean =>
  findEnclosingFunction(call)?.async === true && isTransactionHandle(rootOf(call.callee as AstNode), ctx.scope);

/** better-sqlite3's `db.transaction(() => { … })`: synchronous, and handed no transaction client. */
const isInSyncTransaction = (call: AstNode): boolean => {
  const fn = findEnclosingFunction(call);
  const owner = fn?.parent as AstNode | undefined;
  return (
    owner?.type === "CallExpression" &&
    getMethodName(owner) === "transaction" &&
    !fn!.async &&
    ((fn!.params as AstNode[]) ?? []).length === 0
  );
};

const PROMISE_MEMBERS = new Set(["then", "catch", "finally"]);

/** Is this call's result used on the spot as a plain value: `repo.find(id).name`, `!repo.find(id)`? */
const isUsedAsValue = (call: AstNode, ctx: DiagnosticContext): boolean => {
  const parent = call.parent as AstNode | undefined;
  if (parent?.type === "MemberExpression" && parent.object === call) return !PROMISE_MEMBERS.has(getMethodName(parent) ?? "");
  if (parent?.type === "UnaryExpression") return parent.operator === "!";
  if (parent?.type === "CallExpression" && parent.callee !== call) {
    const chained = getMethodName(parent.parent as AstNode);
    return getCalleeName(parent) === "expect" && chained !== "resolves" && chained !== "rejects";
  }
  if (parent?.type !== "VariableDeclarator" || parent.id?.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(parent.id);
  return (
    findDescendant(
      ctx.program,
      (n) =>
        n.type === "MemberExpression" &&
        n.object?.type === "Identifier" &&
        n.object.name === parent.id.name &&
        !PROMISE_MEMBERS.has(getMethodName(n) ?? "") &&
        ctx.scope.resolveIdentifier(n.object) === binding,
    ) !== null
  );
};

/**
 * Is this receiver a SYNCHRONOUS store? The file says so: it uses the results of
 * other calls on the same receiver as plain values and never awaits one. A
 * promise-returning repository used that way would not work at all.
 */
const isSynchronousReceiver = (receiver: string, ctx: DiagnosticContext): boolean => {
  const calls = collectDescendants(ctx.program, (n) => n.type === "CallExpression" && getReceiverName(n) === receiver);
  return !calls.some((c) => c.parent?.type === "AwaitExpression") && calls.some((c) => isUsedAsValue(c, ctx));
};

export const noMissingAwaitOnQuery = defineDiagnostic({
  id: "no-missing-await-on-query",
  title: "Floating database query (missing await)",
  severity: "error",
  category: "Bugs",
  tags: ["db", "async"],
  recommendation:
    "`await` the query (or `return` its promise, or chain `.then`/`.catch`). A bare query statement floats its promise: the write may not finish before you respond and a rejection becomes an unhandledRejection.",
  create: (ctx) => ({
    CallExpression: (node) => {
      const method = getMethodName(node);
      if (!method || !QUERY_METHODS.has(method)) return;

      const receiver = getReceiverName(node);
      if (!receiver || !(isDbReceiver(receiver) || isOnTransaction(node, ctx))) return;

      // Determine how the call's value is used. Skip a wrapping optional chain.
      let value: AstNode = node;
      let parent = node.parent as AstNode | null | undefined;
      if (parent?.type === "ChainExpression") {
        value = parent;
        parent = parent.parent;
      }
      if (!parent) return;

      // Floating only when the call *is* the whole expression statement — i.e.
      // not awaited (AwaitExpression), returned (ReturnStatement/arrow body),
      // assigned (VariableDeclarator/AssignmentExpression), chained (its parent
      // would be a MemberExpression), or voided (UnaryExpression).
      if (parent.type !== "ExpressionStatement" || parent.expression !== value) return;
      if (takesCallback(node) || isConnectionEventSetup(node, receiver)) return;
      if (isInSyncTransaction(node) || isSynchronousReceiver(receiver, ctx)) return;

      ctx.report(
        node,
        `\`${method}()\` is a floating query — its promise is never awaited, returned, or chained, so the write may not finish and a rejection goes unhandled.`,
      );
    },
  }),
});
