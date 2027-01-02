import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext, Visitors } from "../../core/types.ts";
import { findEnclosingFunction, getMethodName, isFunctionLike, unwrapChain } from "../../core/ast.ts";
import { functionInFile, unwrap } from "../../core/request-data.ts";
import { isOnRequestPath } from "../../core/request-path.ts";
import type { Binding } from "../../core/scope.ts";
import { isTestFile } from "../../core/test-file.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * A request may be handled once, and the code checks that first: still PENDING? Then it
 * creates the real record, and only afterwards saves APPROVED. Two clicks, or a click and
 * its retry, both read PENDING before either has saved, and the record is created twice.
 *
 * ❌ const reqst = await Requests.findOne({ id });
 *    if (reqst.status !== "PENDING") return res.status(409).end();
 *    await Lead.create({ … });
 *    reqst.status = "APPROVED"; await reqst.save();
 * ✅ const reqst = await Requests.findOneAndUpdate({ id, status: "PENDING" }, { status: "APPROVED" });
 *    if (!reqst) return res.status(409).end();
 *    await Lead.create({ … });
 *
 * Every step has to be on one path through one request handler: the read, the test that
 * leaves, the `create`, the new status and its `save()`. The `create` may be one call
 * away, in a function of the same file.
 *
 * DELIBERATE SILENCE
 *   - A transaction, a session, a lock, or a call named for claiming: any of them may
 *     settle who is first. So does a status that is written before the `create`.
 *   - A new status that depends on something (`if (used >= max) coupon.status = …`).
 *   - A handler in another file than the `create`, two calls away or more.
 *   - Jobs and scripts: whether two of them can run at once is not in the code.
 *
 * Measured on 73 projects: 7 handlers check a status and write it back after other work.
 * Two of them create something first (4 findings with the copies of one backend), and both
 * can do it twice. The same backend claims its payment orders in the right way.
 */

const READS = new Set(["findOne", "findById", "findByPk", "findFirst", "findUnique", "findOneBy", "findOneByOrFail", "findOneOrFail", "findOrFail"]);
const CREATES = new Set(["create", "insertOne", "insertMany", "createMany", "bulkCreate"]);
const STATUS_RE = /^(?:\w+_)?(?:status|state)$|[a-z](?:Status|State)$/;
const SETTLED_RE = /[tT]ransaction|^(?:start|with)Session$|^session$|^lock|Lock|_lock|[mM]utex|[sS]emaphore|[aA]cquire|[rR]eserve|[iI]dempot|[cC]laim|^set[nN][xX]$|^forUpdate$/;

const propertyName = (n: AstNode | null | undefined): string | null => (n?.type === "MemberExpression" && !n.computed ? n.property?.name ?? null : null);

const leaves = (branch: AstNode): boolean => {
  const last = branch.type === "BlockStatement" ? (branch.body as AstNode[]).at(-1) : branch;
  return last?.type === "ReturnStatement" || last?.type === "ThrowStatement";
};

/** The statement of `list` that holds `n`. */
const statementIn = (list: AstNode[], n: AstNode): number => list.findIndex((s) => s.start <= n.start && n.end <= s.end);

/** `await Model.create(…)`, here or in the function of this file that is called here. */
const createsRecord = (awaited: AstNode, ctx: DiagnosticContext, hops = 1): boolean => {
  const call = unwrap(awaited.argument);
  if (call?.type !== "CallExpression") return false;
  const receiver = unwrapChain(unwrapChain(call.callee)?.object);
  // `Lead.create()`, `prisma.lead.create()`. Not `axios.create()` and the like, which nobody awaits.
  if (CREATES.has(getMethodName(call) ?? "")) return receiver?.type === "MemberExpression" || (receiver?.type === "Identifier" && /^[A-Z]|model|repo|collection/i.test(receiver.name));
  const fn = hops > 0 ? functionInFile(call, ctx) : null;
  return !!fn && findDescendant(fn, (n) => n.type === "AwaitExpression" && createsRecord(n, ctx, hops - 1), isFunctionLike) !== null;
};

export const noCreateBeforeStatusClaim = defineDiagnostic({
  id: "no-create-before-status-claim",
  title: "Record is created before the status that allows it is claimed",
  severity: "warn",
  category: "Reliability",
  scope: "file",
  tags: ["race-condition", "database"],
  confidence: "high",
  recommendation:
    "Change the status first, in one statement that also checks it: `findOneAndUpdate({ id, status: \"PENDING\" }, { status: \"APPROVED\" })`, or `UPDATE … SET status = 'APPROVED' WHERE id = ? AND status = 'PENDING'` and look at the number of rows. Create the record only if that changed a row, and set the status back if creating fails.",
  create: (ctx): Visitors => {
    if (isTestFile(ctx.program, ctx.normalizedFilePath)) return {};
    const text = (n: AstNode): string => ctx.sourceText.slice(n.start, n.end);

    /** `row.status` for this row. */
    const isStatusOf = (raw: AstNode | null | undefined, row: Binding): boolean => {
      const n = unwrap(raw);
      const object = unwrap(n?.object);
      return STATUS_RE.test(propertyName(n) ?? "") && object?.type === "Identifier" && ctx.scope.resolveIdentifier(object) === row;
    };

    /** `if (row.status !== PENDING) return …;` */
    const isGuard = (s: AstNode, row: Binding): boolean => {
      if (s.type !== "IfStatement" || !leaves(s.consequent)) return false;
      const test = unwrap(s.test);
      return test?.type === "BinaryExpression" && (test.operator === "!==" || test.operator === "!=") && (isStatusOf(test.left, row) || isStatusOf(test.right, row));
    };

    return {
      VariableDeclarator: (node) => {
        if (node.id?.type !== "Identifier" || node.init?.type !== "AwaitExpression") return;
        let read = unwrap(node.init.argument);
        while (read?.type === "CallExpression" && !READS.has(getMethodName(read) ?? "")) read = unwrap(unwrapChain(read.callee)?.object);
        const list = node.parent?.parent?.body as AstNode[] | undefined;
        const fn = findEnclosingFunction(node);
        const row = ctx.scope.resolveIdentifier(node.id);
        if (read?.type !== "CallExpression" || !Array.isArray(list) || !fn || !row || !isOnRequestPath(node, ctx.requestHandlers)) return;

        const guard = list.findIndex((s) => s.start > node.end && isGuard(s, row));
        if (guard < 0) return;
        const rest = list.slice(guard + 1);
        // Statements of this list run one after the other, so what follows is on one path.
        const assigned = rest.findIndex((s) => s.type === "ExpressionStatement" && s.expression.type === "AssignmentExpression" && isStatusOf(s.expression.left, row));
        if (assigned < 0) return;
        const isSave = (n: AstNode): boolean => n.type === "CallExpression" && getMethodName(n) === "save" && ctx.scope.resolveIdentifier(unwrapChain(unwrapChain(n.callee)?.object) ?? n) === row;
        const saved = rest.slice(assigned + 1).some((s) => s.type === "ExpressionStatement" && s.expression.type === "AwaitExpression" && isSave(unwrap(s.expression.argument)!));
        if (!saved) return;

        const between = rest.slice(0, assigned);
        const created = between
          .flatMap((s) => (s.type === "ExpressionStatement" ? [s.expression as AstNode] : s.type === "VariableDeclaration" ? (s.declarations as AstNode[]).map((d) => d.init as AstNode) : []))
          .find((n) => n?.type === "AwaitExpression" && createsRecord(n, ctx));
        if (!created) return;

        // Another way to be first: a transaction or a lock, or the status written by then.
        if (findDescendant(fn, (n) => n.type === "CallExpression" && n.start < created.start && SETTLED_RE.test(text(unwrapChain(n.callee)!).split(".").pop()!)) !== null) return;
        const early = between.slice(0, statementIn(between, created)).some((s) => s.type !== "IfStatement" && findDescendant(s, (n) => n.type === "Property" && STATUS_RE.test(n.key?.name ?? "")) && /update/i.test(text(s)));
        if (early) return;

        ctx.report(
          created,
          `Two requests at the same moment both find the old \`${propertyName(unwrap(rest[assigned]!.expression.left))}\` and both get here, because the new one is saved only afterwards. The record can then be created twice.`,
        );
      },
    };
  },
});
