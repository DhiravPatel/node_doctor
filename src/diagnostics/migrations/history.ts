/**
 * What the migrations BEFORE this one leave behind, replayed from the files next to it.
 *
 * `DROP COLUMN IF EXISTS code` destroys nothing when the migration before it dropped
 * `code` already, and `CREATE INDEX IF NOT EXISTS` builds nothing when the index is
 * there. Both are common where branches were merged and a file brings the schema back in
 * line. Only `IF EXISTS` / `IF NOT EXISTS` forms ask: without them the statement would
 * fail, so its author knows better than the files.
 *
 * Every answer is "shown" or "not known", and not known changes nothing. So:
 *
 *  - Only a folder whose `.sql` files all start with their number (`0007_x.sql`, `V7__x.sql`)
 *    or a Prisma folder (`<time>_name/migration.sql`) has an order we can read.
 *  - A column is gone only when an earlier file dropped it. One that no file ever made may
 *    still exist on a database that drifted, which is often why it is being dropped.
 *  - A name that a `$$` body mentions is not known: what such a block does is not replayed.
 *
 * The files are read from disk, so a scan of changed files answers as a full one does.
 */
import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readSettingsFile } from "../../core/safe-fs.ts";
import { analyzeMigration, inRegions, normalizeIdentifier, splitStatements, splitTopLevel } from "./context.ts";

export interface SchemaBefore {
  /** Did an earlier migration drop this table, with none making it again? */
  isTableGone(table: string): boolean;
  /** The same for a column. */
  isColumnGone(table: string, column: string): boolean;
  /** Does an earlier migration leave an index of this name on this table? */
  hasIndex(index: string, table: string): boolean;
}

interface Step {
  statements: string[];
  /** Everything in `$$` bodies, which is code we do not run. */
  blocks: string;
}

const NUMBERED_RE = /^(?:V)?\d/i;
const MAX_FILES = 2000;
const MAX_BYTES = 512 * 1024;

const ID = "([^\\s(;,]+)";
const CREATE_TABLE_RE = new RegExp(`^\\s*CREATE\\s+(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${ID}`, "i");
const DROP_TABLE_RE = /^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?\s*$/i;
const ALTER_TABLE_RE = new RegExp(`^\\s*ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${ID}\\s+`, "i");
const CREATE_INDEX_RE = new RegExp(`^\\s*CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?${ID}\\s+ON\\s+(?:ONLY\\s+)?${ID}`, "i");
const DROP_INDEX_RE = /^\s*DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?\s*$/i;
const RENAME_INDEX_RE = new RegExp(`^\\s*ALTER\\s+INDEX\\s+(?:IF\\s+EXISTS\\s+)?${ID}\\s+RENAME\\s+TO\\s+${ID}`, "i");
const RENAME_TABLE_RE = new RegExp(`^\\s*RENAME\\s+(?:TO|AS)\\s+${ID}`, "i");
const RENAME_COLUMN_RE = new RegExp(`^\\s*RENAME\\s+(?!CONSTRAINT\\b|INDEX\\b|KEY\\b)(?:COLUMN\\s+)?${ID}\\s+TO\\s+${ID}`, "i");
const DROP_COLUMN_RE = new RegExp(`^\\s*DROP\\s+COLUMN\\s+(?:IF\\s+EXISTS\\s+)?${ID}`, "i");

/** The `$$ … $$` bodies of a file, as written. */
const dollarBodies = (sql: string): string =>
  [...sql.matchAll(/(\$(?:[A-Za-z_]\w*)?\$)([\s\S]*?)\1/g)].map((m) => m[2]).join("\n");

const parsed = new Map<string, { stamp: string; step: Step | null }>();

/** One earlier file, parsed once for as long as it does not change. */
const stepOf = (path: string): Step | null => {
  let stamp: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
  const before = parsed.get(path);
  if (before?.stamp === stamp) return before.step;
  const content = readSettingsFile(path);
  const file = content === null ? null : analyzeMigration(path.replaceAll("\\", "/"), content);
  const step: Step | null = file && {
    statements: file.units.flatMap((unit) =>
      splitStatements(unit.text).filter((s) => !inRegions(file.downRegions, unit.base + s.start + s.text.search(/\S/))).map((s) => s.text),
    ),
    blocks: dollarBodies(content!),
  };
  parsed.set(path, { stamp, step });
  return step;
};

/** The migrations that run before this one, in order, or null when the order is not plain. */
const earlierFiles = (filePath: string): string[] | null => {
  const isPrisma = basename(filePath) === "migration.sql";
  const own = isPrisma ? dirname(filePath) : filePath;
  const folder = dirname(own);
  let names: string[];
  try {
    names = readdirSync(folder, { withFileTypes: true })
      .filter((e) => (isPrisma ? e.isDirectory() : e.isFile() && /\.(?:sql|[mc]?[jt]s)$/i.test(e.name)))
      .map((e) => e.name);
  } catch {
    return null;
  }
  // A `.js` step between two `.sql` ones could do anything.
  if (names.length > MAX_FILES || !names.every((n) => NUMBERED_RE.test(n) && (isPrisma || /\.sql$/i.test(n)))) return null;
  const order = new Intl.Collator("en", { numeric: true }).compare;
  return names
    .filter((n) => order(n, basename(own)) < 0)
    .sort(order)
    .map((n) => (isPrisma ? join(folder, n, "migration.sql") : join(folder, n)));
};

/** The schema as the earlier files leave it. Null when that is not known. */
export const schemaBefore = (filePath: string, content: string): SchemaBefore | null => {
  const files = earlierFiles(filePath);
  if (!files || files.length === 0) return null;

  /** Tables, and columns as `table.column`, that the last word so far is a DROP about. */
  const gone = new Set<string>();
  const indexes = new Map<string, { table: string; text: string }>();
  let blocks = dollarBodies(content);

  const dropIndexesOf = (table: string, column?: string): void => {
    for (const [name, index] of indexes) {
      if (index.table === table && (column === undefined || mentions(index.text, column))) indexes.delete(name);
    }
  };

  const alter = (table: string, clauses: string): void => {
    for (const clause of splitTopLevel(clauses)) {
      let m = RENAME_TABLE_RE.exec(clause);
      if (m) {
        const to = normalizeIdentifier(m[1]!);
        // The name now holds another table: what was said of its columns is void.
        for (const name of gone) if (name === to || name.startsWith(`${to}.`)) gone.delete(name);
        for (const index of indexes.values()) if (index.table === table) index.table = to;
        continue;
      }
      m = RENAME_COLUMN_RE.exec(clause);
      if (m) {
        gone.add(`${table}.${normalizeIdentifier(m[1]!)}`);
        gone.delete(`${table}.${normalizeIdentifier(m[2]!)}`);
        continue;
      }
      m = DROP_COLUMN_RE.exec(clause);
      if (m) {
        const column = normalizeIdentifier(m[1]!);
        gone.add(`${table}.${column}`);
        // An index goes with the column it covers.
        dropIndexesOf(table, column);
        continue;
      }
      // `ADD a int`, MySQL's `ADD (a int, b int)` and `CHANGE a b int`: every word may be a name.
      if (/^\s*(?:ADD|CHANGE)\b/i.test(clause)) for (const word of clause.match(/\w+/g) ?? []) gone.delete(`${table}.${word.toLowerCase()}`);
    }
  };

  const run = (text: string): void => {
    let m = CREATE_TABLE_RE.exec(text);
    if (m) {
      const table = normalizeIdentifier(m[1]!);
      for (const name of gone) if (name === table || name.startsWith(`${table}.`)) gone.delete(name);
      return;
    }
    m = DROP_TABLE_RE.exec(text);
    if (m) {
      for (const name of splitTopLevel(m[1]!).map(normalizeIdentifier)) {
        gone.add(name);
        dropIndexesOf(name);
      }
      return;
    }
    m = ALTER_TABLE_RE.exec(text);
    if (m) return alter(normalizeIdentifier(m[1]!), text.slice(m[0].length));
    m = CREATE_INDEX_RE.exec(text);
    if (m) {
      const name = normalizeIdentifier(m[1]!);
      if (!indexes.has(name)) indexes.set(name, { table: normalizeIdentifier(m[2]!), text: text.slice(m[0].length) });
      return;
    }
    m = DROP_INDEX_RE.exec(text);
    if (m) for (const name of splitTopLevel(m[1]!)) indexes.delete(normalizeIdentifier(name.trim().split(/\s+/)[0]!));
    m = RENAME_INDEX_RE.exec(text);
    if (m) indexes.delete(normalizeIdentifier(m[1]!));
  };

  for (const path of files) {
    const step = stepOf(path);
    if (!step) return null;
    blocks += `\n${step.blocks}`;
    step.statements.forEach(run);
  }

  return {
    isTableGone: (table) => gone.has(table) && !mentions(blocks, table),
    isColumnGone: (table, column) => gone.has(`${table}.${column}`) && !mentions(blocks, column),
    hasIndex: (index, table) => indexes.get(index)?.table === table && !mentions(blocks, index),
  };
};

/** Two migrations this close were written in one sitting, before either was deployed. */
const ONE_SITTING = 60 * 60 * 1000;
const WRITES_ROWS_RE = /\b(?:INSERT\s+INTO|COPY|MERGE\s+INTO)\b/i;

/** When a migration was written: Drizzle's journal says so, or the 14 digits its name starts with. */
const writtenAt = (path: string): number | null => {
  const isPrisma = basename(path) === "migration.sql";
  const name = basename(isPrisma ? dirname(path) : path);
  const time = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?!\d)/.exec(name);
  if (time) return Date.UTC(+time[1]!, +time[2]! - 1, +time[3]!, +time[4]!, +time[5]!, +time[6]!);
  const journal = isPrisma ? null : readSettingsFile(join(dirname(path), "meta", "_journal.json"));
  if (!journal) return null;
  try {
    const entries = (JSON.parse(journal) as { entries?: { tag?: unknown; when?: unknown }[] }).entries;
    const when = entries?.find((e) => e.tag === name.replace(/\.sql$/i, ""))?.when;
    return typeof when === "number" ? when : null;
  } catch {
    return null;
  }
};

/**
 * Is this table still empty when the migration runs, because one written just before it, or
 * an earlier statement of its own, creates the table and nothing in between adds a row?
 *
 * Times less than a second apart were typed, not taken: a journal renumbered after a merge
 * counts up by one whenever a file is added. They say "the same sitting" only for the file
 * directly before this one.
 */
export const isTableNew = (filePath: string, table: string, ownStatements: readonly string[]): boolean => {
  let made: string | null = null;
  let isEmpty = false;
  const run = (path: string, text: string): void => {
    const created = CREATE_TABLE_RE.exec(text);
    if (created && normalizeIdentifier(created[1]!) === table) {
      // `IF NOT EXISTS` on a table that is there does nothing.
      if (made !== null) return;
      made = path;
      isEmpty = !/\bSELECT\b/i.test(text);
    } else if (DROP_TABLE_RE.test(text) && mentions(text, table)) made = null;
    else if ((WRITES_ROWS_RE.test(text) || /\bRENAME\s+(?:TO|AS)\b/i.test(text)) && mentions(text, table)) isEmpty = false;
  };
  const files = earlierFiles(filePath) ?? [];
  for (const path of files) {
    const step = stepOf(path);
    if (!step) return false;
    for (const text of step.statements) run(path, text);
    if (WRITES_ROWS_RE.test(step.blocks) && mentions(step.blocks, table)) isEmpty = false;
  }
  for (const text of ownStatements) run(filePath, text);
  if (made === null || !isEmpty) return false;
  if (made === filePath) return true;
  const [then, now] = [writtenAt(made), writtenAt(filePath)];
  if (then === null || now === null || now < then || now - then > ONE_SITTING) return false;
  return now - then >= 1000 || made === files.at(-1);
};

const mentions = (text: string, name: string): boolean =>
  new RegExp(`(?<!\\w)${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`, "i").test(text);
