import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import {
  getMethodName,
  staticMemberPath,
  hasInterpolation,
  isStringConcatWithVariable,
  looksCallerControlled,
  findEnclosingFunction,
  getObjectProperty,
  isSecurityShaped,
} from "../../core/ast.ts";
import { findDescendant } from "../../core/walk.ts";
import { constInitializer, destructuredMember, holdsOneValue } from "../../core/scope.ts";
import type { Binding, ScopeResolver } from "../../core/scope.ts";

/**
 * A caller-controlled object passed straight into a Mongo/Mongoose query filter,
 * or a `$where` string built from input. When `req.query`/`req.body` reaches a
 * filter untouched, an attacker submits `{ "password": { "$ne": null } }` or
 * `{ "$where": "..." }` and the operator object is interpreted as query logic —
 * authentication bypass and data exfiltration.
 *
 * We only fire on the unambiguous shapes: the whole request container as the
 * filter, a top-level spread of caller data, or a `$where` built from input. One
 * uncast body field is reported only where `{ "$ne": null }` changes the outcome
 * by itself: it picks what a bulk write touches, or it is the secret the lookup
 * is meant to check. An ordinary `findOne({ id })` stays silent, and so does any
 * field the handler casts or checks.
 *
 * ❌ User.findOne(req.query);
 * ❌ const { query } = req; User.find(query);
 * ❌ User.find({ ...req.body });
 * ❌ User.find({ $where: "this.name == '" + req.query.n + "'" });
 * ❌ Event.deleteMany({ groupId: req.body.groupId });  // {"$ne": null} matches every row
 * ❌ User.findOne({ resetToken: req.body.token });     // {"$ne": null} matches any token
 * ✅ User.findOne({ email: String(req.body.email) }); // explicit scalar field
 * ✅ Event.deleteMany({ groupId: String(req.body.groupId) });
 * ✅ User.findById(req.params.id); // scalar id, cast by the driver
 */

// Mongo/Mongoose filter-taking methods. Deliberately excludes Prisma names
// (findUnique/findMany/findFirst/count/…) so ORM object-literals never match.
const FILTER_METHODS = new Set([
  "find",
  "findOne",
  "findOneAndUpdate",
  "findOneAndDelete",
  "findOneAndReplace",
  "updateOne",
  "updateMany",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "countDocuments",
]);

// Static member paths that denote a whole caller-controlled container object.
const REQUEST_CONTAINERS = new Set([
  "req.body",
  "req.query",
  "req.params",
  "request.body",
  "request.query",
  "request.params",
  "ctx.query",
  "ctx.request.body",
  "ctx.request.query",
]);

/** `const { query } = req` → is `req.query` one of these paths? */
const destructuredPath = (binding: Binding | null, paths: ReadonlySet<string>): boolean => {
  const taken = destructuredMember(binding);
  return taken !== null && paths.has(`${staticMemberPath(taken.object)}.${taken.key}`);
};

/** `req.query` itself, also under a name that always holds it. */
const isRequestContainer = (node: AstNode, scope: ScopeResolver, depth = 0): boolean => {
  if (REQUEST_CONTAINERS.has(staticMemberPath(node) ?? "")) return true;
  if (node.type !== "Identifier" || depth > 3) return false;
  const binding = scope.resolveIdentifier(node);
  const init = constInitializer(binding);
  return destructuredPath(binding, REQUEST_CONTAINERS) || (init !== null && isRequestContainer(init, scope, depth + 1));
};

/**
 * Does this expression carry a KEY SET the caller chose?
 *
 * Branch (b) previously asked `looksCallerControlled(..., ctx.taintedBindings)`,
 * and taint is a file-global set keyed by NAME — so every locally-built filter
 * object in a file that touched the request anywhere got marked. Measured: **21
 * of 21 first-party findings were false**, all of them spreads of objects the
 * author had assembled themselves with literal keys, which is the fix rather than
 * the bug.
 *
 * What actually matters for injection is PROVENANCE OF THE KEYS: `$ne` and `$gt`
 * only reach the driver if the caller decided which keys exist. So the test is
 * syntactic, and it is a PREFIX test rather than set membership — `req.body` is
 * dangerous, and so is `req.body.filter` and `req.query.where.inner`, because the
 * caller owns the key set at every depth below a request container.
 *
 * Three provenances count, and nothing else does:
 *   - a member path rooted at a request container, or at an alias of one, at any depth;
 *   - a name that always holds one: `const q = req.query`, `const { query } = req`;
 *   - an object literal that itself spreads one, since `{ ...req.query }` copies
 *     the caller's keys wholesale.
 */
const isRequestDerivedKeySet = (
  node: AstNode | null | undefined,
  scope: ScopeResolver,
  depth = 0,
): boolean => {
  if (!node || depth > 4) return false;

  // A member path at or below a request container: `req.body`, `req.body.filter`.
  const path = staticMemberPath(node);
  if (path !== null) {
    for (const container of REQUEST_CONTAINERS) {
      if (path === container || path.startsWith(`${container}.`)) return true;
    }
  }

  if (node.type === "MemberExpression") return isRequestDerivedKeySet(node.object, scope, depth + 1);

  // `{ ...req.query, orgId }` — the spread copies the caller's whole key set.
  if (node.type === "ObjectExpression") {
    return ((node.properties as AstNode[] | undefined) ?? []).some(
      (p) => p.type === "SpreadElement" && isRequestDerivedKeySet(p.argument as AstNode, scope, depth + 1),
    );
  }

  // `const where = req.query.where` — follow a fixed alias, nothing looser.
  if (node.type === "Identifier") {
    const binding = scope.resolveIdentifier(node);
    if (destructuredPath(binding, REQUEST_CONTAINERS)) return true;
    return holdsOneValue(binding) && isRequestDerivedKeySet(binding!.initNode, scope, depth + 1);
  }

  return false;
};

/** Writes that touch every document the filter matches. */
const BULK_WRITES = new Set(["deleteMany", "updateMany"]);

/**
 * Does knowing this field prove who the caller is? `isSecurityShaped` also accepts
 * `userId` and `sessionId`, which name a record rather than prove anything.
 */
const isCheckedSecret = (key: string): boolean => isSecurityShaped(key) && !/id$|session/i.test(key);

/** Top-level keys of an SQL ORM's options object, which is not a Mongo filter. */
const ORM_OPTION_KEYS = ["where", "data", "select", "include"];

/** Parsed-body reads. Path params are always strings, so they are not here. */
const BODY_PATHS = new Set(["req.body", "request.body", "ctx.request.body"]);
const ADONIS_CONTAINER_METHODS = new Set(["body", "all", "only", "except"]);
const REQUEST_NAMES = new Set(["req", "request", "ctx.request"]);

/** `request.body()` / `request.input("x")`: the method, when called on a request. */
const requestMethod = (node: AstNode): string | null => {
  if (node.type !== "CallExpression" || node.callee?.type !== "MemberExpression") return null;
  const receiver = staticMemberPath(node.callee.object as AstNode);
  return receiver !== null && REQUEST_NAMES.has(receiver) ? getMethodName(node) : null;
};

/** Is this the whole parsed body? `const body = req.body` and `const { body } = req` count. */
const isBodyContainer = (node: AstNode | null | undefined, scope: ScopeResolver, depth = 0): boolean => {
  if (!node || depth > 3) return false;
  const path = staticMemberPath(node);
  if (path !== null && BODY_PATHS.has(path)) return true;
  if (node.type === "Identifier") {
    const binding = scope.resolveIdentifier(node);
    return destructuredPath(binding, BODY_PATHS) || isBodyContainer(constInitializer(binding), scope, depth + 1);
  }
  const method = requestMethod(node);
  return method !== null && ADONIS_CONTAINER_METHODS.has(method);
};

/** Is this one field of the parsed body, exactly as the caller sent it? */
const isRawBodyField = (node: AstNode | null | undefined, scope: ScopeResolver, depth = 0): boolean => {
  if (!node || depth > 3) return false;
  if (node.type === "MemberExpression") return isBodyContainer(node.object as AstNode, scope);
  if (node.type === "CallExpression") return requestMethod(node) === "input";
  if (node.type !== "Identifier") return false;
  const binding = scope.getBinding(String(node.name), node);
  if (!binding?.initNode || !holdsOneValue(binding)) return false;
  const init = constInitializer(binding);
  if (init) return isRawBodyField(init, scope, depth + 1);
  // `const { id } = req.body`: taken out by name, not `...rest`.
  const declarator = findDeclarator(binding.declNode);
  return declarator?.id?.type === "ObjectPattern" && isBodyContainer(binding.initNode, scope);
};

const findDeclarator = (node: AstNode | null | undefined): AstNode | null => {
  let current = node;
  while (current && current.type !== "VariableDeclarator") current = current.parent as AstNode | undefined;
  return current ?? null;
};

const CHECKING_NAME_RE = /valid|sanit|schema|parse|assert|check|cast|^is[A-Z]|^(String|Number|BigInt|ObjectId)$/i;
/** `validateUser(request)` identifies the caller; it says nothing about the body. */
const AUTH_CHECK_RE = /user|auth|token|session|login|admin|permission|role/i;

/**
 * Does the handler look at the field's type anywhere? Any of these counts:
 * `typeof x`, a cast or check that takes it, a method called on it (an object has
 * no `.trim()`), or a validator given the body or the request as a whole.
 */
const isTypeChecked = (value: AstNode, scope: ScopeResolver): boolean => {
  const fn = findEnclosingFunction(value);
  if (!fn) return false;
  const bindingOf = (n: AstNode): unknown =>
    n.type === "Identifier" ? scope.getBinding(String(n.name), n) : staticMemberPath(n);
  const target = bindingOf(value);
  const isTarget = (n: AstNode | null | undefined): boolean => !!n && target !== null && bindingOf(n) === target;
  return (
    findDescendant(fn, (n) => {
      if (n.type === "UnaryExpression" && n.operator === "typeof") return isTarget(n.argument as AstNode);
      if (n.type === "BinaryExpression" && n.operator === "instanceof") return isTarget(n.left as AstNode);
      if (n.type !== "CallExpression" && n.type !== "NewExpression") return false;
      if (n.callee?.type === "MemberExpression" && isTarget(n.callee.object as AstNode)) return true;
      const args = (n.arguments as AstNode[]) ?? [];
      const callee = n.callee as AstNode | undefined;
      const name = staticMemberPath(callee) ?? getMethodName(n) ?? "";
      const last = name.split(".").pop() ?? "";
      if (!CHECKING_NAME_RE.test(name) && !CHECKING_NAME_RE.test(last)) return false;
      if (args.some((a) => isTarget(a) || findDescendant(a, (d) => isTarget(d)) !== null)) return true;
      if (AUTH_CHECK_RE.test(last)) return false;
      const receiver = callee?.type === "MemberExpression" ? staticMemberPath(callee.object as AstNode) : null;
      if (receiver !== null && REQUEST_NAMES.has(receiver)) return true;
      return args.some((a) => {
        const path = staticMemberPath(a);
        return (path !== null && REQUEST_NAMES.has(path)) || isBodyContainer(a, scope);
      });
    }) !== null
  );
};

/** Operators that pick listed or equal values. `$ne`, `$nin` and `$lt` leave the rest in. */
const PICKING_OPERATORS = ["$in", "$eq", "$all", "$elemMatch"];

/**
 * Does another field of the filter keep a bulk write small whatever the caller
 * sends? `{ projectId, userId }` with `userId` from the session stays inside one
 * account. A constant (`status: "open"`) or another raw body field does not.
 */
const isNarrowedElsewhere = (filter: AstNode, field: AstNode, scope: ScopeResolver): boolean =>
  ((filter.properties as AstNode[]) ?? []).some((other) => {
    if (other === field) return false;
    if (other.type !== "Property") return true;
    const value = other.value as AstNode;
    if (value.type === "Literal" || value.type === "UnaryExpression") return false;
    if (value.type === "ObjectExpression") {
      return PICKING_OPERATORS.some((operator) => getObjectProperty(value, operator) !== null);
    }
    return !isRawBodyField(value, scope);
  });

/** The app or this file strips operators before any filter is built. */
const SANITIZED_FILE_RE = /mongo-?sanitize|sanitizeFilter/i;

export const noNosqlObjectInjection = defineDiagnostic({
  id: "no-nosql-object-injection",
  title: "NoSQL operator/object injection",
  severity: "error",
  category: "Security",
  tags: ["injection", "db"],
  recommendation:
    "Never pass a raw request object as a filter. Whitelist expected fields and cast each to a scalar (e.g. `String(req.body.email)`), and never build a `$where` clause from input.",
  create: (ctx) => ({
    CallExpression: (node) => {
      const method = getMethodName(node);
      if (!method || !FILTER_METHODS.has(method)) return;
      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0) return;

      // (a) The whole request container passed straight through as the filter.
      if (isRequestContainer(arg0, ctx.scope)) {
        ctx.report(
          arg0,
          "A raw request object is used directly as a NoSQL filter — an attacker can inject query operators like `$ne`/`$gt` (authentication bypass).",
        );
        return;
      }

      if (arg0.type !== "ObjectExpression") return;
      const ormOptions = ORM_OPTION_KEYS.some((key) => getObjectProperty(arg0, key) !== null);
      const bulk = BULK_WRITES.has(method);
      for (const prop of (arg0.properties as AstNode[]) ?? []) {
        // (b) Top-level spread of caller-controlled data into the filter.
        if (prop.type === "SpreadElement" && isRequestDerivedKeySet(prop.argument as AstNode, ctx.scope)) {
          ctx.report(
            prop,
            "Caller-controlled data is spread into a NoSQL filter — injected query operators pass straight through.",
          );
          return;
        }
        // (c) A `$where` clause built from input.
        if (prop.type === "Property") {
          const key = prop.key;
          const keyName =
            key?.type === "Identifier" ? key.name : key?.type === "Literal" ? key.value : null;
          if (keyName === "$where") {
            const value = prop.value as AstNode;
            const dynamic = hasInterpolation(value) || isStringConcatWithVariable(value);
            if (dynamic && looksCallerControlled(value, ctx.taintedBindings)) {
              ctx.report(
                value,
                "A `$where` clause is built from caller-controlled input — this is server-side JavaScript injection.",
              );
              return;
            }
          }
          // (d) One raw body field that decides a bulk write or a secret check.
          if (ormOptions || typeof keyName !== "string" || prop.computed) continue;
          if (!bulk && !isCheckedSecret(keyName)) continue;
          const field = prop.value as AstNode;
          if (bulk && isNarrowedElsewhere(arg0, prop, ctx.scope)) continue;
          if (!isRawBodyField(field, ctx.scope) || isTypeChecked(field, ctx.scope)) continue;
          if (SANITIZED_FILE_RE.test(ctx.sourceText)) return;
          ctx.report(
            field,
            bulk
              ? `\`${keyName}\` reaches \`${method}\` exactly as the caller sent it. A JSON body of \`{"${keyName}": {"$ne": null}}\` matches every ${keyName}, not one. Cast it first: \`String(${keyName})\`.`
              : `The secret \`${keyName}\` is looked up exactly as the caller sent it. A JSON body of \`{"$ne": null}\` matches any stored value, so the check passes without knowing it. Cast it first with \`String(…)\`.`,
          );
          return;
        }
      }
    },
  }),
});
