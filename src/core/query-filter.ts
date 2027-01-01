/**
 * Does a query's filter limit its rows by itself: to keys that were listed, or to what one
 * owner has? Read from the filter's own text, written out or put together in steps.
 */

import type { AstNode, DiagnosticContext } from "./types.ts";
import { getObjectProperty, unwrapChain } from "./ast.ts";
import { constInitializer } from "./scope.ts";
import { findDescendant } from "./walk.ts";

export const keyName = (p: AstNode): string | null =>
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
export const selectsByUniqueKey = (where: AstNode, model: string): boolean =>
  (where.properties as AstNode[]).some((p) => {
    const name = keyName(p);
    if (name === null || !(UNIQUE_KEYS.has(name) || (PERSON_KEYS.has(name) && PERSON_MODEL_RE.test(model)))) return false;
    const value = unwrapValue(p.value as AstNode);
    // An operator object bounds the rows only when it is a list of keys.
    return value.type === "ObjectExpression" ? hasOperator(value, ["in", "$in", "equals", "$eq"]) : PRIMARY_KEYS.has(name) || (name === "slug" && GROUP_MODEL_RE.test(model) && isScalarValue(value));
  });

/** `userId`, `bookingUid`, `org_id` — a scalar foreign-key column name. */
const FOREIGN_KEY_RE = /^(?:[a-z][A-Za-z0-9]*(?:Id|Uid|Uuid|UUID)|[a-z][a-z0-9_]*_(?:id|uid))$/;

/**
 * Keys whose target is a shared category rather than an owner: every row of an
 * app type, a feature flag, or a role spans the whole table, not one account.
 */
export const CATEGORY_KEY_RE =
  // An event type (`eventTypeId`) is a thing one person made, not a kind of thing.
  /(?:app|feature|role|permission|(?<!event_?)type|kind|category|plan|provider|country|region|locale|language|currency|status|tag)(?:_?(?:id|uid|uuid))$/i;

export const unwrapValue = (n: AstNode): AstNode =>
  n.type === "TSNonNullExpression" || n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression"
    ? unwrapValue(n.expression as AstNode)
    : // `req.session?.user.id` is one value, as `req.session.user.id` is.
      (unwrapChain(n) ?? n);

/**
 * A single concrete value: `userId`, `ctx.user.id`, `42`. Not `{ in: [...] }`,
 * not `x ? y : undefined`, and not `null` — `parentId: null` selects every root
 * row in the table.
 */
const isScalarValue = (n: AstNode): boolean => {
  const v = unwrapValue(n);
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
    const value = unwrapValue(p.value as AstNode);
    if (value.type !== "ObjectExpression" || /^(?:AND|OR|NOT)$/.test(name)) return false;
    // `every` and `none` also match rows with no relation at all.
    if (hasOperator(value, ["every", "none", "isNot", "not"])) return false;
    const some = getObjectProperty(value, "some")?.value as AstNode | undefined;
    if (some?.type === "ObjectExpression") return selectsOneRow(some) || hasOwnerKey(some) || namesOneMember(some);
    if (GROUP_MODEL_RE.test(name) && isOwnGroup(value)) return true;
    const is = getObjectProperty(value, "is")?.value as AstNode | undefined;
    return selectsOneRow(is?.type === "ObjectExpression" ? is : value, name);
  });

/** `team: { members: { some: { userId } } }`: what belongs to the teams one person is in. */
const isOwnGroup = (group: AstNode): boolean => {
  const some = ["members", "memberships", "users"]
    .map((k) => getObjectProperty(group, k)?.value as AstNode | undefined)
    .map((v) => (v?.type === "ObjectExpression" ? (getObjectProperty(v, "some")?.value as AstNode | undefined) : undefined))
    .find(Boolean);
  const userId = some?.type === "ObjectExpression" ? getObjectProperty(some, "userId") : null;
  return !!userId && isScalarValue(userId.value as AstNode);
};

/** `assignedUsers: { some: { member: { userId } } }`: one membership of one person. */
const namesOneMember = (some: AstNode): boolean => {
  const member = getObjectProperty(some, "member")?.value as AstNode | undefined;
  const userId = member?.type === "ObjectExpression" ? getObjectProperty(member, "userId") : null;
  return !!userId && isScalarValue(userId.value as AstNode);
};

/** `[orgId, teamId]`, `[teamId, ...(orgId ? [orgId] : [])]`: a list whose longest form is written out. */
const isWrittenOutList = (raw: AstNode | null | undefined): boolean => {
  const list = raw && unwrapValue(raw);
  if (list?.type === "ConditionalExpression") return isWrittenOutList(list.consequent) && isWrittenOutList(list.alternate);
  return (
    list?.type === "ArrayExpression" &&
    (list.elements as (AstNode | null)[]).every((e) => e !== null && (e.type === "SpreadElement" ? isWrittenOutList(e.argument) : isScalarValue(e)))
  );
};

/** `{ in: [orgId, teamId] }`: two owners, as bounded as one. */
const isFewValues = (value: AstNode): boolean => {
  const v = unwrapValue(value);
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
  const spreads = (filter.properties as AstNode[]).filter((p) => p.type === "SpreadElement").map((p) => unwrapValue(p.argument as AstNode));
  if (spreads.some((s) => s.type === "ConditionalExpression" && isBoundedFilter(unwrapValue(s.consequent), model) && isBoundedFilter(unwrapValue(s.alternate), model))) return true;
  const branches = (key: string): AstNode[] => {
    const value = getObjectProperty(filter, key)?.value as AstNode | undefined;
    return value?.type === "ArrayExpression" ? (value.elements as AstNode[]) : value?.type === "ObjectExpression" ? [value] : [];
  };
  const either = branches("OR");
  return (either.length > 0 && either.every((f) => isBoundedFilter(f, model))) || branches("AND").some((f) => isBoundedFilter(f, model));
};

/** The filter itself, or the object a `const where = { … }` holds. */
export const resolveFilter = (raw: AstNode | null | undefined, ctx: Pick<DiagnosticContext, "scope">): AstNode | null => {
  if (!raw) return null;
  const node = unwrapValue(raw);
  const init = node.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(node)) : null;
  return init ? unwrapValue(init) : node;
};

/** `where.id = id;` as the property it adds, when it is written to the variable `id` names. */
const addedProperty = (statement: AstNode, name: string): AstNode | null => {
  const set = statement.type === "ExpressionStatement" ? unwrapValue(statement.expression as AstNode) : null;
  if (set?.type !== "AssignmentExpression" || set.operator !== "=" || set.left.type !== "MemberExpression" || set.left.computed) return null;
  const on = unwrapValue(set.left.object as AstNode);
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
  const set = last.type === "ExpressionStatement" ? unwrapValue(last.expression as AstNode) : null;
  return set?.type === "AssignmentExpression" && set.operator === "=" && set.left.name === name && isBoundedFilter(unwrapValue(set.right as AstNode), model);
};

/** Is the filter bounded, written out or put together in steps before the query? */
export const isBoundedWhere = (raw: AstNode | null | undefined, query: AstNode, model: string, ctx: Pick<DiagnosticContext, "scope">): boolean => {
  const filter = resolveFilter(raw, ctx);
  if (isBoundedFilter(filter, model)) return true;
  // `byProfile ? { id: { in: ids } } : { username: { in: names } }`
  if (filter?.type === "ConditionalExpression") return isBoundedWhere(filter.consequent, query, model, ctx) && isBoundedWhere(filter.alternate, query, model, ctx);
  const id = raw && unwrapValue(raw);
  const declared = id?.type === "Identifier" ? ctx.scope.resolveIdentifier(id)?.declNode.parent?.parent : null;
  if (declared?.type !== "VariableDeclaration" || declared.parent?.type !== "BlockStatement") return false;
  const steps = (declared.parent.body as AstNode[]).filter((s) => s.start > declared.start && s.end < query.start);
  return isBoundedByAdding(steps, id!.name, model) || isBoundedByAssigning(steps, id!.name, model);
};
