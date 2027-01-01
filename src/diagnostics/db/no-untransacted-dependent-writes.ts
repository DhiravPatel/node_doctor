import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findAncestor, findEnclosingFunction, getCalleeName, getMethodName, getObjectProperty, isFunctionLike, staticMemberPath, unwrapChain } from "../../core/ast.ts";
import { isTransactionHandle } from "../../core/db-receiver.ts";
import { isModelClass, mayBeWrapper, queryProofOf, receiverOf, rootOf } from "../../core/query-calls.ts";
import { constInitializer, type Binding } from "../../core/scope.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";
import { isTestFile } from "../../core/test-file.ts";

/**
 * A second write that depends on the first, with no transaction around either.
 *
 *   ❌ const workflow = await prisma.workflow.create({ data });
 *      await prisma.workflowStep.create({ data: { workflowId: workflow.id } });
 *   ✅ await prisma.$transaction(async (tx) => {
 *        const workflow = await tx.workflow.create({ data });
 *        await tx.workflowStep.create({ data: { workflowId: workflow.id } });
 *      });
 *
 * Outside a transaction every statement is its own committed transaction. So if
 * the second write fails, the first is already durable and nothing rolls it
 * back. Demonstrated at the driver level rather than asserted — the same two
 * writes, run with and without `BEGIN`:
 *
 *   write2 threw: CHECK constraint failed
 *   orders rows after failure (NO tx):   1     ← the first write is COMMITTED
 *   orders rows after failure (WITH tx): 0
 *
 * What survives is a row that the rest of the system believes cannot exist: a
 * workflow with no steps, an organization whose owner has no membership, a
 * booking with no meeting token, a credit expense logged against a balance that
 * was never debited. None of it raises an error at the time, and the request that
 * created it has already returned. It surfaces later as a NOT NULL violation, an
 * empty list, or a number that does not add up — arbitrarily far from the cause.
 *
 * PRECISION MODEL. This rule was refuted once before it shipped, and the
 * refutation is what the model is built from. Two earlier framings were rejected
 * outright, both for being defended by naming accident rather than by proof:
 *
 *   - **Receiver name hints do not prove a database.** The repo's own
 *     `DB_RECEIVER_HINTS` matches `client`, `conn`, `repo`, `repository` and so
 *     returns true for all 20 SDK clients tested — Stripe, Twilio, S3,
 *     Elasticsearch — plus a real `retellRepository.createLLM(…)` →
 *     `createAgent(…)` pair and jsforce's `conn.sobject(Lead).create(…)` →
 *     `.update(…)`, both of which are correct code one rename away from firing.
 *     So this rule requires POSITIVE proof of Prisma instead: a `prisma`-prefixed
 *     segment in the receiver path, or a root that resolves to a `PrismaClient`
 *     construction or a Prisma import. No SDK is named `prisma`.
 *   - **`await` does not prove a write happened.** TypeORM's
 *     `repository.create()` builds an entity in memory and writes nothing —
 *     verified, 0 rows — and `await` on a non-promise is legal and simply yields
 *     the value. The write set here is Prisma's, named explicitly, and is not
 *     `QUERY_METHODS`, which contains `findMany`, `count` and `aggregate`.
 *
 * The dependence test is the other half, and it is what makes the pair provably
 * one unit of work rather than two unrelated writes: **W2 must reference the
 * value W1 returned.** Every true positive found in the corpus has this shape —
 * `workflowStep.create({ workflowId: workflow.id })`,
 * `membership.create({ userId: ownerInDb.id })`,
 * `instantMeetingToken.create({ booking: { connect: { id: newBooking.id } } })`.
 * Two writes that share no value are not shown to be one unit of work, and are
 * silent.
 *
 * Then, each from a case the refutation surfaced:
 *
 *   - **Same statement list.** W2 must sit directly alongside W1, not inside an
 *     `if`, `try` or loop that W1 is outside of. A guarded W2 —
 *     `if (!user.defaultScheduleId) await prisma.user.update(…)` — is a
 *     conditional refinement whose failure leaves a usable record, and the
 *     author writing the guard is evidence they considered the branch.
 *   - **A destructive W2 is a compensating rollback**, not a dependent write:
 *     `const team = await …create(…)` then `await …delete(team.id)` in a
 *     failure branch is the correct manual undo.
 *   - **Same model twice is a status transition**, not a multi-entity write.
 *   - **Transaction handles and explicit options.** A `tx`/`trx`/`queryRunner`
 *     segment, or any argument carrying `transaction`/`session`/`trx`, means a
 *     transaction is already in play.
 *   - **Test, seed and fixture files** are the single largest noise class —
 *     half-applied state is irrelevant where the database is thrown away.
 *   - **Ambient transactions.** `cls-hooked`, `typeorm-transactional` and
 *     `nestjs-cls` open a transaction in AsyncLocalStorage, so a write can be
 *     inside one with NO evidence at the call site. Lexical analysis is unsound
 *     on such a project, so the whole rule disables itself via
 *     `disabledWhen: ["ambient-transaction"]`. None appeared in the corpus, but
 *     the unsoundness is real and silence is the only correct response to it.
 *
 * THE SECOND SHAPE: rows deleted and then written again.
 *
 *   ❌ await db.delete(roleRights).where(eq(roleRights.roleId, roleId));
 *      await db.insert(roleRights).values(ids.map((rightId) => ({ roleId, rightId })));
 *
 * When the insert fails the old rows are gone for good: a role without rights, a pipeline
 * without rules. The two are one step when they name the same table and every condition of the
 * delete comes back, key and value, in the new rows: what is removed is what is being written.
 * A delete by anything else (`expiresAt: { lt: now }`, `id: { $in: gone }`) is a clean-up.
 * It reads Prisma, Drizzle, Mongoose models and, once `refute` has seen that the class
 * queries a database, the project's own `helper.deleteMany(filter)`. Silent when the rows go
 * through a connection the function was handed, when a transaction was begun before, and
 * when a `catch` around the two writes to that table, which is how a manual undo looks.
 */

/**
 * Prisma writes that RETURN the created or updated record — the only ones whose
 * result a later write can depend on. Explicitly enumerated; `QUERY_METHODS` is
 * not usable here because it contains reads.
 */
const PRODUCING_WRITES = new Set(["create", "update", "upsert", "createManyAndReturn"]);

/**
 * Writes that may DEPEND on an earlier one. `delete`/`deleteMany` are absent on
 * purpose: a destructive second write is a compensating rollback.
 */
const DEPENDENT_WRITES = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "upsert"]);

/** A receiver segment proving a transaction is already open. */
const TRANSACTION_HANDLES = new Set(["tx", "trx", "transaction", "queryRunner", "session"]);

/** Option keys that pass an explicit transaction to the driver. */
const TRANSACTION_OPTION_KEYS = new Set(["transaction", "session", "trx", "tx", "queryRunner"]);

/**
 * Files where half-applied state does not matter, by path convention.
 *
 * This runs ALONGSIDE the repo's `isTestFile`, not instead of it. That helper
 * demands proof — a runner import, or a test path AND real test declarations —
 * so a `.test.ts` holding only helper code is correctly not "provably a test".
 * For this rule the path alone is enough: nothing in a test, seed or fixture
 * tree has production data to leave half-applied. The refutation measured this
 * as the single largest noise class, at ~246 hits.
 */
const SEED_OR_FIXTURE =
  /(^|[/\\])(seed|seeds|fixtures?|factories|playwright|e2e|examples?|scripts|__tests__|tests?|spec)[/\\]|[.-](seed|fixture|factory|test|spec|e2e)\.[cm]?[jt]sx?$/i;

/** Path segments naming a Prisma client, e.g. `prisma`, `prismaClient`, `prismaWrite`. */
const isPrismaSegment = (segment: string): boolean => /^prisma/i.test(segment);

/** `expression`, `expression.exec()`, `.returning()`, `.where()`: every call of a chain, the last one first. */
const chainOf = (raw: AstNode | null | undefined): AstNode[] => {
  const calls: AstNode[] = [];
  for (let n = unwrapChain(raw); n?.type === "CallExpression"; n = receiverOf(n)) calls.push(n);
  return calls;
};

/** A condition of a delete: this column has this value. */
type Equals = [key: string, value: AstNode];

/** `{ roleId, kind: "x" }` as conditions. Null when one of them is more than an equality. */
const equalitiesIn = (filter: AstNode | null | undefined): Equals[] | null => {
  if (filter?.type !== "ObjectExpression") return null;
  const found: Equals[] = [];
  for (const p of filter.properties as AstNode[]) {
    const value = unwrapChain(p.value as AstNode | undefined);
    if (p.type !== "Property" || p.computed || !value || value.type === "ObjectExpression") return null;
    found.push([String(p.key.name ?? p.key.value), value]);
  }
  return found;
};

/** Drizzle's `eq(t.roleId, roleId)`, and several of them in `and(…)`. */
const drizzleEqualities = (condition: AstNode | null | undefined): Equals[] | null => {
  if (condition?.type !== "CallExpression") return null;
  const args = condition.arguments as AstNode[];
  const name = getCalleeName(condition);
  if (name === "eq" && args.length === 2 && args[0]!.type === "MemberExpression") return [[getMethodName(args[0]!) ?? "", args[1]!]];
  if (name !== "and") return null;
  const parts = args.map(drizzleEqualities);
  return parts.every((part) => part !== null) ? parts.flat() : null;
};

type Store = "prisma" | "drizzle" | "mongo";

/** One step of a replacement: what it writes to, and the filter or the rows. */
interface Step {
  call: AstNode;
  store: Store;
  /** The same text for the same table in one file. */
  table: string;
  filter?: Equals[];
  rows?: AstNode;
}

const PRISMA_INSERTS = new Set(["create", "createMany", "createManyAndReturn"]);
const MONGO_INSERTS = new Set(["create", "insertMany", "insertOne"]);
const MONGO_DELETES = new Set(["deleteMany", "deleteOne"]);
const DELETES = new Set(["delete", ...MONGO_DELETES]);

const HOW_TO_JOIN: Record<Store, string> = {
  prisma: "Run both in `prisma.$transaction(async (tx) => { … })`, on `tx`.",
  drizzle: "Run both in `db.transaction(async (tx) => { … })`, on `tx`.",
  mongo: "Run both in `session.withTransaction(…)` and give each `{ session }`, or, where no unique index forbids it, insert the new rows first and delete the old ones by their ids afterwards.",
};

/** `withTransaction(…)`, `runInTransaction(…)`, `sql.begin(…)`, `withTx(…)`. */
const RUNS_IN_TRANSACTION = /transaction|^begin$|tx$/i;
/** `connection.beginTransaction()`, `const trx = await knex.transaction()`, `client.query("BEGIN")`. */
const BEGINS_TRANSACTION = /^(?:start|begin)(?:Transaction|Session)$|^transaction$|^begin$/;
const BEGIN_STATEMENT = /^\s*(?:BEGIN|START TRANSACTION)\b/i;

export const noUntransactedDependentWrites = defineDiagnostic({
  id: "no-untransacted-dependent-writes",
  title: "Dependent writes with no transaction, so a failure leaves half of it committed",
  severity: "warn",
  category: "Reliability",
  confidence: "high",
  tags: ["database", "transaction", "data-integrity", "prisma"],
  requiresAny: ["prisma", "drizzle", "mongoose"],
  disabledWhen: ["ambient-transaction"],
  recommendation:
    "Wrap both writes in `prisma.$transaction(async (tx) => { … })` and issue them on `tx`. Outside a transaction each statement commits on its own, so if the second write fails the first is already durable and nothing undoes it — leaving a record the rest of the system believes cannot exist (a parent with no child, a balance moved with no ledger row). Nothing errors at the time; it surfaces later, far from the cause. The same goes for rows that are deleted and then inserted again: if the insert fails, the old rows are gone.",
  // A helper's `deleteMany` counts only when its class writes to a database.
  refute: (node, { module, graph, settles }) => {
    const on = receiverOf(node);
    if (!DELETES.has(getMethodName(node) ?? "") || on?.type !== "Identifier" || isModelClass(on, module) || drizzleImport(module.program)) return false;
    return queryProofOf(graph, settles).wrapperOf(node, module)?.writes !== true;
  },
  create: (ctx) => {
    let inert: boolean | null = null;

    /**
     * The receiver path of a call, as segments, or `null` if it is not a static
     * member path. `prisma.workflow.create(…)` → `["prisma", "workflow"]`.
     */
    const receiverSegments = (call: AstNode): string[] | null => {
      const callee = call.callee as AstNode | undefined;
      if (callee?.type !== "MemberExpression") return null;
      const path = staticMemberPath(callee.object as AstNode);
      if (path === null) return null;
      return path.split(".");
    };

    /**
     * Does this receiver PROVE a Prisma client? Either a `prisma`-prefixed
     * segment, or a root identifier that resolves to `new PrismaClient()` or to
     * an import from a Prisma module. Name hints alone are never enough.
     */
    const provesPrisma = (segments: string[], atNode: AstNode): boolean => {
      if (segments.some(isPrismaSegment)) return true;
      const root = segments[0];
      if (root === undefined || root === "this") return false;
      const binding = ctx.scope.getBinding(root, atNode);
      if (!binding) return false;

      const init = binding.initNode as AstNode | undefined;
      // `const db = new PrismaClient()`
      if (
        init?.type === "NewExpression" &&
        (init.callee as AstNode | undefined)?.type === "Identifier" &&
        /^PrismaClient$/.test(String((init.callee as AstNode).name))
      ) {
        return true;
      }
      // `import { db } from "~/server/prisma"` — the specifier's source.
      const declaration = (binding.declNode as AstNode | undefined)?.parent as AstNode | undefined;
      if (declaration?.type === "ImportDeclaration") {
        const source = (declaration.source as AstNode | undefined)?.value;
        if (typeof source === "string" && /(^|[/@])prisma($|[/.-])/i.test(source)) return true;
      }
      return false;
    };

    /** The statement directly inside a block, plus that block — for adjacency. */
    const statementInBlock = (node: AstNode): { statement: AstNode; block: AstNode } | null => {
      let current: AstNode | null | undefined = node;
      for (let depth = 0; current && depth < 256; depth++) {
        const parent = current.parent as AstNode | null | undefined;
        if (!parent) return null;
        if (parent.type === "BlockStatement" || parent.type === "Program") {
          return { statement: current, block: parent };
        }
        current = parent;
      }
      return null;
    };

    /** Is this call inside a `$transaction` / `transaction` callback? */
    const insideTransactionCallback = (node: AstNode): boolean =>
      findAncestor(node, (n) => {
        if (n.type !== "CallExpression") return false;
        const method = getMethodName(n);
        return method === "$transaction" || method === "transaction";
      }) !== null;

    /** Does any argument carry an explicit transaction/session option? */
    const passesTransactionOption = (call: AstNode): boolean => {
      for (const arg of (call.arguments as AstNode[] | undefined) ?? []) {
        const found = findDescendant(
          arg,
          (n) => {
            if (n.type !== "Property") return false;
            const key = n.key as AstNode | undefined;
            const name = key?.type === "Identifier" ? String(key.name) : null;
            return name !== null && TRANSACTION_OPTION_KEYS.has(name);
          },
          () => false,
        );
        if (found) return true;
      }
      return false;
    };

    /** Names bound by `const x = …` or `const { a, b } = …`. */
    const boundNames = (id: AstNode): string[] => {
      if (id.type === "Identifier") return [String(id.name)];
      if (id.type === "ObjectPattern") {
        const names: string[] = [];
        for (const property of (id.properties as AstNode[] | undefined) ?? []) {
          const value = (property.value ?? property.argument) as AstNode | undefined;
          if (value?.type === "Identifier") names.push(String(value.name));
        }
        return names;
      }
      return [];
    };

    return {
      Program: (root) => {
        inert = isTestFile(ctx.program, ctx.normalizedFilePath) || SEED_OR_FIXTURE.test(ctx.normalizedFilePath);
        if (inert) return;

        reportReplacements(ctx, provesPrisma, (call) => insideTransactionCallback(call) || passesTransactionOption(call));
        if (!ctx.hasCapability("prisma")) return;

        for (const fn of [root, ...collectDescendants(root, isFunctionLike)]) {
          const body = (fn.type === "Program" ? fn : (fn.body as AstNode | undefined)) as AstNode | undefined;
          if (!body) continue;

          // Every producing write in THIS function (not nested ones).
          const producers: Array<{ call: AstNode; names: string[]; model: string; block: AstNode; statement: AstNode }> = [];

          for (const call of collectDescendants(body, (n) => n.type === "CallExpression")) {
            // Only writes belonging to THIS function body. At Program level that
            // means top-level code only — without this, every call inside a
            // function is judged twice, once here and once by its own function.
            const owner = findAncestor(call, isFunctionLike);
            if (fn.type === "Program" ? owner !== null : owner !== fn) continue;

            const method = getMethodName(call);
            if (method === null || !PRODUCING_WRITES.has(method)) continue;
            if (insideTransactionCallback(call)) continue;
            if (passesTransactionOption(call)) continue;

            const segments = receiverSegments(call);
            if (!segments || segments.some((s) => TRANSACTION_HANDLES.has(s))) continue;
            if (!provesPrisma(segments, call)) continue;

            // `const x = await prisma.model.create(…)` — the binding is required:
            // without it nothing downstream can depend on the result.
            const awaited = call.parent as AstNode | undefined;
            if (awaited?.type !== "AwaitExpression") continue;
            const declarator = awaited.parent as AstNode | undefined;
            if (declarator?.type !== "VariableDeclarator") continue;
            const names = boundNames(declarator.id as AstNode);
            if (names.length === 0) continue;

            const placed = statementInBlock(call);
            if (!placed) continue;
            producers.push({
              call,
              names,
              model: segments[segments.length - 1] ?? "",
              block: placed.block,
              statement: placed.statement,
            });
          }

          if (producers.length === 0) continue;

          for (const call of collectDescendants(body, (n) => n.type === "CallExpression")) {
            const owner = findAncestor(call, isFunctionLike);
            if (fn.type === "Program" ? owner !== null : owner !== fn) continue;

            const method = getMethodName(call);
            if (method === null || !DEPENDENT_WRITES.has(method)) continue;
            if (insideTransactionCallback(call)) continue;
            if (passesTransactionOption(call)) continue;

            const segments = receiverSegments(call);
            if (!segments || segments.some((s) => TRANSACTION_HANDLES.has(s))) continue;
            if (!provesPrisma(segments, call)) continue;

            const model = segments[segments.length - 1] ?? "";
            const placed = statementInBlock(call);
            if (!placed) continue;

            for (const producer of producers) {
              if (producer.call === call) continue;
              // A status transition on the same model is not a multi-entity write.
              if (producer.model === model) continue;
              // W2 must sit directly alongside W1 — not inside a guard, try or loop.
              if (producer.block !== placed.block) continue;
              if ((producer.call.start as number) >= (call.start as number)) continue;

              // The dependence proof: W2 must use what W1 returned.
              const uses = ((call.arguments as AstNode[] | undefined) ?? []).some((arg) =>
                findDescendant(
                  arg,
                  (n) => n.type === "Identifier" && producer.names.includes(String(n.name)),
                  () => false,
                ) !== null,
              );
              if (!uses) continue;

              ctx.report(
                call,
                `This write depends on the \`${producer.model}\` written just above — it uses the record that write returned — but neither is in a transaction, so each commits on its own. If this one fails, the \`${producer.model}\` is already durable and nothing rolls it back, leaving a row the rest of the system believes cannot exist: a parent with no child, a balance moved with no ledger entry. Nothing errors at the time and the request has already returned, so it surfaces later as a NOT NULL violation or a number that does not add up, far from the cause. Wrap both in \`prisma.$transaction(async (tx) => { … })\` and issue them on \`tx\`.`,
              );
              break;
            }
          }
        }
      },
    };
  },
});

const drizzleImport = (program: AstNode): boolean =>
  (program.body as AstNode[]).some((n) => n.type === "ImportDeclaration" && /^drizzle-orm(?:\/|$)/.test(String(n.source?.value)));

/** Reports each delete whose rows the same function then writes again. */
function reportReplacements(ctx: DiagnosticContext, provesPrisma: (segments: string[], at: AstNode) => boolean, inTransaction: (call: AstNode) => boolean): void {
  if (!/\.delete(?:Many|One)?\b/.test(ctx.sourceText)) return;
  const usesDrizzle = drizzleImport(ctx.program);
  const textOf = (n: AstNode): string => ctx.sourceText.slice(n.start, n.end).replace(/\s+/g, "");

  const bindingOf = (n: AstNode | null): Binding | null => (n?.type === "Identifier" ? ctx.scope.resolveIdentifier(n) : null);

  /** The name alone would mix up two `helper`s in two functions. */
  const nameOf = (object: AstNode): string => `${bindingOf(rootOf(object))?.declNode.start ?? ""}:${textOf(object)}`;

  /** A connection that was passed in may belong to a transaction of the caller. */
  const isHandedIn = (object: AstNode | null): boolean => {
    const root = rootOf(object);
    if (root?.type !== "Identifier") return false;
    const path = staticMemberPath(object)?.split(".") ?? [];
    if (path.some((s) => TRANSACTION_HANDLES.has(s)) || isTransactionHandle(root, ctx.scope)) return true;
    return ctx.scope.resolveIdentifier(root)?.kind === "param" && !/^(?:ctx|context|app|c|req|request|fastify|server|deps|options|opts)$/.test(root.name);
  };

  /** Reads `await prisma.role.deleteMany(…)`, `await db.insert(t).values(…)`, `await new Rule({ … }).save()`. */
  const stepOf = (awaited: AstNode, removes: boolean): Step | null => {
    const chain = chainOf(awaited);
    const first = chain[chain.length - 1];
    const method = first && getMethodName(first);
    if (!first || !method || chain.some((c) => getMethodName(c) === "session" || getMethodName(c) === "onConflictDoUpdate" || getMethodName(c) === "onConflictDoNothing")) return null;
    const on = receiverOf(first);
    const args = first.arguments as AstNode[];
    if (!on || inTransaction(first)) return null;
    if (on.type === "NewExpression") {
      // `new Rule({ … }).save()`
      return !removes && method === "save" && isModelClass(on.callee as AstNode, ctx) ? { call: first, store: "mongo", table: nameOf(on.callee as AstNode), rows: (on.arguments as AstNode[])[0] } : null;
    }
    if (isHandedIn(on)) return null;
    if (usesDrizzle && method === (removes ? "delete" : "insert") && args.length === 1 && chain.length > 1) {
      const next = (name: string): AstNode | undefined => (chain.find((c) => getMethodName(c) === name)?.arguments as AstNode[] | undefined)?.[0];
      const step = { call: first, store: "drizzle" as const, table: nameOf(args[0]!) };
      return removes ? { ...step, filter: drizzleEqualities(next("where")) ?? [] } : { ...step, rows: next("values") };
    }
    const segments = staticMemberPath(on)?.split(".") ?? [];
    if (segments.length > 1 && provesPrisma(segments, first)) {
      if (!(removes ? DELETES : PRISMA_INSERTS).has(method)) return null;
      const given = (key: string): AstNode | undefined => (args[0]?.type === "ObjectExpression" ? (getObjectProperty(args[0], key)?.value as AstNode | undefined) : undefined);
      const step = { call: first, store: "prisma" as const, table: nameOf(on) };
      return removes ? { ...step, filter: equalitiesIn(given("where")) ?? [] } : { ...step, rows: given("data") };
    }
    if (on.type !== "Identifier" || !(isModelClass(on, ctx) || mayBeWrapper(first, ctx))) return null;
    if (!(removes ? MONGO_DELETES : MONGO_INSERTS).has(method)) return null;
    const step = { call: first, store: "mongo" as const, table: nameOf(on) };
    return removes ? { ...step, filter: equalitiesIn(args[0]) ?? [] } : { ...step, rows: args[0] };
  };

  const isSameValue = (a: AstNode, b: AstNode | null | undefined): boolean => {
    if (!b || textOf(a) !== textOf(b)) return false;
    const [x, y] = [rootOf(a), rootOf(b)];
    return x?.type !== "Identifier" || bindingOf(x) === bindingOf(y);
  };

  /** The object literals these rows are made of, through `const rows = …` and `rows.push({ … })`. */
  const literalsOf = (rows: AstNode, fn: AstNode, hops: number): AstNode[] => {
    const own = collectDescendants(rows, (n) => n.type === "ObjectExpression", () => false, true);
    if (rows.type !== "Identifier" || hops === 0) return own;
    const binding = ctx.scope.resolveIdentifier(rows);
    const pushed = collectDescendants(fn.body as AstNode, (n) => n.type === "CallExpression" && getMethodName(n) === "push" && receiverOf(n)?.type === "Identifier" && ctx.scope.resolveIdentifier(receiverOf(n)!) === binding);
    return [constInitializer(binding), ...pushed.flatMap((p) => p.arguments as AstNode[])].flatMap((value) => (value ? literalsOf(value, fn, hops - 1) : []));
  };

  const bringsBack = (filter: Equals[], rows: AstNode, fn: AstNode): boolean =>
    literalsOf(rows, fn, 2).some((row) => filter.every(([key, value]) => isSameValue(value, unwrapChain(getObjectProperty(row, key)?.value as AstNode | undefined))));

  /** What runs after this statement, in its block and in the blocks of the `if`s around it. */
  const after = (statement: AstNode): AstNode[] => {
    const later: AstNode[] = [];
    for (let at = statement; at.parent; at = at.parent as AstNode) {
      const around = at.parent as AstNode;
      if (around.type === "IfStatement") continue;
      if (around.type !== "BlockStatement") break;
      for (const next of (around.body as AstNode[]).slice((around.body as AstNode[]).indexOf(at) + 1)) {
        later.push(next);
        if (/^(?:Return|Throw|Break|Continue)Statement$/.test(next.type)) return later;
      }
    }
    return later;
  };

  const hasBegun = (fn: AstNode, before: AstNode): boolean =>
    findDescendant(fn.body as AstNode, (n) => {
      if (n.type !== "CallExpression" || n.start >= before.start) return false;
      const text = (n.arguments as AstNode[])[0];
      return BEGINS_TRANSACTION.test(getMethodName(n) ?? "") || BEGIN_STATEMENT.test(String(text?.type === "Literal" ? text.value : ""));
    }) !== null;

  const runsInTransaction = (n: AstNode): boolean =>
    findAncestor(n, (a) => a.type === "CallExpression" && !DELETES.has(getMethodName(a) ?? "") && RUNS_IN_TRANSACTION.test(getMethodName(a) ?? getCalleeName(a) ?? "")) !== null;

  /** `catch { await rules.insertMany(old) }`: put back by hand. */
  const isUndone = (n: AstNode, table: AstNode): boolean => {
    const attempt = findAncestor(n, (a) => a.type === "TryStatement" && a.handler && n.start < a.block.end);
    const name = textOf(table);
    return !!attempt && findDescendant(attempt.handler as AstNode, (x) => x.type === "CallExpression" && textOf(x).includes(name)) !== null;
  };

  const awaits = collectDescendants(ctx.program, (n) => n.type === "AwaitExpression");
  for (const awaited of awaits) {
    const fn = findEnclosingFunction(awaited);
    const removal = fn && stepOf(awaited.argument as AstNode, true);
    // At least one condition has to come from this call: `{ kind: "default" }` alone is a fixed list.
    if (!fn || !removal?.filter?.some(([, value]) => value.type !== "Literal")) continue;
    const statement = findAncestor(awaited, (n) => /Statement$|^VariableDeclaration$/.test(n.type));
    const written = statement && after(statement).flatMap((next) => collectDescendants(next, (n) => n.type === "CallExpression", () => false));
    const insert = written
      ?.map((call) => (findAncestor(call, (n) => n.type === "AwaitExpression" && n.start > awaited.end) ? stepOf(call, false) : null))
      .find((step) => step?.rows && step.store === removal.store && step.table === removal.table && bringsBack(removal.filter!, step.rows, fn));
    if (!insert || runsInTransaction(awaited) || hasBegun(fn, awaited)) continue;
    const table = removal.store === "drizzle" ? (removal.call.arguments as AstNode[])[0]! : receiverOf(removal.call)!;
    if (isUndone(awaited, table)) continue;
    const line = ctx.sourceText.slice(0, insert.call.start).split("\n").length;
    const keys = removal.filter.map(([key]) => `\`${key}\``).join(" and ");
    ctx.report(
      removal.call,
      `This deletes the rows with this ${keys}, and line ${line} writes their replacements as a separate step, with no transaction around the two. If anything fails in between (a constraint, a lost connection, a restart), the old rows are gone and nothing brings them back; until then, whoever reads finds none. ${HOW_TO_JOIN[removal.store]}`,
    );
  }
}
