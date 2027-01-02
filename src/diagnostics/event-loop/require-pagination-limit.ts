import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getCalleeName, getMethodName, getObjectProperty, getReceiverName, isFunctionLike, unwrapChain } from "../../core/ast.ts";
import { constInitializer, destructuredMember } from "../../core/scope.ts";
import { collectsKeys, isBoundedWhere, isOwnersUnexpired, isOwnersWindow, keyName, namesUniqueRows, resolveFilter, unwrapValue } from "../../core/query-filter.ts";
import { prismaSchemaFor } from "../../core/prisma-schema.ts";
import { DB_RECEIVER_HINTS } from "../../core/signals.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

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
 * ✅ const rows = await optionRepository.findMany({ orgId });  // the project's own method
 * ✅ const keys = await prisma.apiKey.findMany({ where: { teamId } });  // one owner's rows
 * ✅ const jobs = await prisma.job.findMany({ where: { planId } }); await deleteJobs(jobs);  // all have to go
 * ✅ await prisma.hold.findMany({ where: { userId: { in: ids }, expiresAt: { gt: new Date() } } });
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

const PRISMA_OPTIONS = new Set(["where", "select", "include", "omit", "orderBy", "cursor", "skip", "take", "distinct", "relationLoadStrategy"]);

/**
 * `attributeOptionRepository.findMany({ orgId })`: no option here is Prisma's, so
 * this calls the project's own method. The query is inside it, and is checked there.
 */
const isOwnMethod = (options: AstNode): boolean => {
  const props = options.properties as AstNode[];
  return props.length > 0 && props.every((p) => p.type === "Property" && !p.computed && !PRISMA_OPTIONS.has(keyName(p) ?? "where"));
};

/**
 * `CalendarRepository.findMany({ where })`: a static method of the project's own class.
 * Prisma's methods hang off a client (`prisma.calendar`), never off a class. An import
 * has to say what it is by name: `import { User } from "./models"` may be a delegate.
 */
const isOwnStaticMethod = (call: AstNode, ctx: DiagnosticContext): boolean => {
  const object = unwrapChain(unwrapChain(call.callee as AstNode)?.object as AstNode);
  if (object?.type !== "Identifier") return false;
  const kind = ctx.scope.resolveIdentifier(object)?.kind;
  return kind === "class" || (kind === "import" && /^[A-Z]\w*(?:Repository|Repo|Service|Dao|DAO)$/.test(object.name));
};

/** Tables whose rows are written by the developers, or come from a standard: as long as the code says. */
const DEVELOPERS_TABLE_RE = /(?:^|\.)(?:feature|featureFlag|permission|country|countrie|currency|currencie|language|locale|timezone)s?$/i;

/** `distinct: ["email"]` with `email: { in: emails }`: one row at most for each that was listed. */
const isOnePerListed = (options: AstNode, where: AstNode | undefined, ctx: DiagnosticContext): boolean => {
  const distinct = getObjectProperty(options, "distinct")?.value as AstNode | undefined;
  const columns = distinct?.type === "ArrayExpression" ? (distinct.elements as AstNode[]) : distinct ? [distinct] : [];
  const filter = resolveFilter(where, ctx);
  if (columns.length !== 1 || typeof columns[0]?.value !== "string" || filter?.type !== "ObjectExpression") return false;
  const listed = getObjectProperty(filter, columns[0].value)?.value as AstNode | undefined;
  return listed?.type === "ObjectExpression" && getObjectProperty(listed, "in") !== null;
};

/** The public holidays of one country: a standard's list, as the countries themselves are. */
const isOneCountrysHolidays = (receiver: string, where: AstNode | undefined, ctx: DiagnosticContext): boolean => {
  const filter = /holiday\w*$/i.test(receiver) ? resolveFilter(where, ctx) : null;
  const country = filter?.type === "ObjectExpression" ? (filter.properties as AstNode[]).find((p) => /^country(?:_?(?:code|id))?$/i.test(keyName(p) ?? "")) : undefined;
  return !!country && unwrapValue(country.value as AstNode).type !== "ObjectExpression";
};

/** `rows.length > 1`, `rows.length !== 1`, `rows.length >= 2`. */
const isMoreThanOne = (test: AstNode, name: string): boolean => {
  const length = test.type === "BinaryExpression" ? unwrapChain(test.left as AstNode) : null;
  const isLength = length?.type === "MemberExpression" && length.property.name === "length" && length.object.name === name;
  return isLength && ((/^(?:>|!==?)$/.test(test.operator) && test.right.value === 1) || (test.operator === ">=" && test.right.value === 2));
};

/** `const orgs = await …findMany(…); if (orgs.length > 1) throw …`: the code goes on with one row, and says so. */
const expectsOneRow = (call: AstNode): boolean => {
  const made = call.parent?.type === "AwaitExpression" ? call.parent.parent : null;
  const block = made?.type === "VariableDeclarator" && made.id.type === "Identifier" ? made.parent?.parent : null;
  if (block?.type !== "BlockStatement") return false;
  return (block.body as AstNode[]).some((s) => {
    if (s.type !== "IfStatement" || s.start < call.end || !isMoreThanOne(s.test as AstNode, made!.id.name)) return false;
    const last = s.consequent.type === "BlockStatement" ? (s.consequent.body as AstNode[]).at(-1) : (s.consequent as AstNode);
    return last?.type === "ReturnStatement" || last?.type === "ThrowStatement";
  });
};

const REMOVES_RE = /^(?:delete|cancel|remove|unschedule)(?![a-z])/;

/** Does the filter name what the rows belong to, however far: `step: { workflow: { teamId } }`? `{ not: id }` names all the others. */
const namesOwnerSomewhere = (filter: AstNode | null): boolean =>
  filter !== null &&
  collectDescendants(
    filter,
    (n) => n.type === "Property" && /^(?:id|\w*[a-z]Id|\w+_id)$/.test(keyName(n) ?? "") && !["Literal", "ConditionalExpression"].includes(unwrapValue(n.value as AstNode).type),
    (n) => n.type === "Property" && /^(?:not|none|notIn|NOT)$/.test(keyName(n) ?? ""),
  ).some((p) => unwrapValue(p.value as AstNode).type !== "ObjectExpression" || getObjectProperty(unwrapValue(p.value as AstNode), "in") !== null);

/**
 * `const reminders = await …findMany({ where: { workflowId } }); await deleteReminders(reminders);`:
 * read for nothing but to be removed with what they belong to. A `take` would leave the rest behind.
 */
const removesEveryRow = (call: AstNode, where: AstNode | undefined, ctx: DiagnosticContext): boolean => {
  const made = call.parent?.type === "AwaitExpression" ? call.parent.parent : null;
  const binding = made?.type === "VariableDeclarator" && made.id.type === "Identifier" ? ctx.scope.resolveIdentifier(made.id as AstNode) : null;
  if (!binding || !namesOwnerSomewhere(resolveFilter(where, ctx))) return false;
  const uses = collectDescendants(ctx.program, (n) => n.type === "Identifier" && n.name === binding.name && n !== binding.declNode && ctx.scope.resolveIdentifier(n) === binding);
  const isRemoved = (n: AstNode): boolean => n.parent?.type === "CallExpression" && (n.parent.arguments as AstNode[]).includes(n) && REMOVES_RE.test((getCalleeName(n.parent) ?? "").split(".").pop()!);
  const isLength = (n: AstNode): boolean => n.parent?.type === "MemberExpression" && n.parent.object === n && !n.parent.computed && n.parent.property.name === "length";
  return uses.some(isRemoved) && uses.every((n) => isRemoved(n) || isLength(n));
};

/** What each `return` of a function gives back, or null when one gives nothing. */
const returnedBy = (fn: AstNode): AstNode[] | null => {
  if (fn.body?.type !== "BlockStatement") return fn.body ? [fn.body as AstNode] : null;
  const results = collectDescendants(fn.body as AstNode, (n) => n.type === "ReturnStatement", isFunctionLike).map((r) => r.argument as AstNode | null);
  return results.length > 0 && results.every(Boolean) ? (results as AstNode[]) : null;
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
  // A filter that names every column of a unique key, which only the schema says.
  // `const where = await this.filterFor(userId)`: bounded when everything that helper returns is.
  refute: (node, { module, graph }) => {
    const raw = getObjectProperty((node.arguments as AstNode[])[0]!, "where")?.value as AstNode | undefined;
    const table = (getReceiverName(node) ?? "").split(".").pop();
    const model = raw && prismaSchemaFor(module.filePath, graph)?.models.find((m) => m.clientProperty === table);
    if (model && namesUniqueRows(raw, model.uniqueKeys, module)) return true;
    const id = raw && unwrapValue(raw);
    const binding = id?.type === "Identifier" ? module.scope.resolveIdentifier(id) : null;
    const taken = destructuredMember(binding);
    const from = taken?.object ?? constInitializer(binding) ?? (id?.type === "CallExpression" || id?.type === "AwaitExpression" ? id : null);
    const call = from?.type === "AwaitExpression" ? (from.argument as AstNode) : from;
    const found = call?.type === "CallExpression" ? graph.resolveCall(call, module.filePath) : null;
    const returned = found && returnedBy(found.fn);
    if (!returned) return false;
    return returned.every((result) => {
      // `return []` for "nobody": not a filter, so the caller has answered before it queries.
      if (unwrapValue(result).type === "ArrayExpression") return returned.length > 1 && (unwrapValue(result).elements as unknown[]).length === 0;
      const whole = resolveFilter(result, found.module);
      const part = taken && whole ? (whole.type === "ObjectExpression" ? (getObjectProperty(whole, taken.key)?.value as AstNode | undefined) : null) : result;
      return isBoundedWhere(part, result, getReceiverName(node) ?? "", found.module) || isOwnersWindow(part, found.module);
    });
  },
  create: (ctx) => ({
    CallExpression: (node) => {
      if (getMethodName(node) !== "findMany") return;

      const receiver = getReceiverName(node);
      if (!receiver || !isDbReceiver(receiver)) return;

      // No options object at all → not enough signal to flag precisely.
      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0 || arg0.type !== "ObjectExpression") return;

      // A `take`/`limit` anywhere in the options means it is already bounded.
      if (findDescendant(arg0, isBoundProp) !== null) return;
      if (isOwnMethod(arg0) || isOwnStaticMethod(node, ctx)) return;
      const where = getObjectProperty(arg0, "where")?.value as AstNode | undefined;
      if (DEVELOPERS_TABLE_RE.test(receiver) || isOnePerListed(arg0, where, ctx) || isOneCountrysHolidays(receiver, where, ctx) || expectsOneRow(node) || removesEveryRow(node, where, ctx)) return;
      if (isBoundedWhere(where, node, receiver, ctx) || isOwnersWindow(where, ctx) || isOwnersUnexpired(where, ctx) || collectsKeys(node, arg0, where, ctx)) return;

      ctx.report(
        node,
        "`findMany` has no `take`/`limit` — the result set is unbounded and grows with the table.",
      );
    },
  }),
});
