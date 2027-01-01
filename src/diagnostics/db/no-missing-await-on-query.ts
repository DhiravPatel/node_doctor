import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import {
  findAncestor,
  findEnclosingFunction,
  getCalleeName,
  getMethodName,
  getReceiverName,
  isFunctionLike,
  unwrapChain,
} from "../../core/ast.ts";
import { isDbReceiver, isTransactionHandle } from "../../core/db-receiver.ts";
import { isOnDatabase, mayBeWrapper, queryProofOf, rootOf } from "../../core/query-calls.ts";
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
 * ❌ const helper = new MongoHelper("users"); helper.updateOne(filter, row);   // the class says it is a query
 * ❌ const token = helper.getUserToken(id);   // and `token` is never read
 *
 * Fires when: a `QUERY_METHODS` call on a db-shaped receiver, or on the connection an
 * `async` transaction callback is handed, is a standalone ExpressionStatement.
 * So is a method of the project's own class, once the class shows that it is `async` and runs
 * a query (`refute` drops every other one), and a query put into a variable nothing reads.
 * Stays silent when: awaited, returned, chained, assigned, or voided; or when
 * the call returns no promise — it takes a callback, the store is synchronous, or the
 * project's own method behind it returns nothing (`refute`). For a wrapper and an unread
 * variable also when the code says that it is meant to run on its own: in a comment next to
 * the call or above its function, by writing to a log, or by running it from a timer.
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

/**
 * `insert(row: Project): void { this.db.prepare(sql).run(row); }`: the project's own method,
 * which is not `async` and returns nothing, so its caller has nothing to wait for.
 */
const givesNoPromise = (fn: AstNode | null | undefined): boolean =>
  fn?.body?.type === "BlockStatement" && !fn.async && !fn.generator && findDescendant(fn.body as AstNode, (n) => n.type === "ReturnStatement" && !!n.argument, isFunctionLike) === null;

/** `// fire and forget`, `// don't block the response`: not waiting is the point. */
const ON_ITS_OWN_RE = /\b(?:fire[- ]?(?:and|&|n)[- ]?forget|(?:in|the) (?:the )?background|background|non[- ]?blocking|best[- ]effort|(?:don'?t|do not|not|without|no need to|never) (?:\w+ )?(?:await(?:ing|ed)?|wait(?:ing)?|block(?:ing)?)|async(?:hronously)?|on purpose|intentional(?:ly)?|deliberate(?:ly)?)\b/i;

/** Runs by itself: nobody could wait for what it starts. */
const DETACHED = new Set(["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "nextTick"]);

/** `auditLog.insertOne(…)`, `logger.save(…)`: a line noted down for later, which nothing waits for on purpose. */
const IS_RECORD_RE = /(?:^|\.)(?:\w*(?:Logs?|Logger|Audit|Metrics|Analytics)(?:Helper|Service|Repository|Collection|Model)?|logs?|logger|audit|metrics|analytics)\.\w+$/;

/** A comment belongs to the code next to it. Files can be long, so text further off is not even read. */
const FURTHEST_COMMENT = 2_000;

/** Does the code say, in words or by its shape, that nobody is to wait for this? */
const isMeantToFloat = (call: AstNode, ctx: DiagnosticContext): boolean => {
  const fn = findEnclosingFunction(call)!;
  const caller = fn.parent as AstNode | undefined;
  if (caller?.type === "CallExpression" && DETACHED.has((getCalleeName(caller) ?? "").split(".").pop()!)) return true;
  const own = (caller?.type === "MethodDefinition" || caller?.type === "PropertyDefinition" ? caller : fn) as AstNode;
  const statement = findAncestor(call, (n) => /Statement$|^VariableDeclaration$/.test(n.type)) ?? call;
  const between = (from: number, to: number): string => ctx.sourceText.slice(from, to).replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "");
  const isAbove = (end: number, start: number): boolean => end <= start && start - end < FURTHEST_COMMENT && /^[\s\w=(:]*$/.test(between(end, start));
  const isBehind = (start: number): boolean => start >= call.end && start - call.end < FURTHEST_COMMENT && !between(call.end, start).includes("\n");
  return ctx.comments.some((c) => ON_ITS_OWN_RE.test(c.value) && (isAbove(c.end, own.start) || isAbove(c.end, statement.start) || isBehind(c.start)));
};

/** `const row = query()` with `row` never mentioned again. */
const isNeverRead = (declarator: AstNode, ctx: DiagnosticContext): boolean => {
  const id = declarator.id as AstNode;
  if (id.type !== "Identifier" || id.name.startsWith("_") || declarator.parent?.parent?.type === "ExportNamedDeclaration") return false;
  const binding = ctx.scope.resolveIdentifier(id);
  // Declared in this function, so read nowhere else. Files can be long: look no further.
  return !!binding && findDescendant(findEnclosingFunction(declarator)!.body as AstNode, (n) => n.type === "Identifier" && n.name === id.name && n !== id && ctx.scope.resolveIdentifier(n) === binding) === null;
};

const isNamedQuery = (call: AstNode): boolean => QUERY_METHODS.has(getMethodName(call) ?? "");

/** A wrapper's method as a statement of its own, or any query whose promise ends in a variable nothing reads. */
const reportUnwaited = (call: AstNode, method: string, named: boolean, ctx: DiagnosticContext): void => {
  const parent = (call.parent?.type === "ChainExpression" ? call.parent.parent : call.parent) as AstNode | undefined;
  const isStatement = parent?.type === "ExpressionStatement";
  if (!isStatement && (parent?.type !== "VariableDeclarator" || unwrapChain(parent.init as AstNode) !== call)) return;
  // A function that is not async may be handing its work to somebody else's schedule.
  if (findEnclosingFunction(call)?.async !== true || takesCallback(call)) return;
  if (!named && !mayBeWrapper(call, ctx)) return;
  if (IS_RECORD_RE.test(getCalleeName(call) ?? "") || isMeantToFloat(call, ctx)) return;
  if (!isStatement && !isNeverRead(parent!, ctx)) return;
  const receiver = getReceiverName(call);
  if (named && receiver && isSynchronousReceiver(receiver, ctx)) return;
  // TypeORM's `repository.create(row)` builds an object and sends nothing.
  if (named && method === "create" && /repo|manager|(?:^|\.)em$/i.test(receiver ?? "")) return;
  ctx.report(
    call,
    isStatement
      ? `\`${method}()\` runs a database query, and nothing waits for it: the code goes on, and can answer that all went well, before the query is done, and it never learns whether the query worked. \`await\` it.`
      : `\`${method}()\` starts a database query, and \`${parent!.id.name}\`, which holds its promise, is never read: neither the result nor a failure reaches this code. \`await\` it if the query matters here, or remove it.`,
  );
};

export const noMissingAwaitOnQuery = defineDiagnostic({
  id: "no-missing-await-on-query",
  title: "Floating database query (missing await)",
  severity: "error",
  category: "Bugs",
  tags: ["db", "async"],
  recommendation:
    "`await` the query (or `return` its promise, or chain `.then`/`.catch`). A bare query statement floats its promise: the write may not finish before you respond and a rejection becomes an unhandledRejection.",
  refute: (node, { module, graph, settles }) => {
    if (isNamedQuery(node) && isOnDatabase(node, module)) return givesNoPromise(graph.resolveCall(node, module.filePath)?.fn);
    return !queryProofOf(graph, settles).givesQueryPromise(node, module);
  },
  create: (ctx) => ({
    CallExpression: (node) => {
      const method = getMethodName(node);
      if (!method) return;

      const receiver = getReceiverName(node);
      const named = isNamedQuery(node) && !!receiver && (isDbReceiver(receiver) || isOnTransaction(node, ctx));
      const unread = !named || node.parent?.type === "VariableDeclarator";
      if (unread) return reportUnwaited(node, method, named, ctx);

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
