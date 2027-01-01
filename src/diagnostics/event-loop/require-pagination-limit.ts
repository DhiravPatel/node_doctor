import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getMethodName, getObjectProperty, getReceiverName, isFunctionLike, unwrapChain } from "../../core/ast.ts";
import { constInitializer, destructuredMember } from "../../core/scope.ts";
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

/** Columns that identify one row, so a list of them limits the rows to its own length. */
const PRIMARY_KEYS = new Set(["id", "uuid", "uid"]);
const UNIQUE_KEYS = new Set([...PRIMARY_KEYS, "slug"]);
/** `user.email` names one account; `attendee.email` recurs in every booking that person made. */
const PERSON_KEYS = new Set(["email", "username"]);
/** `team` by `slug` names one team; `eventType` by `slug` is everybody's "30min". */
const GROUP_MODEL_RE = /(?:team|organi[sz]ation|org|workspace|tenant|company)s?$/i;
const PERSON_MODEL_RE = /(?:user|account|customer|admin|employee)s?$/i;

/** The operators of `{ in: ids }`; a relation filter (`{ teamId }`) has none of them. */
const hasOperator = (value: AstNode, names: string[]): boolean =>
  value.type === "ObjectExpression" && (value.properties as AstNode[]).some((op) => names.includes(keyName(op) ?? ""));

/**
 * `where: { id }`, `where: { email: { in: emails } }` — a unique column matches at
 * most one row per value supplied, so the caller's own list is already the limit.
 */
const selectsByUniqueKey = (where: AstNode, model: string): boolean =>
  (where.properties as AstNode[]).some((p) => {
    const name = keyName(p);
    if (name === null || !(UNIQUE_KEYS.has(name) || (PERSON_KEYS.has(name) && PERSON_MODEL_RE.test(model)))) return false;
    const value = unwrap(p.value as AstNode);
    // An operator object bounds the rows only when it is a list of keys.
    return value.type === "ObjectExpression" ? hasOperator(value, ["in", "equals"]) : PRIMARY_KEYS.has(name) || (name === "slug" && GROUP_MODEL_RE.test(model) && isScalarValue(value));
  });

/** `userId`, `bookingUid`, `org_id` — a scalar foreign-key column name. */
const FOREIGN_KEY_RE = /^(?:[a-z][A-Za-z0-9]*(?:Id|Uid|Uuid|UUID)|[a-z][a-z0-9]*_(?:id|uid))$/;

/**
 * Keys whose target is a shared category rather than an owner: every row of an
 * app type, a feature flag, or a role spans the whole table, not one account.
 */
const CATEGORY_KEY_RE =
  // An event type (`eventTypeId`) is a thing one person made, not a kind of thing.
  /(?:app|feature|role|permission|(?<!event_?)type|kind|category|plan|provider|country|region|locale|language|currency|status|tag)(?:_?(?:id|uid|uuid))$/i;

const unwrap = (n: AstNode): AstNode =>
  n.type === "TSNonNullExpression" || n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression"
    ? unwrap(n.expression as AstNode)
    : // `req.session?.user.id` is one value, as `req.session.user.id` is.
      (unwrapChain(n) ?? n);

/**
 * A single concrete value: `userId`, `ctx.user.id`, `42`. Not `{ in: [...] }`,
 * not `x ? y : undefined`, and not `null` — `parentId: null` selects every root
 * row in the table.
 */
const isScalarValue = (n: AstNode): boolean => {
  const v = unwrap(n);
  if (v.type === "Identifier") return v.name !== "undefined";
  if (v.type === "Literal") return v.value !== null;
  if (v.type === "UnaryExpression") return v.operator === "-" && v.argument?.type === "Literal";
  // `userId ?? -1` is one value whichever side it takes.
  if (v.type === "LogicalExpression" && v.operator !== "&&") return isScalarValue(v.left as AstNode) && isScalarValue(v.right as AstNode);
  return v.type === "MemberExpression" || v.type === "TemplateLiteral";
};

/** Relations to a shared category: `app: { id }` selects every row of that app. */
const CATEGORY_RELATION_RE = /^(?:app|feature|role|permission|type|kind|category|plan|provider|country|region|locale|language|currency|status|tag)s?$/i;

/**
 * `where: { userId }`, `where: { teamId: team.id, accepted: true }` — the rows
 * belong to one owner, so the result grows with that owner's data, not with the
 * table, and the caller almost always needs all of them (a `take` would silently
 * truncate a user's credentials or a booking's attendees). The owner may be reached
 * through one relation: `team: { id }`, `members: { some: { userId } }`. Not through
 * two: `eventType: { teamId }` selects every booking of every event type of a team,
 * and those multiply.
 */
const scopedToOneOwner = (where: AstNode, model: string): boolean =>
  hasOwnerKey(where, model) ||
  (where.properties as AstNode[]).some((p) => {
    const name = keyName(p);
    if (name === null || CATEGORY_KEY_RE.test(name) || CATEGORY_RELATION_RE.test(name)) return false;
    const value = unwrap(p.value as AstNode);
    if (value.type !== "ObjectExpression" || /^(?:AND|OR|NOT)$/.test(name)) return false;
    // `every` and `none` also match rows with no relation at all.
    if (hasOperator(value, ["every", "none", "isNot", "not"])) return false;
    const some = getObjectProperty(value, "some")?.value as AstNode | undefined;
    if (some?.type === "ObjectExpression") return selectsOneRow(some) || hasOwnerKey(some) || namesOneMember(some);
    const is = getObjectProperty(value, "is")?.value as AstNode | undefined;
    return selectsOneRow(is?.type === "ObjectExpression" ? is : value, name);
  });

/** `assignedUsers: { some: { member: { userId } } }`: one membership of one person. */
const namesOneMember = (some: AstNode): boolean => {
  const member = getObjectProperty(some, "member")?.value as AstNode | undefined;
  const userId = member?.type === "ObjectExpression" ? getObjectProperty(member, "userId") : null;
  return !!userId && isScalarValue(userId.value as AstNode);
};

/** `[orgId, teamId]`, `[teamId, ...(orgId ? [orgId] : [])]`: a list whose longest form is written out. */
const isWrittenOutList = (raw: AstNode | null | undefined): boolean => {
  const list = raw && unwrap(raw);
  if (list?.type === "ConditionalExpression") return isWrittenOutList(list.consequent) && isWrittenOutList(list.alternate);
  return (
    list?.type === "ArrayExpression" &&
    (list.elements as (AstNode | null)[]).every((e) => e !== null && (e.type === "SpreadElement" ? isWrittenOutList(e.argument) : isScalarValue(e)))
  );
};

/** `{ in: [orgId, teamId] }`: two owners, as bounded as one. */
const isFewValues = (value: AstNode): boolean => {
  const v = unwrap(value);
  return v.type === "ObjectExpression" && isWrittenOutList(getObjectProperty(v, "in")?.value as AstNode | undefined);
};

/** `rolePermission` by `roleId`: the parts of one role, where `user` by `roleId` is everyone who has it. */
const isPartOf = (model: string, key: string): boolean => {
  const noun = key.replace(/_?(?:id|uid|uuid)$/i, "");
  const last = model.split(".").pop() ?? "";
  return last.length > noun.length && last.startsWith(noun) && /[A-Z_]/.test(last[noun.length]!);
};

/** `userId: user.id`: a foreign key to an owner, with a concrete value. */
const hasOwnerKey = (where: AstNode, model = ""): boolean =>
  (where.properties as AstNode[]).some((p) => {
    const name = keyName(p);
    return name !== null && FOREIGN_KEY_RE.test(name) && (!CATEGORY_KEY_RE.test(name) || isPartOf(model, name)) && (isScalarValue(p.value as AstNode) || isFewValues(p.value as AstNode));
  });

/** `{ id: teamId }`: exactly one parent row, by a concrete value. */
const selectsOneRow = (relation: AstNode, relationName = ""): boolean =>
  (relation.properties as AstNode[]).some((p) => {
    const name = keyName(p) ?? "";
    // `user: { email }` names one account; `attendees: { email }` does not.
    return (PRIMARY_KEYS.has(name) || (PERSON_KEYS.has(name) && PERSON_MODEL_RE.test(relationName))) && isScalarValue(p.value as AstNode);
  });

/** Is this filter limited by its own terms? An `OR` is when every branch is, an `AND` when any is. */
const isBoundedFilter = (filter: AstNode | null | undefined, model: string): boolean => {
  if (filter?.type !== "ObjectExpression") return false;
  if (selectsByUniqueKey(filter, model) || scopedToOneOwner(filter, model)) return true;
  // `...(id ? { id } : { userId })`: whichever is spread in, it limits the rows.
  const spreads = (filter.properties as AstNode[]).filter((p) => p.type === "SpreadElement").map((p) => unwrap(p.argument as AstNode));
  if (spreads.some((s) => s.type === "ConditionalExpression" && isBoundedFilter(unwrap(s.consequent), model) && isBoundedFilter(unwrap(s.alternate), model))) return true;
  const branches = (key: string): AstNode[] => {
    const value = getObjectProperty(filter, key)?.value as AstNode | undefined;
    return value?.type === "ArrayExpression" ? (value.elements as AstNode[]) : value?.type === "ObjectExpression" ? [value] : [];
  };
  const either = branches("OR");
  return (either.length > 0 && either.every((f) => isBoundedFilter(f, model))) || branches("AND").some((f) => isBoundedFilter(f, model));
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

/** The filter itself, or the object a `const where = { … }` holds. */
const resolveFilter = (raw: AstNode | null | undefined, ctx: Pick<DiagnosticContext, "scope">): AstNode | null => {
  if (!raw) return null;
  const node = unwrap(raw);
  const init = node.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(node)) : null;
  return init ? unwrap(init) : node;
};

/** `where.id = id;` as the property it adds, when it is written to the variable `id` names. */
const addedProperty = (statement: AstNode, name: string): AstNode | null => {
  const set = statement.type === "ExpressionStatement" ? unwrap(statement.expression as AstNode) : null;
  if (set?.type !== "AssignmentExpression" || set.operator !== "=" || set.left.type !== "MemberExpression" || set.left.computed) return null;
  const on = unwrap(set.left.object as AstNode);
  return on.type === "Identifier" && on.name === name ? { type: "Property", computed: false, key: set.left.property, value: set.right, start: set.start, end: set.end } : null;
};

/**
 * `const where = {}; if (id) where.id = id; else where.slug = slug;`: bounded when what is
 * always added bounds it, counting an `if` only when each of its branches does.
 */
const isBoundedByAdding = (statements: AstNode[], name: string, model: string): boolean => {
  const added = statements.map((s) => addedProperty(s, name)).filter((p): p is AstNode => p !== null);
  if (added.length > 0 && isBoundedFilter({ type: "ObjectExpression", properties: added, start: 0, end: 0 }, model)) return true;
  const inside = (s: AstNode): AstNode[] => (s.type === "BlockStatement" ? (s.body as AstNode[]) : [s]);
  return statements.some((s) => s.type === "IfStatement" && !!s.alternate && isBoundedByAdding(inside(s.consequent), name, model) && isBoundedByAdding(inside(s.alternate), name, model));
};

/**
 * `let where; if (byId) where = { id }; else where = { userId };`: bounded when the last step
 * to set it, before the query, sets a bounded filter whichever way it goes.
 */
const isBoundedByAssigning = (statements: AstNode[], name: string, model: string): boolean => {
  const sets = (s: AstNode): boolean =>
    findDescendant(s, (n) => n.type === "AssignmentExpression" && n.left.type === "Identifier" && n.left.name === name) !== null;
  const last = statements.filter(sets).at(-1);
  if (!last) return false;
  const inside = (s: AstNode): AstNode[] => (s.type === "BlockStatement" ? (s.body as AstNode[]) : [s]);
  if (last.type === "IfStatement") return !!last.alternate && isBoundedByAssigning(inside(last.consequent), name, model) && isBoundedByAssigning(inside(last.alternate), name, model);
  const set = last.type === "ExpressionStatement" ? unwrap(last.expression as AstNode) : null;
  return set?.type === "AssignmentExpression" && set.operator === "=" && set.left.name === name && isBoundedFilter(unwrap(set.right as AstNode), model);
};

/** Is the filter bounded, written out or put together in steps before the query? */
const isBoundedWhere = (raw: AstNode | null | undefined, query: AstNode, model: string, ctx: Pick<DiagnosticContext, "scope">): boolean => {
  const filter = resolveFilter(raw, ctx);
  if (isBoundedFilter(filter, model)) return true;
  // `byProfile ? { id: { in: ids } } : { username: { in: names } }`
  if (filter?.type === "ConditionalExpression") return isBoundedWhere(filter.consequent, query, model, ctx) && isBoundedWhere(filter.alternate, query, model, ctx);
  const id = raw && unwrap(raw);
  const declared = id?.type === "Identifier" ? ctx.scope.resolveIdentifier(id)?.declNode.parent?.parent : null;
  if (declared?.type !== "VariableDeclaration" || declared.parent?.type !== "BlockStatement") return false;
  const steps = (declared.parent.body as AstNode[]).filter((s) => s.start > declared.start && s.end < query.start);
  return isBoundedByAdding(steps, id!.name, model) || isBoundedByAssigning(steps, id!.name, model);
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
  // `const where = await this.filterFor(userId)`: bounded when everything that helper returns is.
  refute: (node, { module, graph }) => {
    const raw = getObjectProperty((node.arguments as AstNode[])[0]!, "where")?.value as AstNode | undefined;
    const id = raw && unwrap(raw);
    const binding = id?.type === "Identifier" ? module.scope.resolveIdentifier(id) : null;
    const taken = destructuredMember(binding);
    const from = taken?.object ?? constInitializer(binding) ?? (id?.type === "CallExpression" || id?.type === "AwaitExpression" ? id : null);
    const call = from?.type === "AwaitExpression" ? (from.argument as AstNode) : from;
    const found = call?.type === "CallExpression" ? graph.resolveCall(call, module.filePath) : null;
    const returned = found && returnedBy(found.fn);
    if (!returned) return false;
    return returned.every((result) => {
      // `return []` for "nobody": not a filter, so the caller has answered before it queries.
      if (unwrap(result).type === "ArrayExpression") return returned.length > 1 && (unwrap(result).elements as unknown[]).length === 0;
      const whole = resolveFilter(result, found.module);
      const part = taken && whole ? (whole.type === "ObjectExpression" ? (getObjectProperty(whole, taken.key)?.value as AstNode | undefined) : null) : result;
      return isBoundedWhere(part, result, getReceiverName(node) ?? "", found.module);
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
      if (isBoundedWhere(getObjectProperty(arg0, "where")?.value as AstNode | undefined, node, receiver, ctx)) return;

      ctx.report(
        node,
        "`findMany` has no `take`/`limit` — the result set is unbounded and grows with the table.",
      );
    },
  }),
});
