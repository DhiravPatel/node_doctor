import { defineDiagnostic } from "../../core/types.ts";
import { getMethodName } from "../../core/ast.ts";
import { isDesktopApp, isOnRequestPath } from "../../core/request-path.ts";
import { SYNC_IO_METHODS } from "../../core/signals.ts";
import { adviceFor, weighSyncCalls, type SyncCall } from "../../core/sync-io.ts";

/**
 * A blocking synchronous call (`*Sync` fs/child_process/crypto/zlib) on a
 * request path.
 *
 * Why it matters: Node runs your JavaScript on one thread. A synchronous read
 * inside a handler does not block "this request" — it blocks **every** concurrent
 * request, the timers, and the health check the orchestrator uses to decide
 * whether to kill the pod. The same call at module scope is a correct one-time
 * boot cost. Identical node, opposite verdict based on position.
 *
 * ❌ app.get("/r", (req, res) => { const t = fs.readFileSync("x", "utf8"); … })
 * ✅ const config = JSON.parse(fs.readFileSync("./config.json", "utf8")); // module scope
 *
 * Fires when: a `*Sync` sink is on a request path.
 * Stays silent when: the call is at module scope or in a non-handler function.
 *
 * `existsSync` and its like ask the file system one question, which a local disk answers
 * in microseconds, less than awaiting the async form costs. So it is reported only when it
 * is repeated in a loop. What is read once and kept (`if (cached) return cached;`) is not reported (see `core/sync-io.ts`).
 * Nor is a single read or write in an Electron app, which serves the person at the screen.
 */

export const noSyncIoInRequestPath = defineDiagnostic({
  id: "no-sync-io-in-request-path",
  title: "Blocking synchronous I/O on a request path",
  severity: "error",
  category: "Performance",
  tags: ["event-loop", "fs", "performance"],
  recommendation:
    "Use the async form (`await fs.promises.readFile(...)`, `await execFile(...)`). The synchronous call blocks the single event-loop thread, freezing every concurrent request, the timers, and the liveness probe.",
  refute: (node, { module, graph }) =>
    isDesktopApp(module.filePath, graph) && weighSyncCalls([{ node, method: getMethodName(node) ?? "" }], module.scope, true).length === 0,
  create: (ctx) => {
    const calls: SyncCall[] = [];
    return {
      CallExpression: (node) => {
        const method = getMethodName(node);
        if (method && SYNC_IO_METHODS.has(method) && isOnRequestPath(node, ctx.requestHandlers)) calls.push({ node, method });
      },

      "Program:exit": () => {
        for (const call of weighSyncCalls(calls, ctx.scope)) {
          const advice = adviceFor(call, ctx.scope);
          ctx.report(call.node, `\`${call.method}\` runs synchronously on a request path and blocks the entire event loop for all concurrent requests.`, advice ? { recommendation: advice } : undefined);
        }
      },
    };
  },
});
