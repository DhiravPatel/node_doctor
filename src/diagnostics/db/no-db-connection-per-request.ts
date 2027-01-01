import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findEnclosingFunction, getCalleeName, getMethodName, getReceiverName, looksCallerControlled } from "../../core/ast.ts";
import { calleeSource } from "../../core/import-source.ts";
import { isDesktopApp, isOnRequestPath } from "../../core/request-path.ts";
import { collectDescendants } from "../../core/walk.ts";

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
 *
 * ## `createClient` of ClickHouse and Redis
 *
 * ❌ static async getRows(query) { const client = createClient({ url }); return (await client.query({ query })).json(); }
 * ✅ const client = createClient({ url });  // module scope
 * ✅ this.client = createClient({ url });   // kept, returned, passed on or closed
 *
 * Usually written in the helper that runs every query, which is nobody's handler, so this
 * one is judged by what the function does with the client and not by where it is called
 * from: only used, never kept and never closed. The harm is not a full pool either, so it
 * has its own text. A ClickHouse client drops its idle sockets after a few seconds; what it
 * costs is a new handshake per call, and no limit that all calls share. Measured: 7 such
 * helpers in three backends, called from 389 places.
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

/** Packages whose `createClient` opens connections. Supabase's, for one, only wraps `fetch`. */
const CLIENT_PACKAGES = new Map([
  ["@clickhouse/client", "clickhouse"],
  ["redis", "redis"],
  ["@redis/client", "redis"],
]);

const PER_CALL_MESSAGE = {
  clickhouse:
    "`createClient()` builds a new ClickHouse client every time this function runs. Each one has its own connections, so every call pays for a new handshake, and no limit is shared between calls that run at the same time.",
  redis:
    "`createClient()` builds a new Redis client every time this function runs, and nothing here closes it. Each call that connects leaves one more open connection behind, until Redis refuses new ones.",
};

/** Ends the client, or keeps it open on purpose. */
const ENDS_OR_KEEPS = /^(?:close|quit|disconnect|destroy|end|unref|duplicate|[ps]?subscribe)$/i;
/** `createClient().on("error", log).connect()` hands back the client itself. */
const RETURNS_CLIENT = /^(?:on|once|connect)$/;
/** Callbacks of these run as part of the call, not later. */
const RUNS_CALLBACK_NOW = /^(?:map|forEach|filter|reduce|flatMap|some|every|then|catch|finally)$/;

const SCRIPT_PATH = /(?:^|\/)(?:scripts?|commands|tests?)\//i;

/** Does this expression depend on a parameter? Then each call may connect somewhere else. */
const readsParameter = (expr: AstNode, ctx: DiagnosticContext, hops = 2): boolean =>
  collectDescendants(expr, (n) => n.type === "Identifier", undefined, true).some((id) => {
    if (id.parent?.type === "MemberExpression" && id.parent.property === id && !id.parent.computed) return false;
    if (id.parent?.type === "Property" && id.parent.key === id && !id.parent.shorthand) return false;
    const binding = ctx.scope.resolveIdentifier(id);
    if (binding?.kind === "param") return true;
    return hops > 0 && binding?.scopeKind === "function" && !!binding.initNode && binding.initNode !== expr && readsParameter(binding.initNode, ctx, hops - 1);
  });

/** `(async () => { … })()` at the top of a file runs once, and so does a `main` that only one line there calls. */
const runsOnce = (fn: AstNode, ctx: DiagnosticContext): boolean => {
  const isCalledAtTop = (n: AstNode): boolean => n.parent?.type === "CallExpression" && n.parent.callee === n && findEnclosingFunction(n) === null;
  if (isCalledAtTop(fn)) return true;
  const id = (fn.type === "FunctionDeclaration" ? fn.id : fn.parent?.type === "VariableDeclarator" ? fn.parent.id : null) as AstNode | null;
  if (id?.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(id);
  const uses = collectDescendants(ctx.program, (n) => n.type === "Identifier" && n.name === id.name && n !== id && ctx.scope.resolveIdentifier(n) === binding);
  const statement = (fn.type === "FunctionDeclaration" ? fn : fn.parent!.parent) as AstNode;
  return !String(statement.parent?.type).startsWith("Export") && uses.length === 1 && isCalledAtTop(uses[0]!);
};

/** Is this client made and used inside one function, and then neither kept, handed on nor closed? */
const isThrownAway = (create: AstNode, ctx: DiagnosticContext): boolean => {
  const fn = findEnclosingFunction(create);
  if (!fn || runsOnce(fn, ctx)) return false;
  let value = create;
  for (let up = value.parent as AstNode; ; up = value.parent as AstNode) {
    if (up.type === "AwaitExpression" || up.type === "ParenthesizedExpression") value = up;
    else if (up.type === "MemberExpression" && up.object === value && up.parent?.type === "CallExpression" && up.parent.callee === up) {
      const method = getMethodName(up) ?? "";
      if (!RETURNS_CLIENT.test(method)) return !ENDS_OR_KEEPS.test(method);
      value = up.parent;
    } else break;
  }
  const holder = value.parent as AstNode;
  // `await using client = createClient()` is closed at the end of the block.
  if (holder.type !== "VariableDeclarator" || holder.id?.type !== "Identifier" || /using/.test(String(holder.parent?.kind))) return false;
  const binding = ctx.scope.resolveIdentifier(holder.id);
  const uses = collectDescendants(fn, (n) => n.type === "Identifier" && n.name === holder.id.name && n !== holder.id && ctx.scope.resolveIdentifier(n) === binding);
  return (
    uses.length > 0 &&
    uses.every((use) => {
      const parent = use.parent as AstNode;
      const user = findEnclosingFunction(use);
      // A callback that runs later, such as a route, shares the client between its calls.
      if (user !== fn && !(user?.parent?.type === "CallExpression" && RUNS_CALLBACK_NOW.test(getMethodName(user.parent) ?? ""))) return false;
      if (parent.type === "MemberExpression") return parent.property === use || !ENDS_OR_KEEPS.test(getMethodName(parent) ?? "close");
      return parent.type === "CallExpression" && /^console\./.test(getCalleeName(parent) ?? "");
    })
  );
};

/** `conn = await createConnection(…)`, and `conn.end()` further on in the same function. */
const isClosedHere = (create: AstNode): boolean => {
  const made = create.parent?.type === "AwaitExpression" ? create.parent.parent : create.parent;
  const name = made?.type === "VariableDeclarator" ? made.id?.name : made?.type === "AssignmentExpression" ? made.left?.name : undefined;
  const fn = findEnclosingFunction(create);
  return !!fn && typeof name === "string" && collectDescendants(fn, (n) => n.type === "CallExpression" && getReceiverName(n) === name && /^(?:end|close|destroy|disconnect|\$disconnect|release)$/.test(getMethodName(n) ?? "")).length > 0;
};

export const noDbConnectionPerRequest = defineDiagnostic({
  id: "no-db-connection-per-request",
  title: "Database client/pool constructed per request",
  severity: "error",
  category: "Performance",
  tags: ["db", "performance"],
  recommendation:
    "Construct the client/pool once at module scope and reuse the singleton across requests (e.g. `const prisma = new PrismaClient();`). A per-request client opens a new connection every time and exhausts the pool.",
  // In a desktop app one person asks at a time, so one connection that is closed again fills no pool.
  refute: (node, { module, graph }) => isDesktopApp(module.filePath, graph) && isClosedHere(node),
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
        if (method === "createClient" && !SCRIPT_PATH.test(ctx.normalizedFilePath)) {
          const product = CLIENT_PACKAGES.get(calleeSource(node, ctx) ?? "") as keyof typeof PER_CALL_MESSAGE | undefined;
          if (!product || (node.arguments as AstNode[]).some((arg) => readsParameter(arg, ctx)) || !isThrownAway(node, ctx)) return;
          ctx.report(node, PER_CALL_MESSAGE[product], {
            severity: "warn",
            recommendation: "Create the client once, at module scope or on first use, and let every call use that one.",
          });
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
