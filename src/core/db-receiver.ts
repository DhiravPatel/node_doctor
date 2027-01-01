/** Is a call's receiver database-shaped? Shared by every rule that asks. */

import type { ScopeResolver } from "./scope.ts";
import type { AstNode } from "./types.ts";
import { getCalleeName, getMethodName, getReceiverName, isFunctionLike, unwrapChain } from "./ast.ts";
import { DB_RECEIVER_HINTS } from "./signals.ts";

/** Segment-aware: a short hint (`db`, `em`) must be a whole segment, a longer one may be part of it. */
export const isDbReceiver = (receiver: string): boolean =>
  receiver
    .toLowerCase()
    .split(".")
    .some((segment) =>
      [...DB_RECEIVER_HINTS].some((hint) => (hint.length < 4 ? segment === hint : segment.includes(hint))),
    );

/** Methods that open a transaction and hand its connection to a callback. Firestore's `runTransaction` buffers writes instead. */
const OPENS_TRANSACTION = /^(?:\$?transaction|withTransaction|runInTransaction|begin)$/;

/** Types that say the parameter is a transaction, or the connection it runs on. */
const TRANSACTION_TYPE = /^(?:Prisma\.TransactionClient|Prisma(?:Transaction|Tx)(?:Client)?|Knex\.Transaction|TransactionClientContract|EntityManager|QueryRunner|(?:Pg|MySql|SQLite)Transaction)$/;

const typeName = (type: AstNode | null | undefined): string => {
  if (type?.type === "Identifier") return String(type.name);
  if (type?.type === "TSQualifiedName") return `${typeName(type.left)}.${typeName(type.right)}`;
  return type?.type === "TSTypeReference" ? typeName(type.typeName) : "";
};

/** The name of what a call is made on. `this.getManager().transaction(…)` is called on what `getManager` gives: a `manager`. */
const receiverOrGetter = (call: AstNode): string | null => {
  const on = unwrapChain((unwrapChain(call.callee as AstNode)?.object as AstNode | undefined) ?? null);
  if (on?.type !== "CallExpression") return getReceiverName(call);
  return /^get([A-Z]\w*)$/.exec(getMethodName(on) ?? getCalleeName(on) ?? "")?.[1] ?? null;
};

/**
 * `db.$transaction(async (tx) => …)`, `sql.begin(async (tx) => …)`, `(tx: Prisma.TransactionClient) => …`:
 * is this name the connection of a transaction? It may be called anything.
 */
export const isTransactionHandle = (id: AstNode | null | undefined, scope: ScopeResolver): boolean => {
  const binding = id?.type === "Identifier" ? scope.resolveIdentifier(id) : null;
  if (binding?.kind !== "param") return false;
  const param = binding.declNode;
  if (TRANSACTION_TYPE.test(typeName(param.typeAnnotation?.typeAnnotation))) return true;
  const fn = param.parent as AstNode | null | undefined;
  const opener = fn?.parent as AstNode | null | undefined;
  if (!isFunctionLike(fn) || fn!.params[0] !== param || opener?.type !== "CallExpression" || !(opener.arguments as AstNode[]).includes(fn!)) return false;
  const method = getMethodName(opener) ?? "";
  const receiver = receiverOrGetter(opener);
  if (method === "$transaction") return true;
  return OPENS_TRANSACTION.test(method) && receiver !== null && (isDbReceiver(receiver) || /(?:^|\.)(?:\w*sql|\w*manager)$/i.test(receiver));
};
