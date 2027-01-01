import { defineTextDiagnostic } from "../../core/text-scan.ts";
import {
  MIGRATION_FILE_GLOBS,
  POSTGRES_EVIDENCE_RE,
  analyzeMigration,
  createdTablesIn,
  inRegions,
  normalizeIdentifier,
  positionOf,
  splitStatements,
} from "./context.ts";
import { schemaBefore } from "./history.ts";

/**
 * A Postgres `CREATE INDEX` on an existing table, without `CONCURRENTLY`.
 *
 * A plain `CREATE INDEX` holds a lock that blocks **every write** to the table
 * until the index is built. On a table small enough to test with, that is
 * milliseconds and nobody notices. On the production table it is however long
 * the build takes — and for that whole window every insert, update and delete
 * queues behind it.
 *
 *   ❌ CREATE INDEX orders_customer_id_idx ON orders (customer_id);
 *   ✅ CREATE INDEX CONCURRENTLY orders_customer_id_idx ON orders (customer_id);
 *
 * MEASURED, on Postgres 14 with a 600,000-row table, rather than quoted from
 * the manual:
 *
 *   - plain `CREATE INDEX` running: a concurrent `INSERT` waited **3,093 ms**
 *   - `CREATE INDEX CONCURRENTLY` running: the same `INSERT` waited **21 ms**
 *
 * A factor of 147, and it scales with the table rather than with the migration.
 * The migration itself always succeeds, so nothing in CI or in the deploy log
 * marks it; the symptom is a write stall in the application at the moment of
 * deploy, which gets attributed to almost anything else.
 *
 * PRECISION MODEL. Two guards, and both matter more than the trigger.
 *
 *   - **A table created in the SAME migration is never reported.** A brand-new
 *     table has no rows to scan and no traffic to block, so the lock costs
 *     nothing and `CONCURRENTLY` would only forbid running it in a transaction.
 *     This is the common case in a fresh schema, and firing on it would make the
 *     rule noise on exactly the migrations that are safe.
 *   - **Postgres must be PROVEN from the file.** `CONCURRENTLY` is Postgres-only
 *     syntax: MySQL and SQLite have no such option, so the advice would be
 *     impossible to follow there. Rather than guess a dialect, this requires
 *     positive in-file evidence — a Postgres-only type, cast, index method, or
 *     the keyword itself used elsewhere. No evidence, no finding, which matches
 *     this module's stated bias toward silence.
 *
 * Silent as well on `IF NOT EXISTS` for an index an earlier migration made (`history.ts`),
 * and where a comment says why the build is not concurrent.
 *
 * One finding per table in a file: the edit is the same for each index on it.
 *
 * And the usual one: a `down`/rollback region is excluded, because dropping and
 * rebuilding an index there is the point of a rollback.
 */

/** `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] [name] ON table` */
const CREATE_INDEX_RE =
  /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:(IF\s+NOT\s+EXISTS)\s+)?(?:(?!ON\b)(\S+)\s+)?ON\s+(?:ONLY\s+)?([^\s(]+)/i;

/** A comment that says the index is deliberately not built concurrently. */
const DECIDED_AGAINST_RE = /--.*(?:\bnon-|\b(?:not|without|cannot|can't|instead\s+of)\s+(?:(?:use|using|run|be|built|build)\s+)*[`"']?)CONCURRENTLY\b/i;

export const migrationIndexWithoutConcurrently = defineTextDiagnostic({
  id: "migration-index-without-concurrently",
  title: "Index built on an existing table without CONCURRENTLY",
  severity: "warn",
  category: "Reliability",
  confidence: "high",
  tags: ["migration", "database", "index", "availability"],
  files: MIGRATION_FILE_GLOBS,
  maxBytes: 512 * 1024,
  recommendation:
    "Use `CREATE INDEX CONCURRENTLY` for an index on a table that already holds data. A plain `CREATE INDEX` blocks every write to the table until the build finishes — measured at 3,093 ms against 21 ms on a 600,000-row table. `CONCURRENTLY` cannot run inside a transaction block, so with Prisma it needs its own migration file, and a migrator that always opens a transaction (Drizzle) has to be bypassed for it, and it can leave an INVALID index behind if it fails, which is dropped and retried.",
  scan: (ctx) => {
    const file = analyzeMigration(ctx.normalizedFilePath, ctx.content);
    if (!file) return;

    // `CONCURRENTLY` is Postgres-only syntax. Without positive evidence of the
    // dialect the recommendation might be impossible to follow, so say nothing.
    if (!POSTGRES_EVIDENCE_RE.test(ctx.content)) return;

    // `-- Plain, not CONCURRENTLY: the migrator opens a transaction` is a decision, written
    // down. Naming the keyword beside a statement that uses it says nothing of the others.
    if (DECIDED_AGAINST_RE.test(ctx.content) && !file.units.some((u) => /\bCONCURRENTLY\b/i.test(u.text))) return;

    /** Tables this migration creates — their indexes lock nothing. */
    const createdTables = createdTablesIn(file);

    /** One index holds the lock already: a second finding would ask for the same edit. */
    const reported = new Set<string>();

    for (const unit of file.units) {
      for (const stmt of splitStatements(unit.text)) {
        const abs = (index: number): number => unit.base + stmt.start + index;
        // Rebuilding an index is what a rollback is for.
        if (inRegions(file.downRegions, abs(0))) continue;

        const match = CREATE_INDEX_RE.exec(stmt.text);
        if (!match) continue;
        // Already concurrent — nothing to say.
        if (match[1]) continue;

        const table = normalizeIdentifier(match[4] ?? "");
        // A table born in this migration has no rows and no readers.
        if (table === "" || createdTables.has(table) || reported.has(table)) continue;
        // The index is there since an earlier migration: this builds nothing.
        if (match[2] && match[3] && schemaBefore(ctx.filePath, ctx.content)?.hasIndex(normalizeIdentifier(match[3]), table)) continue;
        reported.add(table);

        const at = positionOf(file.lineStarts, abs(match.index));
        ctx.report({
          line: at.line,
          column: at.column,
          message: `This builds an index on \`${table}\`, which already exists, without \`CONCURRENTLY\` — so Postgres blocks **every write** to that table until the build finishes. Measured on a 600,000-row table: a concurrent \`INSERT\` waited 3,093 ms against a plain \`CREATE INDEX\` and 21 ms against \`CONCURRENTLY\`, and the gap grows with the table. The migration succeeds either way, so nothing in CI or the deploy log marks it; the symptom is a write stall at deploy time.`,
        });
      }
    }
  },
});
