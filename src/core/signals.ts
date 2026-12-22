/**
 * Shared vocabulary of "interesting" calls, centralized so diagnostics and the Phase B
 * effect summaries agree on one canonical list. Diagnostic-specific vocabulary stays
 * in the diagnostic file; only the cross-cutting sets live here.
 */

import type { AstNode } from "./types.ts";
import { getMethodName, rootObjectName } from "./ast.ts";

/** Synchronous, event-loop-blocking stdlib calls (method segment names). */
export const SYNC_IO_METHODS = new Set([
  // fs
  "readFileSync",
  "writeFileSync",
  "appendFileSync",
  "readdirSync",
  "statSync",
  "lstatSync",
  "fstatSync",
  "existsSync",
  "accessSync",
  "mkdirSync",
  "rmSync",
  "rmdirSync",
  "unlinkSync",
  "copyFileSync",
  "renameSync",
  "realpathSync",
  "readlinkSync",
  "truncateSync",
  "chmodSync",
  "opendirSync",
  // child_process
  "execSync",
  "execFileSync",
  "spawnSync",
  // crypto (deliberately slow KDFs)
  "pbkdf2Sync",
  "scryptSync",
  // zlib
  "gzipSync",
  "gunzipSync",
  "deflateSync",
  "inflateSync",
  "brotliCompressSync",
  "brotliDecompressSync",
]);

/** Shell-spawning execution APIs (a shell re-parses the string). */
const SHELL_EXEC = new Set(["exec", "execSync"]);
const CHILD_PROCESS_RECEIVERS = new Set(["child_process", "childProcess", "cp", "cproc", "require"]);

/**
 * Is this an `exec`/`execSync` on child_process, or the bare import? The method
 * name alone is not evidence: `/re/.exec(text)` is the commonest `exec` in
 * JavaScript, and `db.exec(sql)` runs no shell either.
 */
export const isShellExecCall = (call: AstNode): boolean => {
  if (!SHELL_EXEC.has(getMethodName(call) ?? "")) return false;
  if (call.callee?.type === "Identifier") return true;
  return CHILD_PROCESS_RECEIVERS.has(rootObjectName(call.callee as AstNode) ?? "");
};

/** Shell-free execution APIs (argument array, no re-parse). */
export const SAFE_EXEC = new Set(["execFile", "execFileSync", "spawn", "spawnSync"]);

/** Query-shaped ORM/driver method names (used with a db-shaped receiver). */
export const QUERY_METHODS = new Set([
  "findMany",
  "findFirst",
  "findUnique",
  "findFirstOrThrow",
  "findUniqueOrThrow",
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "deleteMany",
  "aggregate",
  "groupBy",
  "count",
  "query",
  "execute",
  "$queryRaw",
  "$executeRaw",
  "$queryRawUnsafe",
  "$executeRawUnsafe",
  "insert",
  "save",
  "findOne",
  "findOneBy",
  "findBy",
]);

/** Receiver-name fragments that suggest a database client (segment-aware). */
export const DB_RECEIVER_HINTS = [
  "db",
  "prisma",
  "knex",
  "sequelize",
  "mongoose",
  "repository",
  "repo",
  "orm",
  "client",
  "pool",
  "conn",
  "connection",
  "datasource",
  "em", // TypeORM EntityManager
  "queryRunner",
  "collection",
  "model",
];
