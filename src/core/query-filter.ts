/**
 * Does a query's filter limit its rows by itself: to keys that were listed, or to what one
 * owner has? Read from the filter's own text, written out or put together in steps.
 */

import type { AstNode, DiagnosticContext } from "./types.ts";
import { getMethodName, getObjectProperty, getReceiverName, isFunctionLike, unwrapChain } from "./ast.ts";
import { constInitializer, destructuredMember } from "./scope.ts";
import { collectDescendants, findDescendant } from "./walk.ts";

type Scoped = Pick<DiagnosticContext, "scope">;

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

/** `hashedLink` by `link`, `verificationToken` by `token`: a secret or a code is issued once. */
const SECRET_KEYS = new Set(["token", "code", "key", "link", "hash"]);
const isOwnSecret = (model: string, key: string): boolean => {
  const last = model.split(".").pop() ?? "";
  return SECRET_KEYS.has(key) && last.length > key.length && last.endsWith(key[0]!.toUpperCase() + key.slice(1));
};

/**
 * A row that says where one person belongs, or how they set things up. A person has a few,
 * so a list of people bounds them, where a list of people does not bound their bookings.
 */
const FEW_PER_PERSON_RE = /(?:membership|member|profile|setting|preference)s?$/i;
const PERSON_ID_RE = /^user_?(?:id|uid|uuid)$/i;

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
    if (name === null) return false;
    const value = unwrapValue(p.value as AstNode);
    // A list of names finds one profile each, or one in each of a few organizations.
    if (FEW_PER_PERSON_RE.test(model) && (PERSON_ID_RE.test(name) || PERSON_KEYS.has(name))) return hasOperator(value, ["in"]);
    if (isOwnSecret(model, name)) return hasOperator(value, ["in", "equals"]) || isScalarValue(value);
    if (!(UNIQUE_KEYS.has(name) || (PERSON_KEYS.has(name) && PERSON_MODEL_RE.test(model)))) return false;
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
    // `attributeOption` by `attribute: { teamId }`: the parts of what one owner has.
    if (!GROUP_MODEL_RE.test(name) && !PERSON_MODEL_RE.test(name) && isPartOf(model, `${name}Id`) && hasOwnerKey(value)) return true;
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

/** `teamId`, `organizationId`: the key of a group of people. */
const GROUP_ID_RE = /^(?:team|org|organi[sz]ation|workspace|tenant|company)_?(?:id|uid|uuid)$/i;
/** `getUserAdminTeams`, `getTeamIdsWithPermission`, `findUserMemberships`. */
const GROUPS_OF_RE = /(?:[Tt]eam|[Oo]rgani[sz]ation|[Ww]orkspace|[Mm]embership)s?(?![a-z])/;
const READS = new Set(["findMany", "findFirst", "findUnique", "findUniqueOrThrow", "findFirstOrThrow"]);
/** What gives back the same rows, fewer of them, or one value for each. */
const KEEPS_ROWS = new Set(["map", "filter", "then", "slice", "sort", "flat"]);

/** `userId`, `user.id`, `ctx.user.id`: who is asking. */
const isPerson = (raw: AstNode | null | undefined): boolean => {
  const v = raw && unwrapValue(raw);
  if (v?.type === "Identifier") return PERSON_ID_RE.test(v.name);
  if (v?.type !== "MemberExpression" || v.computed) return false;
  const on = unwrapValue(v.object as AstNode);
  return PERSON_ID_RE.test(v.property.name) || (v.property.name === "id" && /^user$/i.test(on.type === "MemberExpression" ? (on.property?.name ?? "") : (on.name ?? "")));
};

/**
 * Are these the groups one person is in? Nobody is in many, where the teams of an
 * organization, or the ones a caller lists, can be any number.
 */
const isOwnGroups = (raw: AstNode | null | undefined, ctx: Scoped, hops = 12): boolean => {
  const v = raw && unwrapValue(raw);
  if (!v || hops === 0) return false;
  const own = (n: AstNode | null | undefined): boolean => isOwnGroups(n, ctx, hops - 1);
  if (v.type === "AwaitExpression") return own(v.argument);
  // `user?.teams?.map(…) ?? []`
  if (v.type === "LogicalExpression" && v.operator !== "&&") return own(v.left) && ((unwrapValue(v.right).type === "ArrayExpression" && unwrapValue(v.right).elements.length === 0) || own(v.right));
  if (v.type === "MemberExpression") return !v.computed && own(v.object);
  if (v.type === "Identifier") {
    const binding = ctx.scope.resolveIdentifier(v);
    return own(constInitializer(binding) ?? destructuredMember(binding)?.object ?? lastGiven(v, ctx));
  }
  if (v.type !== "CallExpression") return false;
  const method = getMethodName(v) ?? (v.callee.type === "Identifier" ? (v.callee.name as string) : "");
  const first = (v.arguments as AstNode[])[0];
  const on = unwrapValue(v.callee as AstNode).object as AstNode | undefined;
  if (on && KEEPS_ROWS.has(method)) return own(on);
  if (on?.type === "Identifier" && ((on.name === "Promise" && method === "all") || (on.name === "Array" && method === "from"))) return own(first);
  if (READS.has(method)) {
    const where = first?.type === "ObjectExpression" ? resolveFilter(getObjectProperty(first, "where")?.value as AstNode | undefined, ctx) : null;
    const model = getReceiverName(v) ?? "";
    if (where?.type !== "ObjectExpression") return false;
    if (/(?:^|\.)user$/i.test(model)) return isPerson(getObjectProperty(where, "id")?.value as AstNode | undefined);
    return /member(?:ship)?s?$/i.test(model) ? isScalarKey(where, "userId") : GROUP_MODEL_RE.test(model) && isOwnGroup(where);
  }
  const given = (v.arguments as AstNode[]).flatMap((a) => (a.type === "ObjectExpression" ? (a.properties as AstNode[]).map((p) => p.value as AstNode) : [a]));
  return GROUPS_OF_RE.test(method) && given.some(isPerson);
};

const isScalarKey = (filter: AstNode, key: string): boolean => {
  const value = getObjectProperty(filter, key)?.value as AstNode | undefined;
  return !!value && isScalarValue(value);
};

/** `{ teamId: { in: myTeamIds } }`: as `{ teamId }`, for the few teams of one person. Not the people in them. */
const isOfOwnGroups = (filter: AstNode, model: string, ctx: Scoped): boolean =>
  !PERSON_MODEL_RE.test(model) &&
  !FEW_PER_PERSON_RE.test(model) &&
  (filter.properties as AstNode[]).some((p) => {
    const value = GROUP_ID_RE.test(keyName(p) ?? "") ? unwrapValue(p.value as AstNode) : null;
    return value?.type === "ObjectExpression" && isOwnGroups(getObjectProperty(value, "in")?.value as AstNode | undefined, ctx);
  });

/** `{ teamId: null, type: "SYSTEM" }`: the rows that come with the product, next to an owner's. */
const comesWithProduct = (filter: AstNode): boolean => {
  const props = filter.type === "ObjectExpression" ? (filter.properties as AstNode[]).filter((p) => p.type === "Property") : [];
  const literal = (test: (value: unknown) => boolean): boolean => props.some((p) => p.value.type === "Literal" && test(p.value.value));
  return props.some((p) => FOREIGN_KEY_RE.test(keyName(p) ?? "") && p.value.type === "Literal" && p.value.value === null) && literal((v) => typeof v === "string" && /^(?:system|default|built_?in)$/i.test(v));
};

/**
 * `OR: slots.map((slot) => ({ start: slot.start, eventTypeId }))`: every filter it makes, as
 * one. What the callback takes from the element differs each time, so it is left out.
 */
const mappedFilter = (call: AstNode): AstNode | null => {
  const fn = getMethodName(call) === "map" ? (call.arguments as AstNode[])[0] : null;
  const made = fn && isFunctionLike(fn) ? unwrapValue(fn.body as AstNode) : null;
  if (made?.type !== "ObjectExpression") return null;
  const identifiers = (n: AstNode): AstNode[] => (n.type === "Identifier" ? [n] : collectDescendants(n, (x) => x.type === "Identifier"));
  const names = new Set((fn!.params as AstNode[]).flatMap(identifiers).map((n) => n.name));
  const fixed = (made.properties as AstNode[]).filter((p) => p.type === "Property" && !identifiers(p.value as AstNode).some((n) => names.has(n.name)));
  return { ...made, properties: fixed };
};

/** The filters in an `OR` or `AND`. Null stands for one that cannot be read. */
const filtersIn = (raw: AstNode | null | undefined, ctx: Scoped): (AstNode | null)[] => {
  const v = raw && unwrapValue(raw);
  if (v?.type === "ObjectExpression") return [v];
  if (v?.type === "CallExpression") return [mappedFilter(v)];
  if (v?.type === "ConditionalExpression") return [...filtersIn(v.consequent, ctx), ...filtersIn(v.alternate, ctx)];
  if (v?.type !== "ArrayExpression") return [null];
  return (v.elements as (AstNode | null)[]).flatMap((e) => (e?.type === "SpreadElement" ? filtersIn(e.argument, ctx) : [e]));
};

/** `const or = [{ userId }]; if (x) or.push({ … });`: the list, and where it is added to. */
const builtList = (raw: AstNode | null | undefined, ctx: Scoped): { initial: AstNode; name: string; home: AstNode } | null => {
  const id = raw && unwrapValue(raw);
  const binding = id?.type === "Identifier" ? ctx.scope.resolveIdentifier(id) : null;
  const initial = constInitializer(binding);
  const home = binding?.declNode.parent?.parent?.parent;
  return initial && unwrapValue(initial).type === "ArrayExpression" && home?.type === "BlockStatement" ? { initial: unwrapValue(initial), name: binding!.name, home } : null;
};

const pushedOnto = (n: AstNode, name: string): AstNode[] | null => {
  const call = n.type === "ExpressionStatement" ? unwrapValue(n.expression as AstNode) : n;
  const on = call.type === "CallExpression" && getMethodName(call) === "push" ? unwrapValue(unwrapValue(call.callee as AstNode).object as AstNode) : null;
  return on?.type === "Identifier" && on.name === name ? (call.arguments as AstNode[]) : null;
};

/** Is this filter limited by its own terms? An `OR` is when every branch is, an `AND` when any is. */
const isBoundedFilter = (filter: AstNode | null | undefined, model: string, ctx: Scoped): boolean => {
  if (filter?.type !== "ObjectExpression") return false;
  if (selectsByUniqueKey(filter, model) || scopedToOneOwner(filter, model) || isOfOwnGroups(filter, model, ctx)) return true;
  // `...(id ? { id } : { userId })`: whichever is spread in, it limits the rows.
  const spreads = (filter.properties as AstNode[]).filter((p) => p.type === "SpreadElement").map((p) => unwrapValue(p.argument as AstNode));
  if (spreads.some((s) => s.type === "ConditionalExpression" && isBoundedFilter(unwrapValue(s.consequent), model, ctx) && isBoundedFilter(unwrapValue(s.alternate), model, ctx))) return true;
  const or = getObjectProperty(filter, "OR")?.value as AstNode | undefined;
  const and = getObjectProperty(filter, "AND")?.value as AstNode | undefined;
  const bounded = (f: AstNode | null): boolean => isBoundedFilter(f, model, ctx);
  return (!!or && isBoundedOr(or, bounded, ctx)) || (!!and && isBoundedAnd(and, bounded, ctx));
};

/** What may be in an `OR`, written in it or pushed onto it. With nothing in it, an `OR` finds nothing. */
const branchesOf = (or: AstNode, ctx: Scoped): (AstNode | null)[] => {
  const built = builtList(or, ctx);
  const pushed = built ? collectDescendants(built.home, (n) => n.type === "CallExpression" && pushedOnto(n, built.name) !== null).flatMap((n) => n.arguments as AstNode[]) : [];
  return [...filtersIn(built?.initial ?? or, ctx), ...pushed.map(unwrapValue)];
};

const isBoundedOr = (or: AstNode, bounded: (f: AstNode | null) => boolean, ctx: Scoped): boolean => {
  const either = branchesOf(or, ctx);
  return either.some(bounded) && either.every((f) => bounded(f) || (f !== null && comesWithProduct(f)));
};

const isBoundedAnd = (and: AstNode, bounded: (f: AstNode | null) => boolean, ctx: Scoped): boolean => {
  const built = builtList(and, ctx);
  // A condition that is there only sometimes, `...(teamId ? [{ teamId }] : [])`, limits nothing.
  const all = built?.initial ?? unwrapValue(and);
  if (all.type === "ArrayExpression" ? (all.elements as (AstNode | null)[]).some(bounded) : bounded(all)) return true;
  if (!built) return false;
  const adds = (statements: AstNode[]): boolean =>
    statements.some((s) => pushedOnto(s, built.name)?.some(bounded) || (s.type === "IfStatement" && !!s.alternate && adds(inside(s.consequent)) && adds(inside(s.alternate))));
  return adds((built.home.body as AstNode[]).filter((s) => s.end < and.start));
};

const inside = (s: AstNode): AstNode[] => (s.type === "BlockStatement" ? (s.body as AstNode[]) : [s]);

/** The filter itself, or the object a `const where = { … }` holds. */
export const resolveFilter = (raw: AstNode | null | undefined, ctx: Scoped): AstNode | null => {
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

/** `teamId`, `eventType?.owner`: written the same way, so the same value. */
const isSameName = (a: AstNode, b: AstNode): boolean => {
  const [x, y] = [unwrapValue(a), unwrapValue(b)];
  if (x.type === "Identifier") return y.type === "Identifier" && x.name === y.name;
  return x.type === "MemberExpression" && y.type === "MemberExpression" && !x.computed && !y.computed && x.property.name === y.property.name && isSameName(x.object as AstNode, y.object as AstNode);
};

/** `if (!a && !b) return;`: after it, one of these holds. */
const oneOfThese = (s: AstNode): AstNode[] => {
  if (s.type !== "IfStatement" || s.alternate || !/^(?:Return|Throw)Statement$/.test(inside(s.consequent).at(-1)?.type ?? "")) return [];
  const parts = (t: AstNode): AstNode[] => (t.type === "LogicalExpression" && t.operator === "&&" ? [...parts(t.left), ...parts(t.right)] : [t]);
  const tests = parts(s.test as AstNode);
  return tests.every((t) => t.type === "UnaryExpression" && t.operator === "!") ? tests.map((t) => t.argument as AstNode) : [];
};

/**
 * `const where = {}; if (id) where.id = id; else where.slug = slug;`: bounded when what is
 * always added bounds it, counting an `if` only when each of its branches does. `else if`
 * is the last branch when the function has returned already if neither holds.
 */
const isBoundedByAdding = (statements: AstNode[], name: string, model: string, ctx: Scoped, before: AstNode[] = []): boolean => {
  const added = statements.map((s) => addedProperty(s, name)).filter((p): p is AstNode => p !== null);
  if (added.length > 0 && isBoundedFilter({ type: "ObjectExpression", properties: added, start: 0, end: 0 }, model, ctx)) return true;
  const eachWay = (s: AstNode, tested: AstNode[]): boolean => {
    if (!isBoundedByAdding(inside(s.consequent), name, model, ctx, before)) return false;
    const tests = [...tested, s.test as AstNode];
    if (!s.alternate) return before.map(oneOfThese).some((one) => one.length > 0 && one.every((o) => tests.some((t) => isSameName(t, o))));
    return s.alternate.type === "IfStatement" ? eachWay(s.alternate, tests) : isBoundedByAdding(inside(s.alternate), name, model, ctx, before);
  };
  return statements.some((s) => s.type === "IfStatement" && eachWay(s, []));
};

/** The last of these statements that writes the variable anywhere inside. */
const lastToSet = (statements: AstNode[], name: string): AstNode | undefined =>
  statements.filter((s) => findDescendant(s, (n) => n.type === "AssignmentExpression" && n.left.type === "Identifier" && n.left.name === name) !== null).at(-1);

/** `where = { id };` as the value it gives. */
const givenValue = (s: AstNode, name: string): AstNode | null => {
  const set = s.type === "ExpressionStatement" ? unwrapValue(s.expression as AstNode) : null;
  return set?.type === "AssignmentExpression" && set.operator === "=" && set.left.name === name ? (set.right as AstNode) : null;
};

/** The value a `let` has where it is read: `ids = own;`, or `if (ids.length > 0) { …; ids = own; }`, after which it is that or empty. */
const lastGiven = (id: AstNode, ctx: Scoped): AstNode | null => {
  const declared = ctx.scope.resolveIdentifier(id)?.declNode.parent?.parent;
  if (declared?.type !== "VariableDeclaration" || declared.parent?.type !== "BlockStatement") return null;
  const steps = (declared.parent.body as AstNode[]).filter((s) => s.start > declared.start && s.end < id.start);
  const last = lastToSet(steps, id.name as string);
  if (last?.type !== "IfStatement") return last ? givenValue(last, id.name as string) : null;
  const { test } = last;
  const isNotEmpty = test.type === "BinaryExpression" && test.operator === ">" && test.right.value === 0 && test.left.type === "MemberExpression" && test.left.property.name === "length" && isSameName(test.left.object as AstNode, id);
  const step = isNotEmpty && !last.alternate ? lastToSet(inside(last.consequent), id.name as string) : null;
  return step ? givenValue(step, id.name as string) : null;
};

/**
 * `let where; if (byId) where = { id }; else where = { userId };`: bounded when the last step
 * to set it, before the query, sets a bounded filter whichever way it goes.
 */
const isBoundedByAssigning = (statements: AstNode[], name: string, model: string, ctx: Scoped): boolean => {
  const last = lastToSet(statements, name);
  if (!last) return false;
  if (last.type === "IfStatement") return !!last.alternate && isBoundedByAssigning(inside(last.consequent), name, model, ctx) && isBoundedByAssigning(inside(last.alternate), name, model, ctx);
  const value = givenValue(last, name);
  return value !== null && isBoundedFilter(unwrapValue(value), model, ctx);
};

/** Is the filter bounded, written out or put together in steps before the query? */
export const isBoundedWhere = (raw: AstNode | null | undefined, query: AstNode, model: string, ctx: Scoped): boolean => {
  const filter = resolveFilter(raw, ctx);
  if (isBoundedFilter(filter, model, ctx)) return true;
  // `byProfile ? { id: { in: ids } } : { username: { in: names } }`
  if (filter?.type === "ConditionalExpression") return isBoundedWhere(filter.consequent, query, model, ctx) && isBoundedWhere(filter.alternate, query, model, ctx);
  const id = raw && unwrapValue(raw);
  const declared = id?.type === "Identifier" ? ctx.scope.resolveIdentifier(id)?.declNode.parent?.parent : null;
  if (declared?.type !== "VariableDeclaration" || declared.parent?.type !== "BlockStatement") return false;
  const before = (declared.parent.body as AstNode[]).filter((s) => s.end < query.start);
  const steps = before.filter((s) => s.start > declared.start);
  return isBoundedByAdding(steps, id!.name, model, ctx, before) || isBoundedByAssigning(steps, id!.name, model, ctx);
};

const DATE_COLUMN_RE = /(?:(?:^|_)(?:date|time|start|end|from|to|until|at)|[a-z](?:Date|Time|At|Start|End))$/;
const STARTS_RE = /^(?:start|from|begin)/i;
const ENDS_RE = /^(?:end|to$|until)/i;

/** What must hold for a row: the filter's own properties, those spread in, and those in its `AND`. */
const mustHold = (filter: AstNode | null, ctx: Scoped, hops = 4): AstNode[] => {
  if (filter?.type !== "ObjectExpression" || hops === 0) return [];
  return (filter.properties as AstNode[]).flatMap((p) => {
    if (p.type === "SpreadElement") return mustHold(resolveFilter(p.argument as AstNode, ctx), ctx, hops - 1);
    if (keyName(p) !== "AND") return [p];
    return filtersIn(p.value as AstNode, ctx).flatMap((f) => mustHold(f, ctx, hops - 1));
  });
};

/** `userId`, `{ in: userIds }`, `attendees: { some: { email } }`, `eventType: { teamId }`: somebody's rows. */
const isSomebodys = (props: AstNode[], depth = 3): boolean =>
  props.some((p) => {
    const name = keyName(p) ?? "";
    const value = p.type === "Property" ? unwrapValue(p.value as AstNode) : null;
    if (!value || /^(?:OR|NOT|none|every|not|isNot)$/.test(name)) return false;
    if ((FOREIGN_KEY_RE.test(name) && !CATEGORY_KEY_RE.test(name)) || PERSON_KEYS.has(name)) return isScalarValue(value) || hasOperator(value, ["in"]);
    return depth > 0 && value.type === "ObjectExpression" && !CATEGORY_RELATION_RE.test(name) && isSomebodys(value.properties as AstNode[], depth - 1);
  });

/**
 * `{ userId: { in: hosts }, startTime: { lte: to }, endTime: { gte: from } }`: what the listed
 * owners have between two dates. Bounded for a page, though it may still be a long list. A
 * window with no owner is everybody's, and one with an open side grows.
 */
export const isOwnersWindow = (raw: AstNode | null | undefined, ctx: Scoped): boolean => {
  const props = mustHold(resolveFilter(raw, ctx), ctx);
  const withLimit = (ops: string[]): string[] =>
    props.filter((p) => DATE_COLUMN_RE.test(keyName(p) ?? "") && hasOperator(unwrapValue(p.value as AstNode), ops)).map((p) => keyName(p)!);
  const until = withLimit(["lt", "lte"]);
  const from = withLimit(["gt", "gte"]);
  // Two ranges that overlap: this one starts before the other ends, and ends after it starts.
  const isClosed = until.some((u) => from.includes(u) || (STARTS_RE.test(u) && from.some((f) => ENDS_RE.test(f)))) || (until.some((u) => ENDS_RE.test(u)) && from.some((f) => STARTS_RE.test(f)));
  return isClosed && isSomebodys(props);
};

const EXPIRES_RE = /^(?:expires?(?:_?(?:at|on|date|time))?|expir(?:y|ation)(?:_?(?:at|on|date|time))?|(?:release|reserved_?until|valid_?until|locked_?until|hold_?until)(?:_?(?:at|date))?)$/i;
const isMomentNow = (raw: AstNode | null | undefined, ctx: Scoped): boolean => {
  const v = resolveFilter(raw, ctx);
  const name = v?.type === "Identifier" ? v.name : v?.type === "MemberExpression" && !v.computed ? v.property.name : "";
  if (/^(?:now|(?:now|current)_?(?:date|time|utc)\w*)$/i.test(String(name))) return true;
  // `new Date()`, `dayjs().toDate()`, `new Date().toISOString()`: no argument says another time.
  const made = v && (v.type === "NewExpression" || v.type === "CallExpression") ? [v, ...collectDescendants(v, (n) => n.type === "NewExpression" || n.type === "CallExpression")] : [];
  return made.length > 0 && made.every((n) => (n.arguments as AstNode[]).length === 0 || n.arguments[0].type === "NewExpression") && made.some((n) => n.callee.type === "Identifier" && /^(?:Date|dayjs|moment)$/.test(n.callee.name));
};

/**
 * `{ userId: { in: hosts }, releaseAt: { gt: now } }`: what the listed owners hold that has not
 * run out. Each row leaves the answer by itself, so it does not grow with the table.
 */
export const isOwnersUnexpired = (raw: AstNode | null | undefined, ctx: Scoped): boolean => {
  const props = mustHold(resolveFilter(raw, ctx), ctx);
  const isOpen = (p: AstNode): boolean => {
    const value = EXPIRES_RE.test(keyName(p) ?? "") ? unwrapValue(p.value as AstNode) : null;
    return value?.type === "ObjectExpression" && ["gt", "gte"].some((op) => isMomentNow(getObjectProperty(value, op)?.value as AstNode | undefined, ctx));
  };
  return props.some(isOpen) && isSomebodys(props);
};

/** `{ parent: { id: { in: ids } } }`, `{ parentId: { in: ids } }`: the children of rows that were listed. */
const isOfListedParents = (raw: AstNode | null | undefined, ctx: Scoped): boolean =>
  mustHold(resolveFilter(raw, ctx), ctx).some((p) => {
    const value = p.type === "Property" ? unwrapValue(p.value as AstNode) : null;
    const key = keyName(p) ?? "";
    if (value?.type !== "ObjectExpression") return false;
    if (/^parent_?id$/i.test(key)) return hasOperator(value, ["in"]);
    const id = key === "parent" ? (getObjectProperty(value, "id")?.value as AstNode | undefined) : undefined;
    return !!id && hasOperator(unwrapValue(id), ["in"]);
  });

/** What an answer is turned into on the way, still one value for each row. */
const KEEPS_IDS = new Set(["map", "filter", "then", "flat", "flatMap", "sort"]);

/** Is this value, through names and `.map((row) => row.id)`, read only as the list of another query's `in`? */
const onlyFiltersOthers = (value: AstNode, ctx: Scoped & Pick<DiagnosticContext, "program">, hops = 4): boolean => {
  const p = value.parent as AstNode | null | undefined;
  if (!p || hops === 0) return false;
  if (/^(?:Await|Chain|TSAs|Logical)Expression$/.test(p.type)) return onlyFiltersOthers(p, ctx, hops);
  if (p.type === "MemberExpression" && p.object === value) {
    // `if (ids.length === 0) return [];`
    if (p.property?.name === "length") return true;
    const call = p.parent as AstNode;
    return call.type === "CallExpression" && call.callee === p && KEEPS_IDS.has(getMethodName(call) ?? "") && onlyFiltersOthers(call, ctx, hops);
  }
  if (p.type === "Property") return p.value === value && /^(?:in|notIn)$/.test(keyName(p) ?? "");
  const name = p.type === "VariableDeclarator" && p.init === value ? (p.id as AstNode) : null;
  const binding = name?.type === "Identifier" ? ctx.scope.resolveIdentifier(name) : null;
  if (!binding) return false;
  const uses = collectDescendants(ctx.program, (n) => n.type === "Identifier" && n !== name && n.name === binding.name && ctx.scope.resolveIdentifier(n) === binding);
  return uses.length > 0 && uses.every((n) => onlyFiltersOthers(n, ctx, hops - 1));
};

/**
 * A query for nothing but `id` whose answer only narrows the next one. A `take` would leave
 * rows out of that one without a word, and the next query is judged by itself. Shown by what
 * is done with it here, or by asking for the children of listed rows, a few for each.
 */
export const collectsKeys = (query: AstNode, options: AstNode, where: AstNode | null | undefined, ctx: Scoped & Pick<DiagnosticContext, "program">): boolean => {
  const select = getObjectProperty(options, "select")?.value as AstNode | undefined;
  const columns = select?.type === "ObjectExpression" ? (select.properties as AstNode[]) : [];
  if (columns.length !== 1 || !PRIMARY_KEYS.has(keyName(columns[0]!) ?? "") || columns[0]!.value.value !== true) return false;
  if (isOfListedParents(where, ctx)) return true;
  return isSomebodys(mustHold(resolveFilter(where, ctx), ctx)) && onlyFiltersOthers(query, ctx);
};

/** The columns a condition holds to a value, or to a list of values. `null` is no value: a unique key lets many rows have it. */
const columnHeld = (p: AstNode): string | null => {
  const name = keyName(p);
  const value = p.type === "Property" ? unwrapValue(p.value as AstNode) : null;
  if (name === null || !value) return null;
  const held = (v: AstNode): boolean => {
    if (v.type !== "ObjectExpression") return isScalarValue(v);
    const equals = getObjectProperty(v, "equals")?.value as AstNode | undefined;
    return equals ? isScalarValue(equals) : hasOperator(v, ["in"]);
  };
  if (held(value)) return name;
  // `parent: { id: { in: ids } }` is `parentId`.
  const id = value.type === "ObjectExpression" ? (getObjectProperty(value, "id")?.value as AstNode | undefined) : undefined;
  return id && held(unwrapValue(id)) ? `${name}Id` : null;
};

/**
 * Does the filter give a value to every column of one unique key? Then the database holds
 * one row at most for each. In an `OR`, each branch has to, with the conditions around it.
 */
export const namesUniqueRows = (raw: AstNode | null | undefined, uniqueKeys: readonly string[][], ctx: Scoped): boolean => {
  const named = (filter: AstNode | null, around: readonly string[], hops: number): boolean => {
    if (filter?.type !== "ObjectExpression") return false;
    const props = mustHold(filter, ctx);
    const columns = [...around, ...props.map(columnHeld).filter((c): c is string => c !== null)];
    if (uniqueKeys.some((key) => key.every((column) => columns.includes(column)))) return true;
    const or = props.find((p) => keyName(p) === "OR")?.value as AstNode | undefined;
    return !!or && hops > 0 && branchesOf(or, ctx).length > 0 && branchesOf(or, ctx).every((f) => named(f, columns, hops - 1));
  };
  return named(resolveFilter(raw, ctx), [], 2);
};
