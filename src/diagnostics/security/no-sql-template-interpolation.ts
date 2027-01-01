import { defineDiagnostic } from "../../core/types.ts";
import type { Binding } from "../../core/scope.ts";
import type { AstNode } from "../../core/types.ts";
import type { ModuleFacts } from "../../core/graph.ts";
import type { RequestDataContext } from "../../core/request-data.ts";
import { isRawRequestData } from "../../core/request-data.ts";
import { constInitializer } from "../../core/scope.ts";
import { getMethodName, hasInterpolation, isStringConcatWithVariable, looksCallerControlled } from "../../core/ast.ts";
import {
  AMBIGUOUS_SINKS,
  inDialectOf,
  injectedPart,
  neverRuns,
  interpolatedParts,
  isInert,
  MAX_HOPS,
  PROJECT_HOPS,
  RAW_SINKS,
  SQL_KEYWORD_RE,
  staticText,
  textPieces,
  travelsWithItsParams,
  writesTo,
} from "../../core/sql-text.ts";

/**
 * SQL built by string interpolation instead of parameter binding. An interpolated
 * query has already lost the data/grammar boundary before the driver sees it.
 * Prisma's *tagged* `$queryRaw` template parameterizes every `${}` and is a
 * `TaggedTemplateExpression` (not a call), so it is naturally not matched — only
 * the unsafe call forms are.
 *
 * ❌ db.query(`SELECT * FROM users WHERE email = '${req.body.email}'`);
 * ❌ db.$queryRawUnsafe(`SELECT * FROM users WHERE id = ${id}`);
 * ✅ db.query("SELECT * FROM users WHERE email = $1", [email]);
 * ✅ db.$queryRaw`SELECT * FROM users WHERE id = ${id}`;  // tagged template, safe
 *
 * ## Interpolation that cannot carry data (corpus-measured)
 *
 * Silent when EVERY interpolated piece is provably inert. Each class below was
 * a real error-severity finding that called the correct code "SQL injection":
 *
 *  - a PLACEHOLDER LIST — `IN (${ids.map(() => "?").join(",")})`, the
 *    `$${i + 1}` form, `Array(n).fill("?")` — the way to parameterize a
 *    variable-length `IN`, whose values travel in the bind array;
 *  - an ESCAPING/QUOTING call — `escape`, `escapeId`, `escapeLiteral`,
 *    `quoteIdent`, … — or a quote-doubling `.replace(/"/g, '""')`;
 *  - a NUMBER — `Number(x)`, `parseInt(x)`, `Math.*(…)`, `.length`, and arithmetic
 *    such as `(page - 1) * size`, which cannot produce anything else;
 *  - anything ASSEMBLED from literals: a `conditions` array of literal clauses
 *    and its `.join(" AND ")`, a column list, a ternary between two fragments, a
 *    module-level function of constants or returning only such text — provided every write to it is inert;
 *  - an element of a literal list (`for (const table of TABLES)`), and an imported
 *    `UPPER_CASE` constant;
 *  - the text half of a builder in ANOTHER file, when its other half is bound in the
 *    same call: `const { sql, params } = buildSearch(q); db.query(`… ${sql}`, params)`.
 *    A builder in this file is read instead of trusted, and so is one in another file
 *    once the project is known (`refute`);
 *  - a parameter, when the call being followed passes inert text for it, or when the
 *    function is private to the file and every caller does.
 *
 * Doubling the quotes protects a value that stands between quotes, and no other:
 * ❌ db.run("DELETE FROM t WHERE id = " + req.body.id.replace(/'/g, "''"));
 *
 * Also silent in a MIGRATION file unless request data reaches the query: a
 * migration interpolates table prefixes and column constants into DDL, and is
 * run by the developer, not by a caller. (n8n's migrations alone were several
 * hundred findings.) Caller-controlled input is reported everywhere.
 *
 * A query built into a `const` first (`const sql = "… " + req.body.email`) is
 * followed one step, and reported only when caller-controlled input reaches it.
 *
 * ## Query wrappers and SQL built up with `+=`
 *
 * Most codebases run SQL through a helper of their own: `common.execQuery(sql)`,
 * `runQuery(sql)`, `getClickhouseData({ rawQuery })`, `db.prepare(sql)`. A method
 * name proves little there, so three things must hold together: the text starts as
 * a SQL statement, the call is named like one that runs SQL, and a piece is the
 * caller's own text by a path with no gap in it (`isRawRequestData`). A value that
 * went through an unknown function, a number cast or a check is not reported, and
 * neither is one that a passed test has settled: `if (status === "paid")`,
 * `if (!COLUMNS[sort]) return`, `if (!ids.every(isNumeric)) return`.
 *
 * ❌ let sql = "UPDATE t SET a = 1"; sql += " WHERE id = '" + req.body.id + "'"; common.execQuery(sql);
 * ✅ common.execQuery("SELECT * FROM t WHERE id = '" + common.escape(req.body.id) + "'");
 *
 * The text may also stand in a list that is joined, in an options object held in a
 * `const`, or in a function of the same file that returns it. Where one text feeds many
 * queries it is reported at the first: the line that joins the value is what to fix.
 *
 * ❌ parts.push("name = '" + req.body.q + "'"); runQuery("SELECT * FROM t WHERE " + parts.join(" AND "));
 * ❌ const page = (n) => `SELECT * FROM t LIMIT ${n}`; runQuery(page(req.body.limit));
 *
 * Query-builder methods whose text is SQL by definition (`whereRaw`, `orderByRaw`,
 * `sequelize.literal`, TypeORM's `createQueryBuilder().where("…")`) need no statement
 * around it. `where(name)` and `orderBy(name)` elsewhere quote what they are given. A
 * whole statement from the request counts on a database client made in the file.
 *
 * ❌ knex("t").orderByRaw(req.query.sort);
 * ✅ knex("t").orderBy(req.query.sort);
 *
 * ✅ db.query(`SELECT * FROM t WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
 * ✅ db.query(`ALTER TABLE ${quoteIdent(name)} OWNER TO app`);
 *
 * ClickHouse reads `\\'` inside a string as a quote, so there `.replace(/'/g, "''")` is no
 * escape on its own: `\\' OR 1=1 --` becomes `\\'' OR 1=1 --` and the string has ended.
 * ❌ clickhouse.query({ query: `… name = '${req.body.name.replace(/'/g, "''")}'` });
 * ✅ clickhouse.query({ query: "… name = {name: String}", query_params: { name } });
 */

const MIGRATION_PATH_RE = /(^|\/)migrations?\//i;

export const noSqlTemplateInterpolation = defineDiagnostic({
  id: "no-sql-template-interpolation",
  title: "SQL built by string interpolation",
  severity: "error",
  category: "Security",
  tags: ["db", "injection"],
  recommendation:
    "Use parameter binding: `db.query('SELECT ... WHERE id = $1', [id])`, Prisma's tagged `$queryRaw` template, or the query builder. Interpolation loses the data/grammar boundary before the driver sees it.",
  // A builder in another file, or one that calls a shared builder, is read here: the
  // query is fine when every piece of it turns out to be text written in the source.
  refute: (passed, { module, graph }) => {
    const contextOf = (m: ModuleFacts): RequestDataContext => ({
      program: m.program,
      scope: m.scope,
      sourceText: m.sourceText,
      taintedBindings: m.taintedBindings,
      resolveCall: (call) => {
        const found = graph.resolveCall(call, m.filePath);
        return found && { fn: found.fn, ctx: contextOf(found.module) };
      },
    });
    const built = passed.type === "Identifier" ? constInitializer(module.scope.resolveIdentifier(passed)) : null;
    const parts = interpolatedParts(built ?? passed);
    const call = passed.parent?.type === "CallExpression" ? passed.parent : null;
    const ctx = call ? inDialectOf(call, contextOf(module)) : contextOf(module);
    if (parts.length === 0 || !parts.every((p) => isInert(p, ctx, PROJECT_HOPS))) return false;
    // Escaped, and used where an escape does nothing.
    return !call || injectedPart(call, getMethodName(call) ?? "", ctx)?.weak !== "unquoted";
  },
  create: (ctx) => {
    /** One tainted `where` can feed thirty queries. The fix is where the text is joined, so it is reported once. */
    const reported = new Set<AstNode>();
    const halfEscaped = new Set<Binding>();
    /** Silenced by a comment here, the next query with the same text still has to be named. */
    const isSilenced = ({ start, end }: AstNode): boolean => {
      const lineStart = ctx.sourceText.lastIndexOf("\n", start - 1);
      const from = lineStart > 0 ? ctx.sourceText.lastIndexOf("\n", lineStart - 1) : -1;
      const to = ctx.sourceText.indexOf("\n", end);
      return ctx.sourceText.slice(from + 1, to === -1 ? undefined : to).includes("node-doctor-disable");
    };
    /** A driver's own method, given the interpolated string directly. True when reported. */
    const checkDriverCall = (node: AstNode, method: string): boolean => {
      const isRaw = RAW_SINKS.has(method);
      const isAmbiguous = AMBIGUOUS_SINKS.has(method);
      if (!isRaw && !isAmbiguous) return false;

      const passed = (node.arguments as AstNode[])[0];
      if (!passed || neverRuns(node)) return false;
      const built = passed.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(passed)) : null;
      const arg0 = built ?? passed;
      if (!hasInterpolation(arg0) && !isStringConcatWithVariable(arg0)) return false;

      // For ambiguous sinks, require the string to actually look like SQL.
      if (isAmbiguous && !SQL_KEYWORD_RE.test(staticText(arg0))) return false;

      // Inert pieces cannot carry data whatever their provenance: a placeholder
      // list built from a tainted array discards every element.
      const parts = interpolatedParts(arg0);
      const bound = (node.arguments as AstNode[]).slice(1);
      const isSafe = (p: AstNode): boolean => isInert(p, ctx, MAX_HOPS) || travelsWithItsParams(p, bound, ctx);
      if (parts.length > 0 && parts.every(isSafe)) return false;
      const tainted = looksCallerControlled(arg0, ctx.taintedBindings);
      if (built) {
        // Judge only the pieces that can carry data: a tainted `ids` array that
        // became a placeholder list does not taint the query beside it.
        const carriers = parts.filter((p) => !isSafe(p));
        // `where += " AND area IN (" + req.body.areas + ")"` taints the text it adds to.
        const isCallers = (p: AstNode): boolean => looksCallerControlled(p, ctx.taintedBindings);
        const joinedInto = (p: AstNode): AstNode[] =>
          p.type === "Identifier" ? textPieces(p, node, ctx).flatMap((text) => interpolatedParts(text).filter((q) => !isSafe(q) && isCallers(q))) : [];
        const sources = carriers.flatMap((p) => {
          const joined = joinedInto(p);
          return joined.length > 0 || !isCallers(p) ? joined : [p];
        });
        if (sources.length === 0) return false;
        // A second query with the same `where`: the line to fix has been named already.
        if (sources.every((p) => reported.has(p))) return true;
        if (!isSilenced(passed)) for (const p of sources) reported.add(p);
      }
      if (!tainted && MIGRATION_PATH_RE.test(ctx.normalizedFilePath)) return false;
      ctx.report(
        passed,
        tainted
          ? "SQL is built from caller-controlled input via interpolation — this is SQL injection."
          : "SQL built by string interpolation instead of parameter binding — the data/grammar boundary is lost before the driver sees it.",
      );
      return true;
    };

    return {
      CallExpression: (node) => {
        const method = getMethodName(node);
        if (method && checkDriverCall(node, method)) return;
        const name = method ?? (node.callee?.type === "Identifier" ? String(node.callee.name) : null);
        const found = name ? injectedPart(node, name, ctx, reported) : null;
        if (!found) return;
        const part = found.node;
        if (!isSilenced((node.arguments as AstNode[])[0]!)) reported.add(part);
        const text = ctx.sourceText.slice(part.start, part.end).replace(/\s+/g, " ");
        if (found.weak === "unquoted") {
          ctx.report(
            (node.arguments as AstNode[])[0]!,
            `\`${text.length > 60 ? `${text.slice(0, 57)}…` : text}\` comes from the request with its quotes doubled, but it stands outside of quotes in the SQL that \`${name}\` runs, where \`0 OR 1=1\` needs none: this is SQL injection. Pass it as a parameter, or make it a number first.`,
          );
          return;
        }
        if (found.weak) {
          // The same escaped name in four places of one query is one mistake.
          const binding = part.type === "Identifier" ? ctx.scope.resolveIdentifier(part) : null;
          if (binding && halfEscaped.has(binding)) return;
          if (binding) halfEscaped.add(binding);
          ctx.report(
            (node.arguments as AstNode[])[0]!,
            `\`${text.length > 60 ? `${text.slice(0, 57)}…` : text}\` comes from the request with only its quotes doubled, and \`${name}\` runs the SQL on ClickHouse, which also reads \`\\'\` as a quote: the caller sends \`\\' OR 1=1 --\` and is out of the string. This is SQL injection. Pass it as a query parameter: \`{name: String}\` with \`query_params\`.`,
          );
          return;
        }
        const isWhole = part === (node.arguments as AstNode[])[0];
        ctx.report(
          (node.arguments as AstNode[])[0]!,
          `\`${text.length > 60 ? `${text.slice(0, 57)}…` : text}\` ${isRawRequestData(part, found.ctx, writesTo) ? "comes straight from" : "contains text from"} the request and ${isWhole ? `\`${name}\` runs it as SQL` : `is joined into the SQL that \`${name}\` runs`} — this is SQL injection.`,
        );
      },
    };
  },
});
