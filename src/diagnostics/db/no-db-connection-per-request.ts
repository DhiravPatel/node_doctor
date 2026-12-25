import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getMethodName, getReceiverName, looksCallerControlled } from "../../core/ast.ts";
import { calleeSource } from "../../core/import-source.ts";
import { isOnRequestPath } from "../../core/request-path.ts";

/**
 * A database client, pool, or connection constructed on the request path.
 *
 * Why it matters: a client/pool is meant to be a long-lived, shared singleton
 * that owns a bounded set of TCP connections. Constructing a fresh one inside a
 * handler means every request opens (and usually leaks) a new connection —
 * within seconds the database's `max_connections` is exhausted and every query,
 * including the health check, starts failing. The exact same constructor at
 * module scope is the correct one-time cost. Position flips the verdict.
 *
 * ❌ app.post("/u", (req, res) => { const db = new PrismaClient(); ... })
 * ❌ router.get("/x", async (req, res) => { const pool = new Pool(cfg); ... })
 * ✅ const prisma = new PrismaClient();  // module scope, reused per request
 * ✅ app.post("/u", (req, res) => prisma.user.create({ data: req.body }));
 *
 * Fires when: a client/pool constructor or connect() call is on a request path.
 * Stays silent when: the construction is at module scope or a non-handler; the class
 * comes from a package that is not a database driver (`new Client()` from
 * `ssh2-sftp-client`, `net.createConnection()`); or the address or user to connect with is in
 * the request, as in a "test these credentials" endpoint, where there is nothing to share.
 */

/** Constructor names that create a DB client/pool holding connections. */
const CLIENT_CTORS = new Set(["PrismaClient", "Pool", "Client"]);

/** Factory functions that create a DB pool/connection. */
const CLIENT_FACTORIES = new Set(["createPool", "createConnection"]);

/** `Client` and `createConnection` are ordinary names; these packages make them a database's. */
const DB_PACKAGE_RE =
  /^(?:pg|pg-pool|pg-native|mysql|mysql2|mysql2\/promise|promise-mysql|mariadb|oracledb|mssql|tedious|cassandra-driver|better-sqlite3|typeorm|mongoose|mongodb|knex|@prisma\/.+|@neondatabase\/.+|@vercel\/postgres|@planetscale\/.+|@libsql\/.+|@clickhouse\/.+|@elastic\/.+|@opensearch-project\/.+)$/;

/** A relative path, an alias or `@acme/db` may re-export a driver, so only a clearly unrelated package rules one out. */
const isOtherPackage = (source: string | null): boolean =>
  source !== null && /^(?:node:)?(?:@[\w.-]+\/)?[\w.-]+(?:\/.*)?$/.test(source) && !source.startsWith(".") && !source.startsWith("@/") && !DB_PACKAGE_RE.test(source) && !/db|sql|postgres|mongo|database|prisma|orm/i.test(source);

const TARGET_KEYS = /^(?:host|hostname|server|user|username|connectionString|uri|url)$/;

export const noDbConnectionPerRequest = defineDiagnostic({
  id: "no-db-connection-per-request",
  title: "Database client/pool constructed inside a handler",
  severity: "error",
  category: "Performance",
  tags: ["db", "performance"],
  recommendation:
    "Construct the client/pool once at module scope and reuse the singleton across requests (e.g. `const prisma = new PrismaClient();`). A per-request client opens a new connection every time and exhausts the pool.",
  create: (ctx) => {
    const flag = (node: AstNode, what: string): void => {
      if (!isOnRequestPath(node, ctx.requestHandlers)) return;
      if (getMethodName(node) !== "PrismaClient" && isOtherPackage(calleeSource(node, ctx))) return;
      const options = (node.arguments as AstNode[])[0];
      const target = options?.type === "ObjectExpression" ? (options.properties as AstNode[]).filter((p) => p.type === "Property" && TARGET_KEYS.test(String(p.key?.name ?? p.key?.value))) : [];
      if (target.some((p) => looksCallerControlled(p.value, ctx.taintedBindings))) return;
      ctx.report(
        node,
        `${what} is constructed on the request path — a new database connection per request exhausts the pool. Build it once at module scope and reuse it.`,
      );
    };

    return {
      NewExpression: (node) => {
        const ctor = getMethodName(node);
        if (!ctor || !CLIENT_CTORS.has(ctor)) return;
        flag(node, `\`new ${ctor}()\``);
      },
      CallExpression: (node) => {
        const method = getMethodName(node);
        if (!method) return;
        if (CLIENT_FACTORIES.has(method)) {
          flag(node, `\`${method}()\``);
          return;
        }
        // mongoose.connect(...) — opening the shared connection per request.
        if (method === "connect" && getReceiverName(node) === "mongoose") {
          flag(node, "`mongoose.connect()`");
        }
      },
    };
  },
});
