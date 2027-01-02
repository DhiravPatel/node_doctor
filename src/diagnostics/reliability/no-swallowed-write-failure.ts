import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { enclosingFunctionName, findEnclosingFunction, getMethodName, isFunctionLike, unwrapChain } from "../../core/ast.ts";
import type { ModuleFacts, ProjectGraph } from "../../core/graph.ts";
import { isTestFile } from "../../core/test-file.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * A database helper catches every error, logs it and returns `false` (or nothing), and the
 * code that calls it does not look at the answer. The write fails, the caller goes on and
 * tells its user "saved". The caller's own `catch` can never run.
 *
 * ❌ async updateOne(filter, update) {
 *      try { const r = await this.collection.updateOne(filter, update); return r.modifiedCount > 0; }
 *      catch (e) { console.error(e); return false; }
 *    }
 *    await keys.updateOne({ id }, { secret });           // failed, and nobody knows
 *    return response.ok({ message: "Secret changed" });
 * ✅ no `catch` in the helper, or `throw` again after the log line
 * ✅ if (!(await keys.updateOne({ id }, { secret }))) return response.internalServerError();
 *
 * Returning `false` is not the way out either where `false` also means "nothing matched":
 * the caller cannot tell a dead database from a missing row.
 *
 * Reported ONCE, at the `catch` of the helper, however many callers there are. That is
 * where one change repairs all of them.
 *
 * DELIBERATE SILENCE
 *   - A helper that nobody calls this way: every caller reads the answer.
 *   - A function that writes a record it has put together itself, such as an audit line or
 *     a counter. Losing one of those without stopping the request is often the intention.
 *     So the written data has to be a parameter, handed on by the caller.
 *   - A caller that is itself in a `catch` or `finally`, where a second failure has no one
 *     left to tell.
 *
 * Measured on 73 projects: 12 methods, all in three copies of one `MongoHelper`, with
 * hundreds of calls that ignore the answer. One of them stores payment gateway credentials, and
 * shows, audits and alerts "changed" when the update failed.
 */

/** Calls that change data, on a driver, a model or a pool. */
const WRITES = new Set(["insertOne", "insertMany", "updateOne", "updateMany", "replaceOne", "deleteOne", "deleteMany", "bulkWrite", "findOneAndUpdate"]);
/** Calls that may. Only a caller who ignores the rows shows that it was no read. */
const STATEMENTS = new Set(["query", "execute", "raw"]);
/** A record of what happened, `markFailed` included, which may be lost. */
const SIDE_RECORD_RE = /log|audit|metric|analytic|telemetry|track|event|history|notif|cache|fail|error/i;

export interface SwallowedWrite {
  filePath: string;
  /** The `catch` clause. */
  node: AstNode;
  helper: string;
  caller: string;
}

/** The `catch` of this function, when it ends every failed write in silence. */
const swallowingCatch = (fn: AstNode): AstNode | null => {
  const body = (fn.body as AstNode | undefined)?.type === "BlockStatement" ? (fn.body.body as AstNode[]) : [];
  const attempt = body.find((s) => s.type === "TryStatement");
  const handler = attempt?.handler as AstNode | null | undefined;
  if (!handler || (attempt!.finalizer as AstNode | null)) return null;

  // Nothing leaves the catch but `false`, `null` or nothing at all.
  const isQuiet = (n: AstNode): boolean => {
    const value = n.argument as AstNode | null;
    return !value || (value.type === "Literal" && (value.value === false || value.value === null)) || (value.type === "Identifier" && value.name === "undefined");
  };
  const speaks = findDescendant(
    handler.body as AstNode,
    (n) => n.type === "ThrowStatement" || (n.type === "ReturnStatement" && !isQuiet(n)) || (n.type === "CallExpression" && /reject|exit|report|capture|alert|^(?:next|fail|cb|callback|done)$/i.test(getMethodName(n) ?? "")) || n.type === "AssignmentExpression",
    isFunctionLike,
  );
  if (speaks) return null;
  // What the catch lets run on to: only an answer that says as little.
  const after = body.slice(body.indexOf(attempt!) + 1);
  if (after.some((s) => s.type !== "ReturnStatement" || !isQuiet(s))) return null;

  const params = new Set(((fn.params as AstNode[]) ?? []).map((p) => (p.type === "AssignmentPattern" ? p.left : p)).flatMap((p) => (p?.type === "Identifier" ? [String(p.name)] : [])));
  const write = findDescendant(
    attempt!.block as AstNode,
    (n) => {
      if (n.type !== "AwaitExpression") return false;
      const call = unwrapChain(n.argument as AstNode);
      const method = call?.type === "CallExpression" && call.callee?.type === "MemberExpression" ? (getMethodName(call) ?? "") : "";
      const given = ((call?.arguments as AstNode[] | undefined) ?? []).some((a) => a.type === "Identifier" && params.has(String(a.name)));
      return given && (WRITES.has(method) || STATEMENTS.has(method));
    },
    isFunctionLike,
  );
  return write ? handler : null;
};

/** `await helper.updateOne(…);` as a statement of its own, where a failure could still be told. */
const isIgnored = (call: AstNode): boolean => {
  const awaited = call.parent as AstNode | undefined;
  if (awaited?.type !== "AwaitExpression" || awaited.parent?.type !== "ExpressionStatement") return false;
  for (let at = awaited.parent as AstNode | undefined; at && !isFunctionLike(at); at = at.parent as AstNode | undefined) {
    if (at.type === "CatchClause" || (at.parent?.type === "TryStatement" && at.parent.finalizer === at)) return false;
  }
  return true;
};

const found = new WeakMap<ProjectGraph, SwallowedWrite[]>();

const swallowedWrites = (graph: ProjectGraph): SwallowedWrite[] => {
  const known = found.get(graph);
  if (known) return known;
  const sites: SwallowedWrite[] = [];
  found.set(graph, sites);

  const helpers = new Map<AstNode, { module: ModuleFacts; handler: AstNode; name: string; reported: boolean }>();
  const names = new Set<string>();
  for (const module of graph.modules.values()) {
    if (!/\bcatch\b/.test(module.sourceText) || isTestFile(module.program, module.normalizedFilePath)) continue;
    for (const attempt of collectDescendants(module.program, (n) => n.type === "TryStatement")) {
      const fn = findEnclosingFunction(attempt);
      const name = fn && !helpers.has(fn) ? enclosingFunctionName(fn) : null;
      const handler = fn && name ? swallowingCatch(fn) : null;
      if (!fn || !name || !handler || SIDE_RECORD_RE.test(name)) continue;
      helpers.set(fn, { module, handler, name, reported: false });
      names.add(name);
    }
  }
  if (names.size === 0) return sites;

  for (const module of graph.modules.values()) {
    if (isTestFile(module.program, module.normalizedFilePath) || SIDE_RECORD_RE.test(module.normalizedFilePath.split("/").pop()!)) continue;
    for (const call of collectDescendants(module.program, (n) => n.type === "CallExpression" && names.has(getMethodName(n) ?? "") && isIgnored(n))) {
      const receiver = unwrapChain(unwrapChain(call.callee as AstNode)?.object as AstNode | undefined);
      if (receiver && SIDE_RECORD_RE.test(module.sourceText.slice(receiver.start, receiver.end))) continue;
      const fn = graph.resolveCallee(call, module.filePath);
      const helper = fn && helpers.get(fn);
      if (!helper || helper.reported || findEnclosingFunction(call) === fn) continue;
      helper.reported = true;
      sites.push({
        filePath: helper.module.filePath,
        node: helper.handler,
        helper: helper.name,
        // Without the line: the message identifies the finding, and lines move.
        caller: module.normalizedFilePath,
      });
    }
  }
  return sites;
};

export const noSwallowedWriteFailure = defineDiagnostic({
  id: "no-swallowed-write-failure",
  title: "Helper hides a failed write from callers that ignore its answer",
  severity: "warn",
  category: "Reliability",
  scope: "project",
  confidence: "high",
  tags: ["database", "error-handling"],
  recommendation:
    "Let the error reach the caller: drop the `catch`, or log and `throw` again. If the helper has to return a result, make a failure differ from \"nothing matched\" and check it at every write.",
  create: (ctx) => ({
    Program: () => {
      if (!ctx.graph) return;
      for (const site of swallowedWrites(ctx.graph)) {
        if (site.filePath !== ctx.filePath) continue;
        ctx.report(
          site.node,
          `A failed write ends here: \`${site.helper}\` catches the error and returns normally, and callers do not check the answer (\`${site.caller}\`, for one). They go on as if the data had been saved.`,
        );
      }
    },
  }),
});
