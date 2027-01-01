/** How much a synchronous call costs the requests that wait for it. Shared by both rules that report them. */

import type { ScopeResolver } from "./scope.ts";
import type { AstNode } from "./types.ts";
import { findAncestor, findEnclosingFunction, getMethodName, isFunctionLike, rootObjectName, unwrapChain } from "./ast.ts";
import { constInitializer } from "./scope.ts";
import { collectDescendants } from "./walk.ts";

/** They ask the file system one question, which a local disk answers in microseconds. */
const ONE_QUESTION = new Set(["existsSync", "accessSync", "statSync", "lstatSync", "fstatSync", "mkdirSync", "unlinkSync", "rmdirSync", "renameSync", "chmodSync", "readlinkSync", "realpathSync"]);

/**
 * One more line in a log. Measured with 120 B and with 100 KB: 37 and 91 µs, where awaiting
 * `appendFile` keeps the event loop busy for 101 and 104.
 */
const APPENDS = new Set(["appendFileSync"]);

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

/** `"version: 0.0.0"`, or `README_TEXT` from a file of constants: as long as somebody wrote it. */
const isWrittenText = (raw: AstNode | null | undefined, scope: ScopeResolver): boolean => {
  if (raw?.type === "Literal") return typeof raw.value === "string";
  if (raw?.type === "TemplateLiteral") return (raw.expressions as AstNode[]).length === 0;
  if (raw?.type !== "Identifier") return false;
  const binding = scope.resolveIdentifier(raw);
  return binding?.kind === "import" ? /^[A-Z][A-Z0-9_]+$/.test(raw.name) : isWrittenText(constInitializer(binding), scope);
};

/** `if (!fs.existsSync(LOG)) fs.writeFileSync(LOG, head)`, for a file the module names: only the first time. */
const isFirstWrite = (call: AstNode, scope: ScopeResolver): boolean => {
  const path = (call.arguments as AstNode[])[0];
  const binding = path?.type === "Identifier" ? scope.resolveIdentifier(path) : null;
  if (binding?.scopeKind !== "module") return false;
  const asksForIt = (n: AstNode | null | undefined): boolean => {
    const asked = unwrapChain(n);
    return asked?.type === "CallExpression" && getMethodName(asked) === "existsSync" && asked.arguments[0]?.type === "Identifier" && scope.resolveIdentifier(asked.arguments[0] as AstNode) === binding;
  };
  for (let n = call; n.parent && !isFunctionLike(n.parent); n = n.parent) {
    const at = n.parent;
    if (at.type !== "IfStatement") continue;
    if (at.alternate === n && asksForIt(at.test as AstNode)) return true;
    if (at.consequent === n && at.test?.type === "UnaryExpression" && at.test.operator === "!" && asksForIt(at.test.argument as AstNode)) return true;
  }
  return false;
};

export interface SyncCall {
  node: AstNode;
  method: string;
}

/** Is this over before an awaited form would have been started? Then only a loop makes it worth changing. */
const isQuick = ({ node, method }: SyncCall, scope: ScopeResolver): boolean =>
  ONE_QUESTION.has(method) || APPENDS.has(method) || (method === "writeFileSync" && (isWrittenText((node.arguments as AstNode[])[1], scope) || isFirstWrite(node, scope)));

/** `process.cwd()`, `import.meta.dirname`, `"utf8"`, `env.get("KEY")`, and a `path.join` of those: the same on every call. */
const isSameEachTime = (raw: AstNode | null | undefined, scope: ScopeResolver, hops = 3): boolean => {
  const n = unwrapChain(raw);
  const same = (x: AstNode | null | undefined): boolean => isSameEachTime(x, scope, hops);
  switch (n?.type) {
    case "Literal":
      return true;
    case "TemplateLiteral":
      return (n.expressions as AstNode[]).every(same);
    case "TSAsExpression":
    case "TSNonNullExpression":
      return same(n.expression as AstNode);
    case "ObjectExpression":
      return (n.properties as AstNode[]).every((p) => p.type === "Property" && same(p.value as AstNode));
    case "Identifier": {
      if (n.name === "__dirname" || n.name === "__filename") return true;
      const init = constInitializer(scope.resolveIdentifier(n));
      return init !== null && hops > 0 && isSameEachTime(init, scope, hops - 1);
    }
    case "MemberExpression":
      return !n.computed && /^(?:process\.env\.\w+|import\.meta\.(?:dirname|filename|url))$/.test(textOfMember(n));
    case "CallExpression":
      return /^(?:process\.cwd|(?:path\.)?(?:join|resolve)|env\.get|Env\.get)$/.test(textOfMember(unwrapChain(n.callee as AstNode)!)) && (n.arguments as AstNode[]).every(same);
    default:
      return false;
  }
};

const textOfMember = (n: AstNode): string => {
  if (n.type === "Identifier") return n.name;
  if (n.type === "MetaProperty") return "import.meta";
  return n.type === "MemberExpression" && !n.computed ? `${textOfMember(unwrapChain(n.object as AstNode)!)}.${n.property.name}` : "?";
};

const SAME_ANSWER = /^(?:readFileSync|scryptSync|pbkdf2Sync|hkdfSync)$/;

/**
 * The advice for a template read, or a key derived from one secret, on every request: the
 * answer never changes, so the async form would only do the same work again. Null for the rest.
 */
export const adviceFor = ({ node, method }: SyncCall, scope: ScopeResolver): string | null =>
  SAME_ANSWER.test(method) && (node.arguments as AstNode[]).length > 0 && (node.arguments as AstNode[]).every((a) => isSameEachTime(a, scope))
    ? `Every argument is the same on every call, so the answer is too. Call \`${method}\` once, when the module loads or on first use, and keep what it returns.`
    : null;

/**
 * Which of a file's synchronous calls to report. Reads, writes and child processes all
 * are. A call that asks one question, appends to a log or writes a text the code holds is
 * only when it is repeated in a loop, and not where a heavier call in the same loop is
 * reported. Asked once it is the cheaper way: measured, `statSync` takes 3 to 5 µs, and
 * awaiting `stat` costs the event loop over 50. Of 88 findings read by hand, no single one
 * was worth changing. What is read once and kept is not reported at all.
 *
 * In a desktop app (`isDesktopApp`) the one person who waits is the one who asked, and the
 * file is theirs. There only heavy work repeated for a list that can grow is reported.
 */
export const weighSyncCalls = (all: readonly SyncCall[], scope: ScopeResolver, onDesktop = false): SyncCall[] => {
  const calls = all.filter((c) => !runsOnce(c.node, scope));
  const heavyLoops = calls.filter((c) => !isQuick(c, scope)).map((c) => findAncestor(c.node, isLoop)).filter((l): l is AstNode => l !== null);
  const within = (n: AstNode, loop: AstNode): boolean => n.start >= loop.start && n.end <= loop.end;
  const repeats = (c: SyncCall): boolean =>
    findAncestor(c.node, (n) => {
      const list = isLoop(n) ? walkedList(n) : null;
      // `readdirSync(dir).filter(…)` reads the folder once, before the loop.
      return isLoop(n) && !(list && within(c.node, list)) && !isWrittenOut(list, scope);
    }) !== null;
  return calls.filter((c) => (isQuick(c, scope) ? !onDesktop && repeats(c) && !heavyLoops.some((loop) => within(c.node, loop)) : !onDesktop || repeats(c)));
};
