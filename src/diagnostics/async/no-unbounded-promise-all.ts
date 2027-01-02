import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findEnclosingFunction, getCalleeName, getMethodName, getReceiverName, isFunctionLike, looksCallerControlled, unwrapChain } from "../../core/ast.ts";
import { declarationOf, isClosedType } from "../../core/closed-type.ts";
import { isTransactionHandle } from "../../core/db-receiver.ts";
import type { ModuleFacts, ProjectGraph } from "../../core/graph.ts";
import { importedName } from "../../core/import-source.ts";
import { rootOf } from "../../core/query-calls.ts";
import { sourceOfLongList } from "../../core/list-size.ts";
import { isLocalCall, isNoteOfFailure } from "../../core/local-work.ts";
import { constInitializer, fixedNumber } from "../../core/scope.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * `Promise.all` (or allSettled/race/any) over `collection.map(asyncFn)` with no
 * concurrency limit. This opens one connection *per element* simultaneously. On
 * a caller-supplied collection it is a self-inflicted DoS — socket exhaustion,
 * pool starvation, or an upstream rate-limit ban.
 *
 * ❌ await Promise.all(restaurants.map((r) => fetch(`.../${r.id}`)));
 * ✅ const limit = pLimit(5);
 *    await Promise.all(restaurants.map((r) => limit(() => fetch(`.../${r.id}`))));
 * ✅ await Promise.all([fetchA(), fetchB()]);  // literal, known-small
 * ✅ for (const batch of chunk(ids, 50)) await Promise.all(batch.map(load));
 * ✅ const page = await db.order.findMany({ take: 50 }); await Promise.all(page.map(load));
 * ✅ await Promise.all(ids.map((id) => decryptToken(id)));  // in-process, opens nothing
 * ✅ await Promise.all(files.map(async (file) => await import(file)));  // the program's own modules
 * ✅ await Promise.all(keys.map((key) => getSignedUrl(s3, get(key))));  // signing is local too
 * ✅ await Promise.all(keys.map((k) => (k ? cdnUrl(k) : Promise.resolve(null))));
 * ✅ await Promise.all(rows.map(async (r) => { out.push(await decrypt(r)); }));  // `out` is a plain array
 *
 * ✅ await Promise.all(keys.map(async (k) => { try { return await getSignedUrl(s3, k); } catch (e) { await logError(e); } }));
 *
 * The list may be stored first, and the mapper may have a name:
 *
 * ❌ const requests = ids.map((id) => axios.post(url, { id })); await Promise.all(requests);
 * ❌ await Promise.all(rows.map(loadOne));  // `loadOne` is read if it is in this file
 * ❌ const jobs = []; for (const id of ids) jobs.push(remove(id)); await Promise.all(jobs);
 * ❌ await Promise.all(rows.flatMap((r) => [save(r), index(r)]));
 * ❌ const jobs = []; ids.forEach((id) => jobs.push(db.row.delete({ id }))); await Promise.all(jobs);
 *
 * A helper written elsewhere in the project is read before it is blamed: an `async`
 * function that only builds a string opens nothing (`refute`, `core/local-work.ts`). So
 * is a list imported from a constants file: five interval names are five, wherever they
 * are written down. A list typed `EventName[]`, a union or enum, holds each name once.
 *
 * Prisma gathers `findUnique` calls made at the same moment into one query, so a mapper
 * that does only that opens one operation. The credentials, calendars or webhooks one
 * person connected by hand are a few, unless the list came with the request or is
 * everybody's (`findAll()`).
 *
 * The order somebody gave a list by dragging its rows, saved as each row's place, is as long
 * as one screen (`savesOrder`, decided in `refute`, and only for a list the request brought):
 *
 * ✅ await Promise.all(input.ids.map((id, position) => db.plan.update({ where: { id }, data: { position } })));
 *
 * A list checked first is as long as the check allows, up to a hundred:
 *
 * ✅ if (ids.length > 50) return res.status(400).end(); await Promise.all(ids.map(remove));
 *
 * Queries on the connection of one transaction run one after another, so a stored list of
 * them opens nothing at once and is not reported. Nor do those on one connection that was
 * taken from a pool, nor the messages given to one RabbitMQ channel.
 */

/*
 * In a project scan the finding also needs a reason to think the list is long
 * (`core/list-size.ts`): it came with the request, or from a query without a limit. Of 71
 * findings checked by hand on real projects 31 were right; asking for that reason removes
 * most of the other 40, which mapped over one user's teams or the steps of one workflow.
 */

/** Run by hand, by one person: a slow fan-out there harms nobody else. */
const ONE_OFF_PATH = /(?:^|\/)(?:scripts?|commands)\//i;

/** What the checks below read from a file, in either pass. */
interface FileView extends Pick<DiagnosticContext, "program" | "scope"> {
  /** The value of a constant imported from another file, when that file can be read. */
  importedConstant?: (name: string) => AstNode | null;
}

const COMBINATORS = new Set(["Promise.all", "Promise.allSettled", "Promise.race", "Promise.any"]);
const LIMITER_RE = /(limit|semaphore|throttle|pqueue|pmap|pall|bottleneck|maplimit)/i;

const isLimiter = (n: AstNode): boolean => n.type === "CallExpression" && LIMITER_RE.test(getCalleeName(n) ?? getMethodName(n) ?? "");

const usesConcurrencyLimiter = ({ body, fn }: PerElement): boolean => isLimiter(body) || findDescendant(fn ?? body, isLimiter) !== null;

/** One slice of a larger list — mapping it IS the concurrency limit. */
const BATCH_NAME_RE = /^(?:batch|chunk|slice)$|(?:Batch|Chunk|Slice)$/;

const GROWING_METHODS = new Set(["push", "unshift", "splice"]);

/** `for (let i = 0; i < 10; i++)`, or up to a `const CODES = 10`: a count the code fixes. */
const countsToConstant = (loop: AstNode, ctx: FileView): boolean => {
  const { test, update } = loop;
  if (loop.type !== "ForStatement" || test?.type !== "BinaryExpression" || (test.operator !== "<" && test.operator !== "<=")) return false;
  if (update?.type !== "UpdateExpression" || update.operator !== "++") return false;
  const right = test.right as AstNode;
  const limit = right.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(right)) : right;
  return limit?.type === "Literal" && typeof limit.value === "number" && limit.value <= 100;
};

/** `for (let i = 0; i < 10; i++) codes.push(code());` beside the array itself: at most ten. */
const pushesFixedCount = (push: AstNode, list: AstNode, ctx: FileView): boolean => {
  if (getMethodName(push) !== "push" || (push.arguments as AstNode[]).some((a) => a.type === "SpreadElement")) return false;
  const block = list.parent?.parent?.parent as AstNode | null | undefined; // declarator, declaration, block
  for (let n = push.parent as AstNode | null | undefined; n; n = n.parent as AstNode | null | undefined) {
    if (n === block) return true;
    if (isFunctionLike(n) || (/^(?:For|While|DoWhile)/.test(n.type) && !countsToConstant(n, ctx))) return false;
  }
  return false;
};

/** `const jobs = []; for (…) jobs.push(…)` — the literal says nothing about the final size. */
const growsLater = (id: AstNode, ctx: FileView): boolean => {
  const list = ctx.scope.resolveIdentifier(id)?.declNode;
  return (
    findDescendant(
      ctx.program,
      (n) =>
        n.type === "CallExpression" &&
        GROWING_METHODS.has(getMethodName(n) ?? "") &&
        n.callee?.object?.type === "Identifier" &&
        n.callee.object.name === id.name &&
        !(list && pushesFixedCount(n, list, ctx)),
    ) !== null
  );
};

const PAGE_SIZE_KEYS = new Set(["take", "limit", "pageSize", "perPage", "$limit"]);

/** `.limit(1000)` keeps the memory in check, not what is started at once. */
const isLargeSize = (size: AstNode | null | undefined, ctx: FileView): boolean => !!size && (fixedNumber(size, ctx.scope) ?? 0) > MOST_ROWS;
const MOST_ROWS = 200;

const hasPageSizeOption = (options: AstNode | null | undefined, ctx: FileView): boolean =>
  options?.type === "ObjectExpression" &&
  (options.properties as AstNode[]).some(
    (p) =>
      p.type === "Property" &&
      !p.computed &&
      // `axios.get(url, { params: { limit: 10 } })`: the size has to be written out there.
      ((p.key?.name === "params" && p.value?.type === "ObjectExpression" && (p.value.properties as AstNode[]).some((q) => q.type === "Property" && PAGE_SIZE_KEYS.has(String(q.key?.name ?? q.key?.value)) && typeof q.value?.value === "number")) ||
        (PAGE_SIZE_KEYS.has(String(p.key?.name ?? p.key?.value)) && !isLargeSize(p.value as AstNode, ctx) && !(p.value?.type === "Identifier" && p.value.name === "undefined"))),
  );

/** One page of rows: `.find(q).limit(n)`, `findMany({ take })`, `aggregate([…, { $limit }])`. */
const isPageOfRows = (raw: AstNode | null | undefined, ctx: FileView): boolean => {
  for (let n = unwrapChain(raw); n; ) {
    if (n.type === "AwaitExpression") n = unwrapChain(n.argument);
    else if (n.type === "TSAsExpression" || n.type === "ParenthesizedExpression" || n.type === "TSNonNullExpression") n = unwrapChain(n.expression);
    else if (n.type === "MemberExpression") n = unwrapChain(n.object);
    else if (n.type === "CallExpression") {
      const args = (n.arguments as AstNode[]) ?? [];
      if (getMethodName(n) === "limit" && args.length === 1) return !isLargeSize(args[0], ctx);
      if (args.some((a) => hasPageSizeOption(a, ctx) || (a.type === "ArrayExpression" && (a.elements as AstNode[]).some((e) => hasPageSizeOption(e, ctx))))) return true;
      n = n.callee?.type === "MemberExpression" ? unwrapChain(n.callee) : null;
    } else return false;
  }
  return false;
};

/** What a `const` holds, including one element of `const [total, rows] = await Promise.all([…])`. */
const heldValue = (id: AstNode, ctx: FileView): AstNode | null => {
  const binding = ctx.scope.resolveIdentifier(id);
  if (binding?.kind === "import") return ctx.importedConstant?.(id.name) ?? null;
  const whole = constInitializer(binding);
  if (whole || binding?.kind !== "const") return whole;
  const pattern = binding.declNode.parent as AstNode | null | undefined;
  const call = binding.initNode?.type === "AwaitExpression" ? (binding.initNode.argument as AstNode) : null;
  if (pattern?.type !== "ArrayPattern" || pattern.parent?.type !== "VariableDeclarator") return null;
  if (call?.type !== "CallExpression" || getCalleeName(call) !== "Promise.all") return null;
  const list = (call.arguments as AstNode[])[0];
  if (list?.type !== "ArrayExpression" || (list.elements as AstNode[]).some((e) => e?.type === "SpreadElement")) return null;
  return (list.elements as AstNode[])[(pattern.elements as (AstNode | null)[]).indexOf(binding.declNode)] ?? null;
};

/** Names of a number of workers, not of rows. */
const WORKER_COUNT_RE = /concurren|workers?(?:count|num)?$|parallel|pool_?size|^(?:max|num)_?(?:workers|tasks)/i;

/** `5`, `CONCURRENCY`, `Math.min(CONCURRENCY, ids.length)`: a number of workers the code chose. */
const isFixedCount = (node: AstNode | null | undefined, ctx: FileView, hops: number): boolean => {
  if (!node) return false;
  if (node.type === "Literal") return typeof node.value === "number";
  if (node.type === "CallExpression") return getCalleeName(node) === "Math.min" && (node.arguments as AstNode[]).some((a) => isFixedCount(a, ctx, hops));
  if (node.type === "MemberExpression") return !node.computed && WORKER_COUNT_RE.test(String(node.property?.name));
  if (node.type !== "Identifier") return false;
  return WORKER_COUNT_RE.test(node.name) || (hops > 0 && isFixedCount(heldValue(node, ctx), ctx, hops - 1));
};

/** The length given to `Array.from({ length })`, `new Array(n)` or `Array(n)`, or null. */
const madeWithLength = (node: AstNode): AstNode | null => {
  if (node.type !== "CallExpression" && node.type !== "NewExpression") return null;
  const args = (node.arguments as AstNode[]) ?? [];
  const name = getCalleeName(node);
  if (name === "Array" && args.length === 1) return args[0]!;
  if (name !== "Array.from" || args[0]?.type !== "ObjectExpression") return null;
  const length = (args[0].properties as AstNode[]).find((p) => p.type === "Property" && p.key?.name === "length");
  return (length?.value as AstNode | undefined) ?? null;
};

/** As many at once as a hand-written list would hold. */
const MOST_AT_ONCE = 100;

/** `ids`, `req.body.ids`: the same value wherever it is written, or null for anything computed. */
const pathOf = (raw: AstNode | null | undefined, ctx: FileView): { root: ReturnType<FileView["scope"]["resolveIdentifier"]>; path: string } | null => {
  const node = unwrapChain(raw);
  if (node?.type === "Identifier") {
    const root = ctx.scope.resolveIdentifier(node);
    return root ? { root, path: "" } : null;
  }
  if (node?.type !== "MemberExpression" || node.computed) return null;
  const on = pathOf(node.object as AstNode, ctx);
  return on && { root: on.root, path: `${on.path}.${node.property.name}` };
};

/** Does this test, when it is `holds`, prove the list has at most a hundred elements? */
const provesShort = (raw: AstNode, list: NonNullable<ReturnType<typeof pathOf>>, holds: boolean, ctx: FileView): boolean => {
  const test = unwrapChain(raw)!;
  if (test.type === "UnaryExpression" && test.operator === "!") return provesShort(test.argument as AstNode, list, !holds, ctx);
  // `a || b` being false makes both false; `a && b` being true makes both true.
  if (test.type === "LogicalExpression" && test.operator === (holds ? "&&" : "||")) return provesShort(test.left, list, holds, ctx) || provesShort(test.right, list, holds, ctx);
  if (test.type !== "BinaryExpression") return false;
  const isLength = (n: AstNode): boolean => {
    const at = pathOf(n, ctx);
    return at !== null && at.root === list.root && at.path === `${list.path}.length`;
  };
  const sides: [AstNode, AstNode, string][] = [
    [test.left, test.right, test.operator],
    [test.right, test.left, ({ "<": ">", "<=": ">=", ">": "<", ">=": "<=" } as Record<string, string>)[test.operator] ?? test.operator],
  ];
  return sides.some(([length, limit, operator]) => {
    if (!isLength(length) || !(holds ? ["<", "<=", "===", "=="] : [">", ">=", "!==", "!="]).includes(operator)) return false;
    const most = fixedNumber(limit, ctx.scope);
    return most !== null && most <= MOST_AT_ONCE;
  });
};

const alwaysLeaves = (branch: AstNode): boolean => {
  const last = branch.type === "BlockStatement" ? (branch.body as AstNode[]).at(-1) : branch;
  return last?.type === "ReturnStatement" || last?.type === "ThrowStatement" || last?.type === "ContinueStatement";
};

/** `if (ids.length > 50) return …;` above, or `if (ids.length <= 50) { … }` around: checked before it is used. */
const isCheckedShort = (collection: AstNode, ctx: FileView): boolean => {
  const list = pathOf(collection, ctx);
  if (!list) return false;
  const isChangedBetween = (from: number, to: number): boolean =>
    findDescendant(ctx.program, (n) => {
      if (n.start < from || n.end > to) return false;
      if (n.type === "AssignmentExpression") {
        const at = pathOf(n.left as AstNode, ctx);
        return at !== null && at.root === list.root && (list.path === at.path || list.path.startsWith(`${at.path}.`));
      }
      if (n.type !== "CallExpression" || !GROWING_METHODS.has(getMethodName(n) ?? "")) return false;
      const at = pathOf(unwrapChain(n.callee as AstNode)?.object as AstNode, ctx);
      return at !== null && at.root === list.root && at.path === list.path;
    }) !== null;
  for (let n: AstNode = collection, up = n.parent as AstNode | null | undefined; up; n = up, up = up.parent as AstNode | null | undefined) {
    if (up.type === "IfStatement" || up.type === "ConditionalExpression") {
      const holds = up.consequent === n;
      if ((holds || up.alternate === n) && provesShort(up.test as AstNode, list, holds, ctx) && !isChangedBetween(up.test.end, collection.start)) return true;
    }
    // A function run later may see another value, unless nothing can write one.
    if (isFunctionLike(n) && list.root!.kind !== "const") return false;
    if (up.type !== "BlockStatement" && up.type !== "Program") continue;
    const checks = (up.body as AstNode[]).filter((s) => s.end <= n.start && s.type === "IfStatement" && alwaysLeaves(s.consequent as AstNode));
    if (checks.some((s) => provesShort(s.test as AstNode, list, false, ctx) && !isChangedBetween(s.end, collection.start))) return true;
  }
  return false;
};

/** Things somebody connects or configures one at a time. */
const SET_UP_BY_HAND_RE = /(?:^|[a-z_])(?:credential|calendar|web_?hook|provider|plugin|adapter|extension|mcp_?server)s$/i;

/** `user.credentials`, `calendarCredentials.map(…)`: the few somebody set up, not a table of them. */
const isSetUpByHand = (raw: AstNode, ctx: DiagnosticContext): boolean => {
  const list = unwrapChain(raw);
  const name = list?.type === "Identifier" ? list.name : list?.type === "MemberExpression" && !list.computed ? String(list.property.name) : "";
  // `usersWithCredentials` are users.
  if (!SET_UP_BY_HAND_RE.test(name) || /(?:With|By|For|Of)[A-Z]/.test(name) || looksCallerControlled(list!, ctx.taintedBindings)) return false;
  const root = rootOf(list);
  const made = root?.type === "Identifier" ? ctx.scope.resolveIdentifier(root)?.initNode : null;
  // `const webhooks = await Webhook.findAll()`: everybody's.
  const query = made && findDescendant(made, (n) => n.type === "CallExpression" && /^(?:find|findAll|findMany|all|select|query|execute|aggregate|scan)$/.test(getMethodName(n) ?? ""));
  return !query;
};

/** `prisma.team.findUnique({ where: { id } })` as the first and only thing each element waits for. */
const isGatheredByPrisma = (mapper: PerElement, isLocal: IsLocal): boolean => {
  const started = startedWork(mapper.body, isLocal);
  return started.length === 1 && /^findUnique(?:OrThrow)?$/.test(getMethodName(started[0]!) ?? "") && /(?:^|\.)\w*prisma\w*\./i.test(getCalleeName(started[0]!) ?? "");
};

/** `removeQuietly([report, log])`: a private function's parameter that every caller writes out. */
const isWrittenByCallers = (id: AstNode, ctx: FileView, hops: number): boolean => {
  const binding = ctx.scope.resolveIdentifier(id);
  const fn = binding?.kind === "param" ? findEnclosingFunction(binding.declNode) : null;
  const at = ((fn?.params as AstNode[] | undefined) ?? []).indexOf(binding?.declNode as AstNode);
  const name = fn?.id ?? (fn?.parent?.type === "VariableDeclarator" ? fn.parent.id : null);
  const own = name?.type === "Identifier" ? ctx.scope.resolveIdentifier(name) : null;
  if (at === -1 || !own || own.kind === "param" || growsLater(id, ctx)) return false;
  const uses = collectDescendants(ctx.program, (n) => n.type === "Identifier" && n.name === own.name && n !== name && ctx.scope.resolveIdentifier(n) === own);
  // Exported, stored or handed on, it has callers nobody can see here.
  if (/^Export/.test(((fn!.id ? fn!.parent : fn!.parent?.parent?.parent) as AstNode | undefined)?.type ?? "Export")) return false;
  return uses.length > 0 && uses.every((n) => n.parent?.type === "CallExpression" && n.parent.callee === n && isBoundedCollection(n.parent.arguments[at], ctx, hops - 1));
};

/** Is the collection's size fixed by the code rather than by the data? */
const isBoundedCollection = (raw: AstNode | null | undefined, ctx: FileView, hops: number): boolean => {
  const node = unwrapChain(raw);
  if (!node) return false;
  if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression" || node.type === "ParenthesizedExpression") return isBoundedCollection(node.expression, ctx, hops);
  // `(rows ?? [])`, `Array.isArray(xs) ? xs : []`: as bounded as its largest branch.
  if (node.type === "LogicalExpression") return isBoundedCollection(node.left, ctx, hops) && isBoundedCollection(node.right, ctx, hops);
  if (node.type === "ConditionalExpression") return isBoundedCollection(node.consequent, ctx, hops) && isBoundedCollection(node.alternate, ctx, hops);
  if (isPageOfRows(node, ctx)) return true;
  // `Array.from({ length: CONCURRENCY }).map(async () => { while (queue.length) … })` IS the limit.
  const length = madeWithLength(node);
  if (length) return isFixedCount(length, ctx, hops);
  if (node.type === "ArrayExpression") return !(node.elements as Array<AstNode | null>).some((e) => e?.type === "SpreadElement");
  if (node.type === "Identifier") {
    if (BATCH_NAME_RE.test(node.name) || (hops > 0 && isWrittenByCallers(node, ctx, hops))) return true;
    const init = hops > 0 ? heldValue(node, ctx) : null;
    return init !== null && isBoundedCollection(init, ctx, hops - 1) && !growsLater(node, ctx);
  }
  // `res.data.items`, from a request that asked for ten.
  if (node.type === "MemberExpression" && !node.computed) {
    const root = rootOf(node);
    const answer = root?.type === "Identifier" && hops > 0 ? heldValue(root, ctx) : null;
    return answer?.type === "AwaitExpression" && isPageOfRows(answer, ctx);
  }
  if (node.type !== "CallExpression" || node.callee?.type !== "MemberExpression") return false;
  const args = (node.arguments as AstNode[]) ?? [];
  const method = getMethodName(node);
  // `.slice(0, n)` and `.slice(i, i + n)` both cap the length; `.slice(n)` does not.
  if (method === "slice") return args.length === 2;
  if (method === "splice") return args.length >= 2;
  if (method === "filter" || method === "fill" || method === "sort" || method === "reverse") return isBoundedCollection(node.callee.object, ctx, hops);
  if (/^Object\.(?:keys|values|entries)$/.test(getCalleeName(node) ?? "")) {
    const init = args[0]?.type === "Identifier" ? heldValue(args[0], ctx) : args[0];
    if (init?.type === "TSEnumDeclaration") return true;
    return init?.type === "ObjectExpression" && !(init.properties as AstNode[]).some((p) => p.type === "SpreadElement");
  }
  return false;
};

/** Is this call finished before the next line runs, or at least without leaving the process? */
type IsLocal = (call: AstNode | null | undefined) => boolean;

const VALUE_CLASSES = /^(?:Date|Map|Set|URL|RegExp|\w*Error)$/;

/** The parts of this value that start something not local. */
const startedWork = (value: AstNode, isLocal: IsLocal): AstNode[] =>
  collectDescendants(value, (n) => /^(?:CallExpression|NewExpression|TaggedTemplateExpression|ImportExpression)$/.test(n.type), isFunctionLike, true).filter(
    (n) => !isLocal(n) && !(n.type === "NewExpression" && VALUE_CLASSES.test(getCalleeName(n) ?? "")),
  );

const COLLECTIONS: Record<string, RegExp> = { push: /^ArrayExpression$/, unshift: /^ArrayExpression$/, set: /^Map$/, add: /^Set$/ };

/**
 * `Promise.resolve(null)`, `out.push(url)`: nothing to wait for, as long as the argument
 * itself starts nothing. `queue.push(id)` may start a job, so the receiver has to be a
 * plain array, `Map` or `Set` made in this file.
 */
const onlyHoldsValues = (call: AstNode, isLocal: IsLocal, ctx: FileView): boolean => {
  const receiver = unwrapChain(call.callee as AstNode)?.object as AstNode | undefined;
  const expected = COLLECTIONS[getMethodName(call) ?? ""];
  if (!/^Promise\.(?:resolve|reject)$/.test(getCalleeName(call) ?? "")) {
    const binding = expected && receiver?.type === "Identifier" ? ctx.scope.resolveIdentifier(receiver) : null;
    const init = binding?.declNode.parent?.type === "VariableDeclarator" ? binding.initNode : null;
    if (!init || !expected!.test(init.type === "NewExpression" ? (getCalleeName(init) ?? "") : init.type)) return false;
  }
  return !(call.arguments as AstNode[]).some((arg) => startedWork(arg, isLocal).length > 0);
};

/** Could this expression be a promise for outside work — a call, a construction, or a choice between them? */
const mayBePromise = (raw: AstNode | null | undefined, isLocal: IsLocal): boolean => {
  const node = unwrapChain(raw);
  if (!node) return false;
  switch (node.type) {
    case "CallExpression":
      return !isLocal(node);
    case "AwaitExpression":
      return node.argument?.type !== "ImportExpression" && !isLocal(node.argument);
    case "NewExpression":
      return true;
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return mayBePromise(node.expression, isLocal);
    case "ConditionalExpression":
      return mayBePromise(node.consequent, isLocal) || mayBePromise(node.alternate, isLocal);
    // `rows.flatMap((r) => [save(r), index(r)])`, `teams.flatMap((t) => t.ids.map(load))`
    case "ArrayExpression":
      return (node.elements as (AstNode | null)[]).some((e) => e !== null && mayBePromise(e, isLocal));
    case "LogicalExpression":
      return mayBePromise(node.left, isLocal) || mayBePromise(node.right, isLocal);
    default:
      return false;
  }
};

/**
 * Does each element start asynchronous work? An `async` mapper that awaits, or
 * any mapper that returns a call or makes one as a statement. `rows.map((r) => { totals[r.id] = sum(r); })`
 * and `users.map(async (u) => ({ id: u.id }))` both call things, and settle
 * every element synchronously — there is nothing in flight to bound.
 */
const producesWork = ({ body, async, fn }: PerElement, isLocal: IsLocal, ctx: FileView): boolean => {
  // `const found = db.row.findMany(…); jobs.push(found);`, with `jobs` waited for later.
  if (fn?.parent?.type === "CallExpression" && getMethodName(fn.parent) === "forEach") {
    const isStoredPromise = (n: AstNode): boolean => {
      const made = getMethodName(n) === "push" && n.arguments[0]?.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(n.arguments[0])) : null;
      return made?.type === "CallExpression" && mayBePromise(made, isLocal);
    };
    if (findDescendant(body, (n) => n.type === "CallExpression" && isStoredPromise(n), isFunctionLike)) return true;
  }
  const awaits = collectDescendants(body, (n) => n.type === "AwaitExpression" || (n.type === "ForOfStatement" && n.await === true), isFunctionLike, true);
  if (async && awaits.some((n) => n.type === "ForOfStatement" || (n.argument?.type !== "ImportExpression" && !isLocal(n.argument)))) return true;
  if (body.type !== "BlockStatement") return mayBePromise(body, isLocal);
  // A call made as a statement is started and not waited for — `sendWebhook(s);`
  // still opens one request per element, so it counts as work too.
  return collectDescendants(
    body,
    (n) => (n.type === "ReturnStatement" || n.type === "ExpressionStatement") && mayBePromise(n.argument ?? n.expression, isLocal),
    isFunctionLike,
  ).length > 0;
};

/** `const jobs = []; ids.forEach((id) => jobs.push(remove(id)));`: the `.forEach` call, when nothing else fills the list. */
const filledByForEach = (list: AstNode, ctx: FileView): AstNode | null => {
  const binding = ctx.scope.resolveIdentifier(list);
  const init = constInitializer(binding);
  if (init?.type !== "ArrayExpression" || (init.elements as unknown[]).length > 0) return null;
  const fills = collectDescendants(
    ctx.program,
    (n) => n.type === "CallExpression" && GROWING_METHODS.has(getMethodName(n) ?? "") && n.callee?.object?.type === "Identifier" && ctx.scope.resolveIdentifier(n.callee.object) === binding,
  );
  const fn = fills.length === 1 && getMethodName(fills[0]!) === "push" ? findEnclosingFunction(fills[0]!) : null;
  const call = fn?.parent;
  return call?.type === "CallExpression" && call.arguments[0] === fn && getMethodName(call) === "forEach" ? call : null;
};

/** `Promise.all(xs.map(fn))`, or `const tasks = xs.map(fn); Promise.all(tasks)`: the `.map` call. */
const mappedCollection = (node: AstNode, ctx: FileView): AstNode | null => {
  const callee = getCalleeName(node);
  if (!callee || !COMBINATORS.has(callee)) return null;
  let list = unwrapChain((node.arguments as AstNode[])[0]);
  if (list?.type === "Identifier") {
    if (growsLater(list, ctx)) return filledByForEach(list, ctx);
    list = unwrapChain(constInitializer(ctx.scope.resolveIdentifier(list)));
  }
  return list?.type === "CallExpression" && /^(?:map|flatMap)$/.test(getMethodName(list) ?? "") ? list : null;
};

/** The function a `.map` is given, written there or by the name of one in this file. */
const mapperOf = (map: AstNode, ctx: FileView): AstNode | null => {
  const given = (map.arguments as AstNode[])[0];
  const named = given?.type === "Identifier" && !LIMITER_RE.test(given.name) ? ctx.scope.resolveIdentifier(given) : null;
  const fn = named?.kind === "function" ? named.declNode : named ? constInitializer(named) : given;
  return isFunctionLike(fn) ? fn! : null;
};

/** What is done for each element. Written as a loop, `body` is the value pushed and there is no function around it. */
interface PerElement {
  body: AstNode;
  async: boolean;
  fn: AstNode | null;
}

interface FanOut {
  collection: AstNode;
  each: PerElement;
  /** The lists of the loops around: `for (const user of users) for (const team of teams)` starts one for each pair. */
  around?: AstNode[];
}

/** What a loop goes through: `rows` in `for (const r of rows)` and in `for (let i = 0; i < rows.length; i++)`. */
const loopedOver = (loop: AstNode): AstNode | null => {
  if (loop.type === "ForOfStatement") return loop.await ? null : (loop.right as AstNode);
  const limit = loop.type === "ForStatement" && loop.test?.type === "BinaryExpression" && /^<=?$/.test(loop.test.operator) ? unwrapChain(loop.test.right) : null;
  const one = loop.update?.type === "UpdateExpression" && loop.update.operator === "++";
  return one && limit?.type === "MemberExpression" && !limit.computed && limit.property?.name === "length" ? (limit.object as AstNode) : null;
};

/**
 * `const jobs = []; for (const id of ids) jobs.push(remove(id)); await Promise.all(jobs);`
 *
 * Only when one `push` in one loop fills the list and nothing else touches it. A list that
 * is waited for, emptied or counted on the way is somebody's own limit.
 */
const filledByLoop = (node: AstNode, ctx: FileView): FanOut | null => {
  const list = unwrapChain((node.arguments as AstNode[])[0]);
  if (!COMBINATORS.has(getCalleeName(node) ?? "") || list?.type !== "Identifier") return null;
  const binding = ctx.scope.resolveIdentifier(list);
  const init = constInitializer(binding);
  if (init?.type !== "ArrayExpression" || (init.elements as unknown[]).length > 0) return null;
  const home = findEnclosingFunction(list);
  const uses = collectDescendants(ctx.program, (n) => n.type === "Identifier" && n.name === list.name && n !== binding!.declNode && ctx.scope.resolveIdentifier(n) === binding);
  const pushes = uses.map((n) => (n.parent?.type === "MemberExpression" && n.parent.object === n ? n.parent.parent : null)).filter((n): n is AstNode => n?.type === "CallExpression" && getMethodName(n) === "push");
  const push = pushes[0];
  if (!push || pushes.length !== 1 || (push.arguments as AstNode[]).length !== 1 || findEnclosingFunction(push) !== home) return null;
  let loop = push.parent as AstNode | null | undefined;
  while (loop && !/^(?:For|While|DoWhile)/.test(loop.type) && !isFunctionLike(loop)) loop = loop.parent as AstNode | null | undefined;
  const collection = loop && loopedOver(loop);
  // `while (running >= 5) await next;`: what is waited for in the loop may be the limit.
  if (loop && findDescendant(loop.body as AstNode, (n) => n.type === "AwaitExpression", isFunctionLike)) return null;
  // Declared in the loop too, or read inside it: not one list for all of them.
  if (!collection || init.start >= loop!.start || uses.some((n) => n.start >= loop!.start && n.end <= loop!.end && n.parent?.parent !== push)) return null;
  const given = (push.arguments as AstNode[])[0]!;
  const body = given.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(given)) : given;
  const around: AstNode[] = [];
  for (let n = loop!.parent as AstNode | null | undefined; n && !isFunctionLike(n) && init.start < n.start; n = n.parent as AstNode | null | undefined) {
    const list = loopedOver(n);
    if (list) around.push(list);
  }
  return body && { collection, each: { body, async: false, fn: null }, around };
};

/** One operation per element of a list, all waited for together. */
const fanOutOf = (node: AstNode, ctx: FileView): FanOut | null => {
  const map = mappedCollection(node, ctx);
  return map ? fanOutOfMap(map, ctx) : filledByLoop(node, ctx);
};

/** The same, and each list spread into one call: `Promise.allSettled([...phones.map(text), ...emails.map(mail)])`. */
const fanOutsOf = (node: AstNode, ctx: FileView): FanOut[] => {
  const given = COMBINATORS.has(getCalleeName(node) ?? "") ? unwrapChain((node.arguments as AstNode[])[0]) : null;
  const all =
    given?.type === "ArrayExpression"
      ? (given.elements as (AstNode | null)[]).map((e) => {
          const spread = e?.type === "SpreadElement" ? unwrapChain(e.argument as AstNode) : null;
          return spread?.type === "CallExpression" && /^(?:map|flatMap)$/.test(getMethodName(spread) ?? "") ? fanOutOfMap(spread, ctx) : null;
        })
      : [fanOutOf(node, ctx)];
  return all.flatMap((fan) => (fan ? [fan, ...(fan.around ?? []).map((collection) => ({ collection, each: fan.each }))] : []));
};

const fanOutOfMap = (map: AstNode, ctx: FileView): FanOut | null => {
  const callee = unwrapChain(map.callee as AstNode);
  const fn = mapperOf(map, ctx);
  return callee?.type === "MemberExpression" && fn ? { collection: callee.object as AstNode, each: { body: (fn.body ?? fn) as AstNode, async: fn.async === true, fn } } : null;
};

/**
 * `const conn = await pool.getConnection(); conn.query(…)`, or a channel of RabbitMQ: one
 * connection, which takes what it is given in turn. TypeORM's `connection` is a pool.
 */
const isOnOneConnection = (call: AstNode, ctx: FileView): boolean => {
  const method = getMethodName(call) ?? "";
  if (method === "sendToQueue" || (method === "publish" && /(?:^|\.)channel$/i.test(getReceiverName(call) ?? ""))) return true;
  const on = unwrapChain(unwrapChain(call.callee as AstNode)?.object as AstNode);
  const made = on?.type === "Identifier" && /^(?:query|execute)$/.test(method) ? constInitializer(ctx.scope.resolveIdentifier(on)) : null;
  const opened = made?.type === "AwaitExpression" ? unwrapChain(made.argument as AstNode) : null;
  if (opened?.type !== "CallExpression") return false;
  const callee = unwrapChain(opened.callee as AstNode)!;
  if (callee.type === "Identifier") return callee.name === "createConnection" && importedName(callee, ctx.scope)?.module !== "typeorm";
  return /^(?:createConnection|getConnection)$/.test(getMethodName(opened) ?? "") || (getMethodName(opened) === "connect" && /pool$/i.test(getCalleeName(opened)?.replace(/\.connect$/, "") ?? ""));
};

/** Is all the mapper starts a query on the connection of one transaction, or on one connection, which runs them in turn? */
const runsInTurn = (mapper: PerElement, isLocal: IsLocal, ctx: FileView): boolean => {
  const isHandle = (n: AstNode | null | undefined): boolean => isTransactionHandle(unwrapChain(n), ctx.scope);
  // `users.createWithProject(user, tx)`: a helper that is handed the connection uses it.
  const isQueued = (n: AstNode): boolean => n.type === "CallExpression" && (isHandle(rootOf(n.callee as AstNode)) || (n.arguments as AstNode[]).some(isHandle) || isOnOneConnection(n, ctx));
  const started = startedWork(mapper.body, isLocal);
  const queries = started.filter(isQueued);
  const isInQuery = (n: AstNode): boolean => queries.some((q) => n.start > q.start && n.end <= q.end);
  // `slug(name)` written into a row is a value: a promise there would not be stored. So is
  // what has a member read (`param("sql").trim()`), and a name that only goes into a query.
  const isValue = (n: AstNode): boolean => {
    const at = n.parent;
    if (at?.type === "AwaitExpression") return false;
    if (isInQuery(n)) return true;
    if (at?.type === "CallExpression" && at.callee !== n) return isLocalCall(at); // `sql.replace(key, valueOf(key))`
    if (at?.type === "MemberExpression") return at.object === n && !at.computed && !/^(?:then|catch|finally)$/.test(at.property.name);
    if (at?.type === "ForOfStatement") return at.right === n && !at.await;
    const held = at?.type === "VariableDeclarator" && at.id.type === "Identifier" ? ctx.scope.resolveIdentifier(at.id as AstNode) : null;
    if (!held) return false;
    const uses = collectDescendants(mapper.body, (u) => u.type === "Identifier" && u !== at!.id && u.name === held.name && ctx.scope.resolveIdentifier(u) === held);
    return uses.length > 0 && uses.every(isInQuery);
  };
  return queries.length > 0 && started.every((n) => isQueued(n) || isValue(n));
};

const PLACE_COLUMN = /^(?:position|order|rank|index|sequence|sort_?order|display_?order|order_?index)$/i;

/** `ids.map((id, position) => db.plan.update({ where: { id }, data: { position } }))`: is the place in the list all that is written? */
const savesOrder = ({ body, fn }: PerElement, isLocal: IsLocal): boolean => {
  const place = (fn?.params as AstNode[] | undefined)?.[1];
  const started = startedWork(body, isLocal);
  const first = started[0];
  if (place?.type !== "Identifier" || !first || !started.every((n) => n.start >= first.start && n.end <= first.end)) return false;
  const isPlace = (value: AstNode): boolean => (value.type === "BinaryExpression" ? isPlace(value.left) && value.right.type === "Literal" : value.type === "Identifier" && value.name === place.name);
  // The only column written, so a new row that also notes its place is not this.
  const isOnlyPlace = (n: AstNode): boolean => {
    const [column, ...more] = n.type === "ObjectExpression" ? (n.properties as AstNode[]) : [];
    return column?.type === "Property" && more.length === 0 && PLACE_COLUMN.test(String(column.key?.name ?? column.key?.value)) && isPlace(column.value as AstNode);
  };
  return collectDescendants(first, (n) => n.type === "CallExpression" && /^update/.test(getMethodName(n) ?? ""), undefined, true).some((n) => findDescendant(n, isOnlyPlace) !== null);
};

/** The `T` of `T[]`, `readonly T[]`, `Array<T>`. */
const elementType = (raw: AstNode | null | undefined): AstNode | null => {
  const type = raw?.type === "TSTypeAnnotation" ? (raw.typeAnnotation as AstNode) : raw;
  if (type?.type === "TSTypeOperator") return elementType(type.typeAnnotation as AstNode);
  if (type?.type === "TSArrayType") return type.elementType as AstNode;
  if (type?.type !== "TSTypeReference" || !/^(?:Readonly)?(?:Array|Set)$/.test(String(type.typeName?.name))) return null;
  return ((type.typeArguments ?? type.typeParameters)?.params?.[0] as AstNode | undefined) ?? null;
};

/** `Risk.Category`, where `namespace Risk` says `export type Category = "nodes" | "files"`. */
const isClosedElement = (type: AstNode | null, module: ModuleFacts, graph: ProjectGraph): boolean => {
  const name = type?.type === "TSTypeReference" ? (type.typeName as AstNode) : null;
  if (name?.type !== "TSQualifiedName" || name.left.type !== "Identifier") return isClosedType(type, module, graph);
  const space = declarationOf(name.left.name, module, graph);
  const members = space?.node.type === "TSModuleDeclaration" ? ((space.node.body?.body as AstNode[] | undefined) ?? []) : [];
  const member = members.map((m) => (m.type === "ExportNamedDeclaration" ? (m.declaration as AstNode | null) : m)).find((m) => m?.id?.name === name.right.name);
  return member?.type === "TSEnumDeclaration" || (member?.type === "TSTypeAliasDeclaration" && isClosedType(member.typeAnnotation as AstNode, space!.file, graph));
};

/** Is every element one of a fixed set of names, by the type of the list or of the function that returned it? */
const listsClosedNames = (raw: AstNode, module: ModuleFacts, graph: ProjectGraph): boolean => {
  const list = unwrapChain(raw);
  if (list?.type === "CallExpression") {
    const found = graph.resolveCall(list, module.filePath);
    return found !== null && isClosedElement(elementType(found.fn.returnType as AstNode | undefined), found.module, graph);
  }
  const binding = list?.type === "Identifier" ? module.scope.resolveIdentifier(list) : null;
  if (!binding) return false;
  if (isClosedElement(elementType(binding.declNode.typeAnnotation as AstNode | undefined), module, graph)) return true;
  const init = unwrapChain(constInitializer(binding));
  return init?.type === "CallExpression" && listsClosedNames(init, module, graph);
};

export const noUnboundedPromiseAll = defineDiagnostic({
  id: "no-unbounded-promise-all",
  title: "Unbounded Promise.all over a mapped collection",
  severity: "warn",
  category: "Reliability",
  tags: ["async", "concurrency", "network"],
  recommendation:
    "Bound the fan-out instead of removing the parallelism: wrap each task with a concurrency limiter (`p-limit`), e.g. `collection.map((x) => limit(() => work(x)))`, so at most N run at once.",
  // `rows.map((r) => this.imageUrl(r.key))`, where `imageUrl` is an `async` method of a
  // parent class that joins two strings: nothing leaves the process.
  refute: (node, { module, graph, settles }) => {
    const view: FileView = {
      program: module.program,
      scope: module.scope,
      importedConstant: (name) => {
        const found = declarationOf(name, module, graph)?.node;
        return (found?.type === "VariableDeclarator" ? (found.init as AstNode | null) : found) ?? null;
      },
    };
    const open = new Set<AstNode>(); // a mapper that maps over its own children
    const isLocal: IsLocal = (raw) => {
      const call = unwrapChain(raw);
      if (call?.type !== "CallExpression") return false;
      const fan = fanOutOf(call, view);
      if (!fan) return isNoteOfFailure(call) || settles(call, module) || onlyHoldsValues(call, isLocal, view);
      if (open.has(fan.each.body)) return false;
      open.add(fan.each.body);
      const local = !producesWork(fan.each, isLocal, view);
      open.delete(fan.each.body);
      return local;
    };
    return !fanOutsOf(node, view).some(({ collection, each }) => {
      if (!producesWork(each, isLocal, view) || isBoundedCollection(collection, view, 3) || listsClosedNames(collection, module, graph)) return false;
      const source = sourceOfLongList(collection, module, graph);
      // A whole table numbered anew is as long as the table.
      return source !== null && !(source.kind === "request" && savesOrder(each, isLocal));
    });
  },
  create: (ctx) => ({
    CallExpression: (node) => {
      if (ONE_OFF_PATH.test(ctx.normalizedFilePath)) return;
      const isLocal: IsLocal = (call) => isLocalCall(call) || (unwrapChain(call)?.type === "CallExpression" && onlyHoldsValues(unwrapChain(call)!, isLocal, ctx));
      const isUnbounded = ({ collection, each }: FanOut): boolean => {
        // A literal array, a capped slice or one batch of a chunked list is known-small.
        if (isBoundedCollection(collection, ctx, 2) || isCheckedShort(collection, ctx) || isSetUpByHand(collection, ctx)) return false;
        return producesWork(each, isLocal, ctx) && !usesConcurrencyLimiter(each) && !isGatheredByPrisma(each, isLocal) && !runsInTurn(each, isLocal, ctx);
      };
      if (!fanOutsOf(node, ctx).some(isUnbounded)) return;

      ctx.report(
        node,
        "`Promise.all` over a mapped collection opens one operation per element with no concurrency limit — an unbounded fan-out on caller-sized input.",
      );
    },
  }),
});
