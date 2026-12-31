import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { findAncestor, findEnclosingFunction, getMethodName } from "../../core/ast.ts";
import { isOnRequestPath } from "../../core/request-path.ts";
import { SYNC_IO_METHODS } from "../../core/signals.ts";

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
 * in microseconds. Outside a loop that is a warning, given once per function, and not
 * given at all where a heavier call in the same function is already reported.
 */

const ONE_QUESTION = new Set(["existsSync", "accessSync", "statSync", "lstatSync", "fstatSync", "mkdirSync", "unlinkSync", "rmdirSync", "renameSync", "chmodSync", "readlinkSync", "realpathSync"]);

const LOOPS = new Set(["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement", "DoWhileStatement"]);
const PER_ELEMENT = new Set(["map", "forEach", "filter", "some", "every", "find", "findIndex", "flatMap", "reduce"]);

/** Is this asked once per element of something? */
const isRepeated = (node: AstNode): boolean =>
  findAncestor(node, (n) => LOOPS.has(n.type) || (n.type === "CallExpression" && PER_ELEMENT.has(getMethodName(n) ?? ""))) !== null;

export const noSyncIoInRequestPath = defineDiagnostic({
  id: "no-sync-io-in-request-path",
  title: "Blocking synchronous I/O on a request path",
  severity: "error",
  category: "Performance",
  tags: ["event-loop", "fs", "performance"],
  recommendation:
    "Use the async form (`await fs.promises.readFile(...)`, `await execFile(...)`). The synchronous call blocks the single event-loop thread, freezing every concurrent request, the timers, and the liveness probe.",
  create: (ctx) => {
    const small = new Map<AstNode | null, { node: AstNode; method: string }>();
    const reported = new Set<AstNode | null>();
    return {
      CallExpression: (node) => {
        const method = getMethodName(node);
        if (!method || !SYNC_IO_METHODS.has(method)) return;
        if (!isOnRequestPath(node, ctx.requestHandlers)) return;
        const fn = findEnclosingFunction(node);
        if (ONE_QUESTION.has(method) && !isRepeated(node)) {
          if (!small.has(fn)) small.set(fn, { node, method });
          return;
        }
        reported.add(fn);
        ctx.report(
          node,
          `\`${method}\` runs synchronously on a request path and blocks the entire event loop for all concurrent requests.`,
        );
      },

      "Program:exit": () => {
        for (const [fn, { node, method }] of small) {
          if (reported.has(fn)) continue;
          ctx.report(
            node,
            `\`${method}\` runs synchronously on a request path. One call on a local disk is short, but every other request waits for it, and on a network or busy disk that wait is long. Only the first such call in a function is reported.`,
            { severity: "warn" },
          );
        }
      },
    };
  },
});
