import { defineTextDiagnostic } from "../../core/text-scan.ts";
import {
  MIGRATION_FILE_GLOBS,
  analyzeMigration,
  inRegions,
  normalizeIdentifier,
  positionOf,
  splitStatements,
  splitTopLevel,
} from "./context.ts";
import { schemaBefore, type SchemaBefore } from "./history.ts";

/**
 * A migration that drops a table, drops a column, or truncates — outside a
 * down/rollback path.
 *
 * The failure mode is not that dropping is wrong; it is that dropping is
 * *irreversible against production data* and the rollback path usually does not
 * exist. The migration runs in the deploy pipeline, the data is gone before
 * anyone reads the diff, and the down migration — if there is one — can recreate
 * the empty table but never the rows. Dropping should be a deliberate, reviewed
 * decision, so this fires exactly once per destructive statement and stays
 * silent everywhere the intent is already explicit.
 *
 * Silent on: anything inside a down/rollback section (that is a down migration's
 * whole purpose), DROP INDEX (rebuildable from the schema), temp/scratch
 * tables the same migration created, and columns it introduced EARLIER in the
 * same migration (the rename-copy-drop swap) or that are named as scratch
 * (`tmp_*`, `*_tmp`). Silent as well when an earlier statement copied the data:
 * `INSERT INTO new SELECT … FROM old` before `DROP TABLE old`, which is the only way
 * SQLite can change a column, or `UPDATE t SET b = a` before dropping `a`. A copy
 * with a filter leaves rows behind and does not count. Silent too on `DROP … IF EXISTS` of
 * something an earlier migration in the folder dropped already (see `history.ts`).
 *
 * The columns a file drops from one table are one decision, so they are one finding. A drop that precedes a re-add of the same name is a
 * replacement and still fires.
 *
 * ❌ ALTER TABLE users DROP COLUMN legacy_email;
 * ✅ -- Down
 *    DROP TABLE IF EXISTS users;
 * ✅ CREATE TEMP TABLE tmp_backfill (...); DROP TABLE tmp_backfill;
 * ✅ DROP INDEX idx_users_email;
 */

/** `DROP TABLE` but never `DROP TABLESPACE`; the temp keyword is captured to gate on. */
const DROP_TABLE_RE = /\bDROP\s+(?:(TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\b\s*(IF\s+EXISTS\b\s*)?([^\s;(,]*)/gi;
/** Only the explicit `DROP COLUMN` form — MySQL's bare `DROP col` is ambiguous with DROP CONSTRAINT. */
const DROP_COLUMN_RE = /\bDROP\s+COLUMN\b\s*(IF\s+EXISTS\b\s*)?([^\s;(,]*)/gi;
const TRUNCATE_RE = /\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([^\s;(,]*)/gi;
const CREATE_TABLE_RE =
  /\bCREATE\s+(?:GLOBAL\s+|LOCAL\s+)?(?:TEMP\s+|TEMPORARY\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(;]+)/gi;
const ALTER_TABLE_RE = /^\s*ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?([^\s(;]+)/i;

/**
 * Statements that INTRODUCE a column. A column this migration added, or renamed
 * an existing column to, holds nothing the migration did not just put there —
 * the classic swap is `RENAME COLUMN type TO type_old; ADD COLUMN type …;
 * UPDATE … SET type = type_old; DROP COLUMN type_old`, and n8n's key migration
 * is `CHANGE tagId tmp_tagId int; … DROP COLUMN tmp_tagId`. Both were reported
 * as unrecoverable data loss. `ADD CONSTRAINT/INDEX/KEY/…` are not columns.
 */
const ADD_COLUMN_RE =
  /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?!(?:CONSTRAINT|INDEX|KEY|UNIQUE|PRIMARY|FOREIGN|CHECK|FULLTEXT|SPATIAL|PARTITION)\b)([^\s;(,]+)/gi;
const RENAME_COLUMN_RE = /\bRENAME\s+COLUMN\s+[^\s;]+\s+TO\s+([^\s;,]+)/gi;
const CHANGE_COLUMN_RE = /\bCHANGE\s+(?:COLUMN\s+)?[^\s;]+\s+([^\s;,]+)/gi;

/** Names that read as scratch storage rather than a durable table. */
const SCRATCH_NAME_RE = /^(?:tmp|temp)[_.]|_(?:tmp|temp)$|^pg_temp\b/i;

/** `INSERT INTO other (…) SELECT list FROM source`, with nothing after the source. */
const COPY_TABLE_RE = /\bINSERT\s+(?:OR\s+\w+\s+)?INTO\b[\s\S]*?\bSELECT\b([\s\S]*?)\bFROM\s+([^\s;(,]+)([\s\S]*)$/i;
const UPDATE_RE = /^\s*UPDATE\s+(?:ONLY\s+)?([^\s;(,]*?)\s*\bSET\b([\s\S]*)$/i;
/** An expression that keeps only a fact about the value, not the value. */
const LOSSY_RE = /\bIS\s+(?:NOT\s+)?NULL\b|\bCASE\b|\b(?:COUNT|LENGTH|MD5|EXISTS)\s*\(|[<>=]/i;

/** What a migration copied out, and where. */
interface Copies {
  tables: Map<string, number>;
  /** `table.column`, or `table.*` when the whole row was selected. */
  columns: Map<string, number>;
}

const selectedColumn = (item: string): string => normalizeIdentifier(item.trim().split(/\s+/)[0] ?? "");

const recordCopies = (text: string, offset: number, copies: Copies): void => {
  const note = (map: Map<string, number>, key: string): void => {
    if (!map.has(key)) map.set(key, offset);
  };
  // The patterns below look ahead from many places. No hand-written copy is this long.
  if (text.length > 10_000) return;
  const copy = COPY_TABLE_RE.exec(text);
  if (copy) {
    if (copy[3]!.trim().length > 0) return; // WHERE, JOIN, LIMIT: some rows stay behind
    const source = normalizeIdentifier(copy[2]!);
    note(copies.tables, source);
    for (const item of splitTopLevel(copy[1]!)) note(copies.columns, `${source}.${selectedColumn(item)}`);
    return;
  }
  const update = UPDATE_RE.exec(text);
  if (!update) return;
  const table = normalizeIdentifier(update[1] ?? "");
  const [assignments = "", filter = ""] = update[2]!.split(/\bWHERE\b/i);
  if (/\bFROM\b/i.test(assignments)) return;
  const kept = /^\s*(\S+)\s+IS\s+NOT\s+NULL\s*$/i.exec(filter)?.[1];
  for (const assignment of splitTopLevel(assignments)) {
    const equals = assignment.indexOf("=");
    const value = assignment.slice(equals + 1);
    if (equals === -1 || LOSSY_RE.test(value)) continue;
    for (const word of value.match(/\w+/g) ?? []) {
      const column = word.toLowerCase();
      if (filter.trim() && (kept === undefined || normalizeIdentifier(kept) !== column)) continue;
      note(copies.columns, `${table}.${column}`);
    }
  }
};

const builderLabel: Record<string, string> = {
  dropTable: "drops a table",
  dropTableIfExists: "drops a table",
  dropSchema: "drops a schema",
  dropSchemaIfExists: "drops a schema",
  dropColumn: "drops a column",
  dropColumns: "drops columns",
  truncate: "truncates a table",
};

export const migrationDestructiveWithoutGuard = defineTextDiagnostic({
  id: "migration-destructive-without-guard",
  title: "Destructive migration outside a rollback path",
  severity: "error",
  category: "Reliability",
  confidence: "high",
  tags: ["migration", "database", "data-loss"],
  files: MIGRATION_FILE_GLOBS,
  maxBytes: 512 * 1024,
  recommendation:
    "Split the destructive step into its own reviewed migration and stage it: stop writing the column in application code, deploy, verify nothing reads it, then drop it. Keep a restorable copy (a dated backup or a renamed table) until the drop is confirmed safe, and make sure the down migration can actually recreate what it removed.",
  scan: (ctx) => {
    const file = analyzeMigration(ctx.normalizedFilePath, ctx.content);
    if (!file) return;

    // Tables this migration creates itself are scratch space: dropping them
    // destroys nothing that existed before the migration ran.
    const createdHere = new Set<string>();
    for (const unit of file.units) {
      const re = new RegExp(CREATE_TABLE_RE.source, CREATE_TABLE_RE.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(unit.text)) !== null) {
        // A CREATE in the rollback restores what `up` dropped; it does not make it scratch.
        if (!inRegions(file.downRegions, unit.base + m.index)) createdHere.add(normalizeIdentifier(m[1]!));
      }
    }

    const report = (offset: number, message: string): void => {
      if (inRegions(file.downRegions, offset)) return;
      const { line, column } = positionOf(file.lineStarts, offset);
      ctx.report({ line, column, message });
    };

    const isScratch = (name: string): boolean =>
      name.length === 0 ? false : SCRATCH_NAME_RE.test(name) || createdHere.has(name);

    // Columns this migration introduces, keyed `table.column` (or `.column` when
    // the table is not statically known), with the offset they appear at — a
    // column dropped BEFORE it is re-added is a replacement and loses data.
    const introduced = new Map<string, number>();
    const copies: Copies = { tables: new Map(), columns: new Map() };
    for (const unit of file.units) {
      for (const stmt of splitStatements(unit.text)) {
        const start = unit.base + stmt.start;
        if (!inRegions(file.downRegions, start)) recordCopies(stmt.text, start, copies);
        const alter = ALTER_TABLE_RE.exec(stmt.text);
        const table = alter ? normalizeIdentifier(alter[1]!) : "";
        for (const source of [ADD_COLUMN_RE, RENAME_COLUMN_RE, CHANGE_COLUMN_RE]) {
          const re = new RegExp(source.source, source.flags);
          let m: RegExpExecArray | null;
          while ((m = re.exec(stmt.text)) !== null) {
            const column = normalizeIdentifier(m[1] ?? "");
            if (!column) continue;
            const offset = unit.base + stmt.start + m.index;
            for (const key of [`${table}.${column}`, `.${column}`]) {
              if (!introduced.has(key)) introduced.set(key, offset);
            }
          }
        }
      }
    }
    const introducedBefore = (table: string, column: string, offset: number): boolean => {
      const at = introduced.get(table ? `${table}.${column}` : `.${column}`);
      return at !== undefined && at < offset;
    };

    const copiedBefore = (map: Map<string, number>, key: string, offset: number): boolean => {
      const copied = map.get(key);
      return copied !== undefined && copied < offset;
    };
    const columnCopiedBefore = (table: string, column: string, offset: number): boolean =>
      copiedBefore(copies.columns, `${table}.${column}`, offset) || copiedBefore(copies.columns, `${table}.*`, offset);

    let history: SchemaBefore | null | undefined;
    const before = (): SchemaBefore | null => (history === undefined ? (history = schemaBefore(ctx.filePath, ctx.content)) : history);
    const droppedColumns = new Map<string, { offset: number; labels: string[] }>();

    for (const unit of file.units) {
      for (const stmt of splitStatements(unit.text)) {
        const at = (index: number): number => unit.base + stmt.start + index;

        const dropTable = new RegExp(DROP_TABLE_RE.source, DROP_TABLE_RE.flags);
        let m: RegExpExecArray | null;
        while ((m = dropTable.exec(stmt.text)) !== null) {
          if (m[1]) continue; // explicitly TEMP/TEMPORARY/UNLOGGED
          const name = normalizeIdentifier(m[3] ?? "");
          if (m[2] && name && before()?.isTableGone(name)) continue;
          if (isScratch(name) || (name && copiedBefore(copies.tables, name, at(m.index)))) continue;
          report(
            at(m.index),
            `Migration drops table ${name ? `\`${name}\`` : "(name not statically known)"} outside a down/rollback section — the rows are unrecoverable once this deploys.`,
          );
        }

        const truncate = new RegExp(TRUNCATE_RE.source, TRUNCATE_RE.flags);
        while ((m = truncate.exec(stmt.text)) !== null) {
          const name = normalizeIdentifier(m[1] ?? "");
          if (isScratch(name)) continue;
          report(
            at(m.index),
            `Migration truncates table ${name ? `\`${name}\`` : "(name not statically known)"} outside a down/rollback section — every row is deleted with no rollback path.`,
          );
        }

        const alter = ALTER_TABLE_RE.exec(stmt.text);
        const target = alter ? normalizeIdentifier(alter[1]!) : "";
        // Dropping a column from a table this migration just created is a no-op
        // against production data.
        if (target.length > 0 && createdHere.has(target)) continue;
        const dropColumn = new RegExp(DROP_COLUMN_RE.source, DROP_COLUMN_RE.flags);
        while ((m = dropColumn.exec(stmt.text)) !== null) {
          const name = normalizeIdentifier(m[2] ?? "");
          if (m[1] && target && name && before()?.isColumnGone(target, name)) continue;
          if (name && (SCRATCH_NAME_RE.test(name) || introducedBefore(target, name, at(m.index)))) continue;
          if (name && columnCopiedBefore(target, name, at(m.index))) continue;
          if (inRegions(file.downRegions, at(m.index))) continue;
          const label = target && name ? `\`${target}.${name}\`` : name ? `\`${name}\`` : "(name not statically known)";
          // Without a table name two drops may be about two tables.
          const key = target || `@${at(m.index)}`;
          const same = droppedColumns.get(key);
          if (same) same.labels.push(label);
          else droppedColumns.set(key, { offset: at(m.index), labels: [label] });
        }
      }
    }
    for (const { offset, labels } of droppedColumns.values()) {
      report(
        offset,
        `Migration drops column${labels.length > 1 ? "s" : ""} ${labels.join(", ")} outside a down/rollback section — the values are unrecoverable once this deploys.`,
      );
    }

    for (const call of file.builderCalls) {
      const label = builderLabel[call.name];
      if (!label) continue;
      report(
        call.offset,
        `Migration ${label} via \`${call.name}()\` outside a down/rollback section — the data is unrecoverable once this deploys.`,
      );
    }
  },
});
