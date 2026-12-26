import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getCalleeName, isFunctionLike } from "../../core/ast.ts";
import { collectDescendants } from "../../core/walk.ts";

/**
 * An `async` function passed as the executor of `new Promise(...)`.
 *
 * Why it matters: the Promise constructor ignores its executor's return value,
 * so it also ignores the promise an async executor returns — including its
 * rejection. Any error thrown *after the first `await`* rejects that ignored
 * promise, not the one you constructed, which then hangs unresolved forever (or
 * surfaces as an unhandledRejection). The executor's `resolve`/`reject` are the
 * only channel out, and a post-await throw bypasses them.
 *
 * ❌ new Promise(async (resolve, reject) => { const x = await load(); resolve(x); });
 * ✅ new Promise((resolve, reject) => { load().then(resolve, reject); });
 * ✅ (async () => { try { ... } catch (e) { ... } })();  // async IIFE, not an executor
 * ✅ new Promise(async (resolve, reject) => { try { … } catch (e) { reject(e); } });
 */

/**
 * Is the whole body one `try` whose `catch` hands the error to `reject`? Then nothing
 * can be thrown past the promise. The `catch` must start with that call: a statement
 * before it could throw, or return early. Statements beside the `try` could throw too.
 */
const rejectsEveryFailure = (executor: AstNode): boolean => {
  const reject = ((executor.params as AstNode[]) ?? [])[1];
  const body = executor.body as AstNode;
  if (reject?.type !== "Identifier" || body.type !== "BlockStatement" || (body.body as AstNode[]).length !== 1) return false;
  const only = (body.body as AstNode[])[0]!;
  if (only.type !== "TryStatement" || !only.handler) return false;
  // `finally { await release(); }` runs after the catch and may fail on its own.
  if (only.finalizer && collectDescendants(only.finalizer, (n) => ["CallExpression", "AwaitExpression", "ThrowStatement"].includes(n.type)).length > 0) return false;
  const first = ((only.handler.body?.body as AstNode[]) ?? [])[0];
  const call = first?.type === "ExpressionStatement" || first?.type === "ReturnStatement" ? ((first.expression ?? first.argument) as AstNode | null) : null;
  if (call?.type !== "CallExpression" || call.callee?.type !== "Identifier" || call.callee.name !== reject.name) return false;
  // `reject(describe(error))` could throw before it rejects; `reject(new Error(…))` does not.
  return (call.arguments as AstNode[]).every((a) => collectDescendants(a, (n) => n.type === "CallExpression" || n.type === "AwaitExpression", isFunctionLike, true).length === 0);
};

export const noAsyncExecutor = defineDiagnostic({
  id: "no-async-executor",
  title: "Async function passed as a Promise executor",
  severity: "error",
  category: "Bugs",
  tags: ["async"],
  recommendation:
    "Keep the executor synchronous and do the async work inside with explicit `resolve`/`reject` (`new Promise((resolve, reject) => { work().then(resolve, reject); })`), or drop the constructor and use an async IIFE wrapped in try/catch.",
  create: (ctx) => ({
    NewExpression: (node) => {
      if (getCalleeName(node) !== "Promise") return;
      const executor = (node.arguments as AstNode[])?.[0];
      if (!isFunctionLike(executor) || !executor.async || rejectsEveryFailure(executor)) return;
      ctx.report(
        executor,
        "Async function used as a Promise executor — the constructor ignores the returned promise, so any rejection thrown after the first `await` is swallowed and the Promise never settles.",
      );
    },
  }),
});
