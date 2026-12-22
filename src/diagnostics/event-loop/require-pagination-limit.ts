import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getMethodName, getObjectProperty, getReceiverName } from "../../core/ast.ts";
import { DB_RECEIVER_HINTS } from "../../core/signals.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * A Prisma-style `findMany({...})` with no `take`/`limit` — an unbounded result
 * set. As the table grows, a query that returned 10 rows in development returns
 * 10 million in production: it drains the connection pool, balloons memory
 * serializing the result, and stalls the event loop stringifying it. A bounded
 * page (`take`) keeps the cost flat regardless of table size.
 *
 * ❌ const users = await prisma.user.findMany({ where: { active: true } });
 * ✅ const users = await prisma.user.findMany({ where: { active: true }, take: 50 });
 * ✅ const rows = items.findMany();   // non-db receiver → not our concern
 * ✅ const keys = await prisma.apiKey.findMany({ where: { teamId } });  // one owner's rows
 */

/** Segment-aware db-receiver test — short hints require a whole-segment match. */
const isDbReceiver = (receiver: string): boolean => {
  const segments = receiver.split(".").map((s) => s.toLowerCase());
  for (const seg of segments) {
    for (const hint of DB_RECEIVER_HINTS) {
      if (hint.length < 4) {
        if (seg === hint) return true;
      } else if (seg.includes(hint)) {
        return true;
      }
    }
  }
  return false;
};

/** A `take:`/`limit:` property (identifier or string key), anywhere in the options. */
const isBoundProp = (n: AstNode): boolean => {
  if (n.type !== "Property") return false;
  const key = n.key;
  if (!n.computed && key?.type === "Identifier" && (key.name === "take" || key.name === "limit")) {
    return true;
  }
  if (key?.type === "Literal" && (key.value === "take" || key.value === "limit")) return true;
  return false;
};

const keyName = (p: AstNode): string | null =>
  p.type !== "Property" || p.computed ? null : (p.key?.name ?? (typeof p.key?.value === "string" ? p.key.value : null));

/**
 * `where: { id }`, `where: { id: { in: ids } }` — a primary key matches at most one
 * row per value supplied, so the caller's own list is already the limit.
 */
const selectsByPrimaryKey = (options: AstNode): boolean => {
  const where = getObjectProperty(options, "where")?.value as AstNode | undefined;
  if (where?.type !== "ObjectExpression") return false;
  return (where.properties as AstNode[]).some((p) => {
    const name = keyName(p);
    if (name !== "id" && name !== "uuid") return false;
    const value = p.value as AstNode;
    // An operator object bounds the rows only when it is a list of ids.
    if (value.type !== "ObjectExpression") return true;
    return (value.properties as AstNode[]).some((op) => ["in", "equals"].includes(keyName(op) ?? ""));
  });
};

/** `userId`, `bookingUid`, `org_id` — a scalar foreign-key column name. */
const FOREIGN_KEY_RE = /^(?:[a-z][A-Za-z0-9]*(?:Id|Uid|Uuid|UUID)|[a-z][a-z0-9]*_(?:id|uid))$/;

/**
 * Keys whose target is a shared category rather than an owner: every row of an
 * app type, a feature flag, or a role spans the whole table, not one account.
 */
const CATEGORY_KEY_RE =
  /(?:app|feature|role|permission|type|kind|category|plan|provider|country|region|locale|language|currency|status|tag)(?:_?(?:id|uid|uuid))$/i;

const unwrap = (n: AstNode): AstNode =>
  n.type === "TSNonNullExpression" || n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression"
    ? unwrap(n.expression as AstNode)
    : n;

/**
 * A single concrete value: `userId`, `ctx.user.id`, `42`. Not `{ in: [...] }`,
 * not `x ? y : undefined`, and not `null` — `parentId: null` selects every root
 * row in the table.
 */
const isScalarValue = (n: AstNode): boolean => {
  const v = unwrap(n);
  if (v.type === "Identifier") return v.name !== "undefined";
  if (v.type === "Literal") return v.value !== null;
  return v.type === "MemberExpression" || v.type === "TemplateLiteral";
};

/**
 * `where: { userId }`, `where: { teamId: team.id, accepted: true }` — the rows
 * belong to one owner, so the result grows with that owner's data, not with the
 * table, and the caller almost always needs all of them (a `take` would silently
 * truncate a user's credentials or a booking's attendees).
 */
const scopedToOneOwner = (options: AstNode): boolean => {
  const where = getObjectProperty(options, "where")?.value as AstNode | undefined;
  if (where?.type !== "ObjectExpression") return false;
  return (where.properties as AstNode[]).some((p) => {
    const name = keyName(p);
    return (
      name !== null &&
      FOREIGN_KEY_RE.test(name) &&
      !CATEGORY_KEY_RE.test(name) &&
      isScalarValue(p.value as AstNode)
    );
  });
};

export const requirePaginationLimit = defineDiagnostic({
  id: "require-pagination-limit",
  title: "Unbounded findMany without a take/limit",
  severity: "warn",
  category: "Performance",
  tags: ["db", "performance"],
  requires: ["prisma"],
  recommendation:
    "Always pass a `take` (or SQL `LIMIT`) and paginate with a cursor/offset. An unbounded `findMany` grows with the table and eventually drains the pool, the heap, and the event loop.",
  create: (ctx) => ({
    CallExpression: (node) => {
      if (getMethodName(node) !== "findMany") return;

      const receiver = getReceiverName(node);
      if (!receiver || !isDbReceiver(receiver)) return;

      // No options object at all → not enough signal to flag precisely.
      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0 || arg0.type !== "ObjectExpression") return;

      // A `take`/`limit` anywhere in the options means it is already bounded.
      if (findDescendant(arg0, isBoundProp) !== null || selectsByPrimaryKey(arg0)) return;
      if (scopedToOneOwner(arg0)) return;

      ctx.report(
        node,
        "`findMany` has no `take`/`limit` — the result set is unbounded and grows with the table.",
      );
    },
  }),
});
