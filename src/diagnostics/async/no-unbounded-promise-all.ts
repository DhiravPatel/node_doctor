import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findEnclosingFunction, getCalleeName, getMethodName, isFunctionLike, looksCallerControlled, unwrapChain } from "../../core/ast.ts";
import { declarationOf, isClosedType } from "../../core/closed-type.ts";
import { isTransactionHandle } from "../../core/db-receiver.ts";
import type { ModuleFacts, ProjectGraph } from "../../core/graph.ts";
import { rootOf } from "../../core/query-calls.ts";
import { isLocalCall } from "../../core/local-work.ts";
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
 * The list may be stored first, and the mapper may have a name:
 *
 * ❌ const requests = ids.map((id) => axios.post(url, { id })); await Promise.all(requests);
 * ❌ await Promise.all(rows.map(loadOne));  // `loadOne` is read if it is in this file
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
 * A list checked first is as long as the check allows, up to a hundred:
 *
 * ✅ if (ids.length > 50) return res.status(400).end(); await Promise.all(ids.map(remove));
 *
 * Queries on the connection of one transaction run one after another, so a stored list of
 * them opens nothing at once and is not reported.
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

const usesConcurrencyLimiter = (mapper: AstNode): boolean =>
  findDescendant(mapper, (n) => {
    if (n.type !== "CallExpression") return false;
    const name = getCalleeName(n) ?? getMethodName(n) ?? "";
    return LIMITER_RE.test(name);
  }) !== null;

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

const hasPageSizeOption = (options: AstNode | null | undefined): boolean =>
  options?.type === "ObjectExpression" &&
  (options.properties as AstNode[]).some(
    (p) =>
      p.type === "Property" &&
      !p.computed &&
      // `axios.get(url, { params: { limit: 10 } })`: the size has to be written out there.
      ((p.key?.name === "params" && p.value?.type === "ObjectExpression" && (p.value.properties as AstNode[]).some((q) => q.type === "Property" && PAGE_SIZE_KEYS.has(String(q.key?.name ?? q.key?.value)) && typeof q.value?.value === "number")) ||
        (PAGE_SIZE_KEYS.has(String(p.key?.name ?? p.key?.value)) && !(p.value?.type === "Identifier" && p.value.name === "undefined"))),
  );

/** One page of rows: `.find(q).limit(n)`, `findMany({ take })`, `aggregate([…, { $limit }])`. */
const isPageOfRows = (raw: AstNode | null | undefined): boolean => {
  for (let n = unwrapChain(raw); n; ) {
    if (n.type === "AwaitExpression") n = unwrapChain(n.argument);
    else if (n.type === "TSAsExpression" || n.type === "ParenthesizedExpression" || n.type === "TSNonNullExpression") n = unwrapChain(n.expression);
    else if (n.type === "MemberExpression") n = unwrapChain(n.object);
    else if (n.type === "CallExpression") {
      const args = (n.arguments as AstNode[]) ?? [];
      if (getMethodName(n) === "limit" && args.length === 1) return true;
      if (args.some((a) => hasPageSizeOption(a) || (a.type === "ArrayExpression" && (a.elements as AstNode[]).some(hasPageSizeOption)))) return true;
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
const isGatheredByPrisma = (mapper: AstNode, isLocal: IsLocal): boolean => {
  const started = startedWork(mapper.body as AstNode, isLocal);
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
  if (isPageOfRows(node)) return true;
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
    return answer?.type === "AwaitExpression" && isPageOfRows(answer);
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
const producesWork = (mapper: AstNode, isLocal: IsLocal, ctx: FileView): boolean => {
  const body = (mapper.body ?? mapper) as AstNode;
  // `const found = db.row.findMany(…); jobs.push(found);`, with `jobs` waited for later.
  if (mapper.parent?.type === "CallExpression" && getMethodName(mapper.parent) === "forEach") {
    const isStoredPromise = (n: AstNode): boolean => {
      const made = getMethodName(n) === "push" && n.arguments[0]?.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(n.arguments[0])) : null;
      return made?.type === "CallExpression" && mayBePromise(made, isLocal);
    };
    if (findDescendant(body, (n) => n.type === "CallExpression" && isStoredPromise(n), isFunctionLike)) return true;
  }
  const awaits = collectDescendants(body, (n) => n.type === "AwaitExpression" || (n.type === "ForOfStatement" && n.await === true), isFunctionLike, true);
  if (mapper.async && awaits.some((n) => n.type === "ForOfStatement" || (n.argument?.type !== "ImportExpression" && !isLocal(n.argument)))) return true;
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
  return list?.type === "CallExpression" && getMethodName(list) === "map" ? list : null;
};

/** The function a `.map` is given, written there or by the name of one in this file. */
const mapperOf = (map: AstNode, ctx: FileView): AstNode | null => {
  const given = (map.arguments as AstNode[])[0];
  const named = given?.type === "Identifier" && !LIMITER_RE.test(given.name) ? ctx.scope.resolveIdentifier(given) : null;
  const fn = named?.kind === "function" ? named.declNode : named ? constInitializer(named) : given;
  return isFunctionLike(fn) ? fn! : null;
};

/** Is all the mapper starts a query on one transaction's connection, which runs them in turn? */
const runsInTransaction = (mapper: AstNode, isLocal: IsLocal, ctx: FileView): boolean => {
  const onHandle = (n: AstNode): boolean => n.type === "CallExpression" && isTransactionHandle(rootOf(n.callee as AstNode), ctx.scope);
  const started = startedWork(mapper.body as AstNode, isLocal);
  const queries = started.filter(onHandle);
  // `slug(name)` written into a row is a value: a promise there would not be stored.
  const isValueInQuery = (n: AstNode): boolean => n.parent?.type !== "AwaitExpression" && queries.some((q) => n.start > q.start && n.end <= q.end);
  return queries.length > 0 && started.every((n) => onHandle(n) || isValueInQuery(n));
};

/** The `T` of `T[]`, `readonly T[]`, `Array<T>`. */
const elementType = (raw: AstNode | null | undefined): AstNode | null => {
  const type = raw?.type === "TSTypeAnnotation" ? (raw.typeAnnotation as AstNode) : raw;
  if (type?.type === "TSTypeOperator") return elementType(type.typeAnnotation as AstNode);
  if (type?.type === "TSArrayType") return type.elementType as AstNode;
  if (type?.type !== "TSTypeReference" || !/^(?:Readonly)?(?:Array|Set)$/.test(String(type.typeName?.name))) return null;
  return ((type.typeArguments ?? type.typeParameters)?.params?.[0] as AstNode | undefined) ?? null;
};

/** Is every element one of a fixed set of names, by the type of the list or of the function that returned it? */
const listsClosedNames = (raw: AstNode, module: ModuleFacts, graph: ProjectGraph): boolean => {
  const list = unwrapChain(raw);
  if (list?.type === "CallExpression") {
    const found = graph.resolveCall(list, module.filePath);
    return found !== null && isClosedType(elementType(found.fn.returnType as AstNode | undefined), found.module, graph);
  }
  const binding = list?.type === "Identifier" ? module.scope.resolveIdentifier(list) : null;
  if (!binding) return false;
  if (isClosedType(elementType(binding.declNode.typeAnnotation as AstNode | undefined), module, graph)) return true;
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
      const map = mappedCollection(call, view);
      const mapper = map && mapperOf(map, view);
      if (!mapper) return settles(call, module) || onlyHoldsValues(call, isLocal, view);
      if (open.has(mapper)) return false;
      open.add(mapper);
      const local = !producesWork(mapper, isLocal, view);
      open.delete(mapper);
      return local;
    };
    const collection = unwrapChain(mappedCollection(node, view)?.callee as AstNode | undefined)?.object as AstNode | undefined;
    return isLocal(node) || (!!collection && (isBoundedCollection(collection, view, 3) || listsClosedNames(collection, module, graph)));
  },
  create: (ctx) => ({
    CallExpression: (node) => {
      if (ONE_OFF_PATH.test(ctx.normalizedFilePath)) return;
      const arg0 = mappedCollection(node, ctx);
      if (!arg0) return;

      const mapCallee = unwrapChain(arg0.callee);
      if (!mapCallee || mapCallee.type !== "MemberExpression") return;
      const collection = mapCallee.object as AstNode;
      // A literal array, a capped slice or one batch of a chunked list is known-small.
      if (collection.type === "ArrayExpression" || isBoundedCollection(collection, ctx, 2) || isCheckedShort(collection, ctx) || isSetUpByHand(collection, ctx)) return;

      const mapper = mapperOf(arg0, ctx);
      if (!mapper) return;

      const isLocal: IsLocal = (call) => isLocalCall(call) || (unwrapChain(call)?.type === "CallExpression" && onlyHoldsValues(unwrapChain(call)!, isLocal, ctx));
      if (!producesWork(mapper, isLocal, ctx)) return;

      if (usesConcurrencyLimiter(mapper) || isGatheredByPrisma(mapper, isLocal)) return;
      if (runsInTransaction(mapper, isLocal, ctx)) return;

      ctx.report(
        node,
        "`Promise.all` over a mapped collection opens one operation per element with no concurrency limit — an unbounded fan-out on caller-sized input.",
      );
    },
  }),
});
