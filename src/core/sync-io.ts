/** How much a synchronous call costs the requests that wait for it. Shared by both rules that report them. */

import type { ScopeResolver } from "./scope.ts";
import type { AstNode } from "./types.ts";
import { findAncestor, findEnclosingFunction, getMethodName, isFunctionLike, rootObjectName, unwrapChain } from "./ast.ts";
import { constInitializer } from "./scope.ts";
import { collectDescendants } from "./walk.ts";

/** They ask the file system one question, which a local disk answers in microseconds. */
const ONE_QUESTION = new Set(["existsSync", "accessSync", "statSync", "lstatSync", "fstatSync", "mkdirSync", "unlinkSync", "rmdirSync", "renameSync", "chmodSync", "readlinkSync", "realpathSync"]);

const LOOPS = new Set(["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement", "DoWhileStatement"]);
const PER_ELEMENT = new Set(["map", "forEach", "filter", "some", "every", "find", "findIndex", "flatMap", "reduce"]);
const GROWS = new Set(["push", "unshift", "splice"]);

/** `["/opt/bin", "/usr/bin"]`, in place or under a name that nothing adds to: as long as the code makes it. */
const isWrittenOut = (raw: AstNode | null | undefined, scope: ScopeResolver): boolean => {
  let list = unwrapChain(raw);
  if (list?.type === "Identifier") {
    const binding = scope.resolveIdentifier(list);
    const init = constInitializer(binding);
    const root = binding && findAncestor(binding.declNode, (n) => n.type === "Program" || isFunctionLike(n));
    const grows = (n: AstNode): boolean => n.type === "CallExpression" && GROWS.has(getMethodName(n) ?? "") && rootObjectName(n) === binding!.name;
    if (!init || !root || collectDescendants(root, grows).length > 0) return false;
    list = init;
  }
  if (list?.type === "TSAsExpression") list = list.expression as AstNode;
  return list?.type === "ArrayExpression" && !(list.elements as (AstNode | null)[]).some((e) => e?.type === "SpreadElement");
};

/** What a loop walks, or an array method is called on. */
const walkedList = (loop: AstNode): AstNode | null => (loop.type === "ForOfStatement" ? loop.right : loop.type === "CallExpression" ? unwrapChain(loop.callee as AstNode)?.object : null) as AstNode | null;

const isLoop = (n: AstNode): boolean => LOOPS.has(n.type) || (n.type === "CallExpression" && PER_ELEMENT.has(getMethodName(n) ?? ""));

/**
 * Where a value is kept between calls: `cache` for `cache.get(key)` and `cache[key]`, `this.git`
 * for a field. Null for a name of the function itself.
 */
const storeOf = (raw: AstNode | null | undefined, fn: AstNode, scope: ScopeResolver, hops = 2): string | null => {
  const n = unwrapChain(raw);
  if (n?.type === "AwaitExpression") return storeOf(n.argument as AstNode, fn, scope, hops);
  if (n?.type === "CallExpression") {
    const method = getMethodName(n);
    return method === "get" || method === "has" ? storeOf(unwrapChain(n.callee as AstNode)?.object as AstNode, fn, scope, hops) : null;
  }
  if (n?.type === "MemberExpression") {
    if (n.object?.type === "ThisExpression") return n.computed ? null : `this.${n.property?.name}`;
    return n.computed ? storeOf(n.object as AstNode, fn, scope, hops) : null;
  }
  if (n?.type !== "Identifier") return null;
  const binding = scope.resolveIdentifier(n);
  if (!binding) return null;
  if (binding.scopeKind === "module") return binding.kind === "import" ? null : n.name;
  const init = (binding.declNode as AstNode).type === "VariableDeclarator" ? binding.declNode.init : binding.initNode;
  return hops > 0 && binding.kind !== "param" && findEnclosingFunction(binding.declNode) === fn ? storeOf(init as AstNode | null, fn, scope, hops - 1) : null;
};

const isNothing = (n: AstNode | null | undefined): boolean => (n?.type === "Literal" && n.value === null) || (n?.type === "Identifier" && n.name === "undefined");

/** What a test finds present (`present`) or still missing: `cached`, `this.git !== null`, `!template`. */
const testedValue = (test: AstNode, present: boolean): AstNode | null => {
  if (test.type === "UnaryExpression" && test.operator === "!") return testedValue(test.argument as AstNode, !present);
  if (test.type !== "BinaryExpression") return present ? test : null;
  const differs = /^!={1,2}$/.test(test.operator);
  return (differs || /^={2,3}$/.test(test.operator)) && differs === present && isNothing(test.right as AstNode) ? (test.left as AstNode) : null;
};

const alwaysReturns = (branch: AstNode): boolean => (branch.type === "BlockStatement" ? (branch.body as AstNode[]).at(-1) : branch)?.type === "ReturnStatement";

const writesTo = (root: AstNode, store: string, fn: AstNode, scope: ScopeResolver): AstNode[] =>
  collectDescendants(root, (n) => {
    if (n.type === "AssignmentExpression") return storeOf(n.left as AstNode, fn, scope, 0) === store;
    return n.type === "CallExpression" && getMethodName(n) === "set" && storeOf(unwrapChain(n.callee as AstNode)?.object as AstNode, fn, scope, 0) === store;
  });

const isPlainValue = (n: AstNode | null | undefined): boolean => n?.type === "Literal" || isNothing(n);

/**
 * Is something put in this store here, and left there: `cache.set(key, pem)`, `cache[key] = pem`,
 * `this.git = simpleGit()`? `busy = true` keeps no answer, and `busy = file; … busy = "";` is a lock.
 */
const fills = (root: AstNode, store: string, fn: AstNode, scope: ScopeResolver): boolean => {
  const writes = writesTo(root, store, fn, scope);
  return writes.length > 0 && !writes.some((w) => w.type === "AssignmentExpression" && isPlainValue(w.right as AstNode));
};

const classOf = (fn: AstNode): AstNode | null => (fn.parent?.type === "MethodDefinition" ? (fn.parent.parent as AstNode) : null);

/** The methods of the same class that `root` calls on `this`. */
const ownMethods = (root: AstNode, body: AstNode): AstNode[] => {
  const called = new Set(collectDescendants(root, (n) => n.type === "CallExpression" && n.callee?.type === "MemberExpression" && n.callee.object?.type === "ThisExpression").map((n) => getMethodName(n)));
  return (body.body as AstNode[]).filter((m) => m.type === "MethodDefinition" && called.has(m.key?.name)).map((m) => m.value as AstNode);
};

/**
 * Is the answer kept, so that later requests do not come here again? Either a check returns
 * the kept one before this line, `if (cached) return cached;`, or this line stands in
 * `if (!template) { … }`, and the function (or a method it calls) then fills that same store.
 */
const isKept = (node: AstNode, fn: AstNode, scope: ScopeResolver): boolean => {
  const body = classOf(fn);
  const keeps = (test: AstNode, present: boolean): boolean => {
    const value = testedValue(test, present);
    const store = value && storeOf(value, fn, scope);
    return !!store && [fn, ...(body ? ownMethods(fn, body) : [])].some((f) => fills(f.body as AstNode, store, f, scope));
  };
  for (let n = node; n !== fn && n.parent; n = n.parent as AstNode) {
    const at = n.parent as AstNode;
    if (at.type === "IfStatement" && at.consequent === n && keeps(at.test as AstNode, false)) return true;
    if (at.type !== "BlockStatement") continue;
    for (const earlier of at.body as AstNode[]) {
      if (earlier === n) break;
      if (earlier.type === "IfStatement" && !earlier.alternate && alwaysReturns(earlier.consequent as AstNode) && keeps(earlier.test as AstNode, true)) return true;
    }
  }
  return false;
};

/** Does this run on first use only? A private method does when every call of it in its class does. */
const runsOnce = (node: AstNode, scope: ScopeResolver): boolean => {
  const fn = findEnclosingFunction(node);
  if (!fn?.body) return false;
  if (isKept(node, fn, scope)) return true;
  const body = classOf(fn);
  const method = fn.parent as AstNode;
  if (!body || (method.accessibility !== "private" && method.key?.type !== "PrivateIdentifier")) return false;
  const uses = collectDescendants(body, (n) => n.type === "MemberExpression" && n.property?.name === method.key.name);
  return uses.length > 0 && uses.every((use) => use.parent?.type === "CallExpression" && use.parent.callee === use && isKept(use, findEnclosingFunction(use) ?? fn, scope));
};

export interface SyncCall {
  node: AstNode;
  method: string;
}

/**
 * Which of a file's synchronous calls to report. Reads, writes and child processes all
 * are. A call that asks one question is only when it is repeated in a loop, and not where
 * a heavier call in the same loop is reported. Asked once it is the cheaper way: measured,
 * `statSync` takes 3 to 5 µs, and awaiting `stat` costs the event loop over 50. Of 88
 * findings read by hand, no single one was worth changing. What is read once and kept is
 * not reported at all.
 */
export const weighSyncCalls = (all: readonly SyncCall[], scope: ScopeResolver): SyncCall[] => {
  const calls = all.filter((c) => !runsOnce(c.node, scope));
  const heavyLoops = calls.filter((c) => !ONE_QUESTION.has(c.method)).map((c) => findAncestor(c.node, isLoop)).filter((l): l is AstNode => l !== null);
  const within = (n: AstNode, loop: AstNode): boolean => n.start >= loop.start && n.end <= loop.end;
  const repeats = (c: SyncCall): boolean => findAncestor(c.node, (n) => isLoop(n) && !isWrittenOut(walkedList(n), scope)) !== null;
  return calls.filter((c) => !ONE_QUESTION.has(c.method) || (repeats(c) && !heavyLoops.some((loop) => within(c.node, loop))));
};
