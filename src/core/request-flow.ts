/**
 * Request text that travels through calls and is run as SQL, a shell command or code
 * in another function, or chooses the file or host used there.
 *
 * `payment.setVerifyResponse(req.body)` in one file, `execQuery("… '" + body.orderId
 * + "'")` in another: neither looks wrong alone. This carries the strict answer of
 * `isRawRequestData` across calls. A parameter counts only when some caller passes
 * raw request text in that position, so validated, converted or looked-up values
 * stop here exactly as they do inside one file.
 */

import type { AstNode } from "./types.ts";
import type { ModuleFacts, ProjectGraph } from "./graph.ts";
import type { Binding } from "./scope.ts";
import { getCalleeName, getMethodName, getPropertyValue, unwrapChain } from "./ast.ts";
import { enclosingFunction, isRawRequestData, requestText, type RequestDataContext } from "./request-data.ts";
import { ALWAYS_SHELL, enablesShell, isChildProcessCall, OPTIONAL_SHELL } from "./shell.ts";
import { injectedPart, interpolatedParts, textPieces, writesTo } from "./sql-text.ts";
import { calleeSource } from "./import-source.ts";
import { PATH_GUARDS, pathPart } from "./path-sinks.ts";
import { hostPart } from "./url-sinks.ts";
import { findDescendant, walk } from "./walk.ts";

/** One step of the path from request to sink, with the place to show for it. */
export interface TaintHop {
  label: string;
  filePath: string;
  offset: number;
}

/** An injection sink fed with request text by a caller in another function. */
export interface TaintedSinkSite {
  filePath: string;
  normalizedFilePath: string;
  /** The sink call, from the graph's AST: report it by offset. */
  node: AstNode;
  kind: "eval" | "shell" | "sql" | "path" | "url";
  /** SQL for ClickHouse, with the quotes doubled and the backslashes left. */
  halfEscaped?: boolean;
  /** Hop labels: handler → … → the function holding the sink. */
  via: string[];
  hops: TaintHop[];
  /** The expression that carries the caller's text. */
  value: string;
}

/** Longest chain of calls followed. */
const MAX_ROUNDS = 8;

const nameOf = (fn: AstNode): string => {
  const parent = fn.parent as AstNode | undefined;
  const id =
    fn.id ?? (parent?.type === "VariableDeclarator" ? parent.id : parent?.type === "AssignmentExpression" ? parent.left?.property : (parent?.key ?? null));
  return typeof id?.name === "string" ? id.name : "<anonymous>";
};

const hopFor = (fn: AstNode, facts: ModuleFacts): TaintHop => ({
  label: `${facts.filePath.split("/").at(-1)}:${nameOf(fn)}`,
  filePath: facts.filePath,
  offset: fn.start as number,
});

/** The caller's own text inside a command or a piece of source code. */
const rawPart = (text: AstNode | null | undefined, use: AstNode, ctx: RequestDataContext): AstNode | null => {
  if (!text) return null;
  const pieces = textPieces(text, use, ctx);
  for (const piece of pieces.length > 0 ? pieces : [text]) {
    const found = interpolatedParts(piece).find((p) => isRawRequestData(p, ctx, writesTo));
    if (found) return found;
  }
  return null;
};

const shellPart = (call: AstNode, name: string, ctx: RequestDataContext): AstNode | null => {
  const args = call.arguments as AstNode[];
  const always = ALWAYS_SHELL.has(name);
  if (!always && !(OPTIONAL_SHELL.has(name) && args.some(enablesShell))) return null;
  if (!isChildProcessCall(call)) return null;
  // `import { exec } from "tiny-pg"` runs no shell.
  const source = calleeSource(call, ctx);
  if (source !== null && !/^(?:node:)?child_process$|^shelljs$/.test(source)) return null;
  const list = always ? null : args[1];
  const given = [args[0], ...(list?.type === "ArrayExpression" ? (list.elements as (AstNode | null)[]) : [])];
  for (const arg of given) {
    const found = rawPart(arg, call, ctx);
    if (found) return found;
  }
  return null;
};

const VM_RUN_RE = /^vm\.(?:runIn(?:New|This)?Context|Script|compileFunction)$/;

const codePart = (call: AstNode, ctx: RequestDataContext): AstNode | null => {
  const callee = getCalleeName(call) ?? "";
  const args = call.arguments as AstNode[];
  if (callee !== "eval" && callee !== "Function" && !VM_RUN_RE.test(callee)) return null;
  // Every argument of `Function` is source; the others take it first.
  for (const arg of callee === "Function" ? args : args.slice(0, 1)) {
    const found = rawPart(arg, call, ctx);
    if (found) return found;
  }
  return null;
};

interface Sink {
  kind: TaintedSinkSite["kind"];
  halfEscaped?: boolean;
  part: AstNode;
  /** Where to read the names in `part`. */
  ctx: RequestDataContext;
}

const sinkAt = (call: AstNode, ctx: RequestDataContext, seen?: ReadonlySet<AstNode>): Sink | null => {
  const code = codePart(call, ctx);
  if (code) return { kind: "eval", part: code, ctx };
  const name = getMethodName(call);
  if (!name || call.type !== "CallExpression") return null;
  const shell = shellPart(call, name, ctx);
  if (shell) return { kind: "shell", part: shell, ctx };
  const sql = injectedPart(call, name, ctx, seen);
  if (sql) return { kind: "sql", part: sql.node, ctx: sql.ctx, halfEscaped: sql.halfEscaped };
  const path = pathPart(call, ctx);
  if (path) return { kind: "path", part: path, ctx };
  const host = hostPart(call, ctx);
  return host && { kind: "url", part: host, ctx };
};

const VOUCHES_RE = /safe|saniti[sz]|valid|allow|authori[sz]ed|whitelist|assert|verify|ensure|check/i;

/**
 * Does this function confine the path, or look at the URL, before passing it on?
 * `validateUrl(body.url)` counts by name: what it accepts is not visible from here.
 */
const isGuarded = (fn: AstNode, kind: TaintedSinkSite["kind"], ctx: RequestDataContext): boolean =>
  (kind === "path" || kind === "url") &&
  findDescendant(fn, (n) => {
    if (kind === "url" && n.type === "NewExpression" && getCalleeName(n) === "URL") return true;
    if (n.type !== "CallExpression") return false;
    const name = getMethodName(n) ?? "";
    if (kind === "path" && PATH_GUARDS.has(name)) return true;
    return VOUCHES_RE.test(name) && (n.arguments as AstNode[]).some((a) => isRawRequestData(a, ctx, writesTo));
  }) !== null;

interface Step {
  fn: AstNode;
  facts: ModuleFacts;
}

/** One call that hands request text to a parameter: the functions it went through, and the call itself. */
interface Way {
  steps: Step[];
  call: AstNode;
}
/** Callers remembered per parameter. Enough to find one that reaches the query. */
const MAX_WAYS = 24;

/**
 * Can `test` come out as `wanted` when this call is what started the function?
 * `save("9", id)` never reaches what stands under `if (type == 6)`.
 */
const canBe = (raw: AstNode, wanted: boolean, fn: AstNode, call: AstNode, facts: ModuleFacts): boolean => {
  const test = unwrapChain(raw)!;
  if (test.type === "UnaryExpression" && test.operator === "!") return canBe(test.argument, !wanted, fn, call, facts);
  if (test.type === "LogicalExpression" && test.operator !== "??") {
    const [l, r] = [canBe(test.left, wanted, fn, call, facts), canBe(test.right, wanted, fn, call, facts)];
    return (test.operator === "&&") === wanted ? l && r : l || r;
  }
  if (test.type !== "BinaryExpression" || !/^[!=]==?$/.test(test.operator)) return true;
  const [name, literal] = test.left.type === "Identifier" ? [test.left, test.right] : [test.right, test.left];
  if (name.type !== "Identifier" || literal.type !== "Literal") return true;
  const at = (fn.params as AstNode[]).findIndex((p) => p.type === "Identifier" && p.name === name.name);
  const binding = facts.scope.resolveIdentifier(name);
  if (at === -1 || binding?.kind !== "param" || binding.declNode.parent !== fn || writesTo(binding, facts).length > 0) return true;
  const args = call.arguments as AstNode[];
  if (args.slice(0, at + 1).some((a) => a.type === "SpreadElement")) return true;
  const given = args[at];
  if (given?.type !== "Literal") return true;
  // eslint-disable-next-line eqeqeq -- the test in the code may be loose, so this must be too
  const same = test.operator.length === 3 ? given.value === literal.value : given.value == literal.value;
  return (test.operator.startsWith("=") === same) === wanted;
};

/** Do the branches around the query leave room for this call to get there? */
const reaches = (sink: AstNode, { steps, call }: Way): boolean => {
  const { fn, facts } = steps.at(-1)!;
  for (let n = sink, by = n.parent; by && n !== fn; n = by, by = by.parent) {
    if ((by.type === "IfStatement" || by.type === "ConditionalExpression") && n !== by.test && !canBe(by.test as AstNode, n === by.consequent, fn, call, facts)) return false;
  }
  return true;
};

export const collectInjectionsThroughCalls = (graph: ProjectGraph): TaintedSinkSite[] => {
  const files = [...graph.modules.keys()].sort();
  const raw = new Set<Binding>();
  /** Parameter → the functions its text went through to reach it, its own last. */
  const pathTo = new Map<Binding, Step[]>();
  /** Every call found to fill a parameter, the first of them being `pathTo`. */
  const waysTo = new Map<Binding, Way[]>();
  const calls = new Map<string, AstNode[]>();
  const created = new Map<string, AstNode[]>();
  const contexts = new Map<string, RequestDataContext>();

  for (const file of files) {
    const facts = graph.modules.get(file)!;
    const found: AstNode[] = [];
    const news: AstNode[] = [];
    walk(facts.program, { enter: (n) => void (n.type === "CallExpression" ? found.push(n) : n.type === "NewExpression" && news.push(n)) });
    calls.set(file, found);
    created.set(file, news);
    contexts.set(file, { program: facts.program, scope: facts.scope, sourceText: facts.sourceText, taintedBindings: facts.taintedBindings });
  }

  /** Mark the names one parameter binds, given what is passed for it. True if any is new. */
  const receive = (param: AstNode, arg: AstNode, callee: ModuleFacts, from: RequestDataContext, at: { caller: Step | null; callee: Step; call: AstNode }): boolean => {
    if (param.type === "AssignmentPattern") return receive(param.left, arg, callee, from, at);
    if (param.type === "TSParameterProperty") return receive(param.parameter, arg, callee, from, at);
    if (param.type === "ObjectPattern") {
      let grew = false;
      for (const p of param.properties as AstNode[]) {
        if (p.type !== "Property" || p.computed) continue;
        // `save({ name: body.name })` into `save({ name })`: field by field.
        const passed = arg.type === "ObjectExpression" ? getPropertyValue(arg, String(p.key?.name ?? p.key?.value)) : arg;
        if (passed) grew = receive(p.value, passed, callee, from, at) || grew;
      }
      return grew;
    }
    if (param.type !== "Identifier") return false;
    const binding = callee.scope.resolveIdentifier(param);
    if (!binding) return false;
    const ways = waysTo.get(binding) ?? [];
    if (ways.length >= MAX_WAYS || ways.some((w) => w.call === at.call)) return false;
    const text = requestText(arg, from, writesTo);
    if (!text) return false;
    // The way this very value came, which another argument of the same call may not share.
    const steps = [...((text.through && pathTo.get(text.through)) ?? (at.caller ? [at.caller] : [])), at.callee];
    waysTo.set(binding, [...ways, { steps, call: at.call }]);
    if (raw.has(binding)) return false;
    raw.add(binding);
    pathTo.set(binding, steps);
    return true;
  };

  let pending = new Set(files);
  /** Files holding a parameter in `raw`. Any other file reads the same with it as without. */
  const reached = new Set<string>();
  for (let round = 0; round < MAX_ROUNDS && pending.size > 0; round++) {
    const next = new Set<string>();
    for (const file of files) {
      if (!pending.has(file)) continue;
      const facts = graph.modules.get(file)!;
      const from: RequestDataContext = { ...contexts.get(file)!, rawParams: raw };
      for (const call of calls.get(file)!) {
        const args = call.arguments as AstNode[];
        if (args.length === 0) continue;
        const target = graph.resolveCall(call, file);
        if (!target) continue;
        const { fn, module: callee } = target;
        const caller = enclosingFunction(call);
        const at = { caller: caller && { fn: caller, facts }, callee: { fn, facts: callee }, call };
        let grew = false;
        for (const [i, param] of (fn.params as AstNode[]).entries()) {
          if (!args[i] || args[i]!.type === "SpreadElement") break;
          grew = receive(param, args[i]!, callee, from, at) || grew;
        }
        if (!grew) continue;
        next.add(callee.filePath);
        reached.add(callee.filePath);
      }
    }
    pending = next;
  }
  if (raw.size === 0) return [];

  const sites: TaintedSinkSite[] = [];
  for (const file of files) {
    if (!reached.has(file)) continue;
    const facts = graph.modules.get(file)!;
    const alone = contexts.get(file)!;
    const fed: RequestDataContext = { ...alone, rawParams: raw };
    /** One text that feeds several queries is one mistake, as in the file rule. */
    const seen = new Set<AstNode>();
    for (const call of [...calls.get(file)!, ...created.get(file)!]) {
      const sink = sinkAt(call, fed, seen);
      // Provable inside this file: the file rules already report it.
      if (!sink || sinkAt(call, alone)) continue;
      const { kind, part } = sink;
      seen.add(part);
      const { through } = requestText(part, sink.ctx, writesTo) ?? { through: null };
      const isOpen = (steps: Step[]): boolean => !steps.some((t) => isGuarded(t.fn, kind, { ...contexts.get(t.facts.filePath)!, rawParams: raw }));
      // Of all the callers, one that gets here: others may pass a type that leads elsewhere.
      const way = through && waysTo.get(through)?.find((w) => reaches(call, w) && isOpen(w.steps));
      if (through && !way) continue;
      const trail = way ? way.steps : [];
      const hops = trail.map((t) => hopFor(t.fn, t.facts));
      sites.push({
        filePath: file,
        normalizedFilePath: facts.normalizedFilePath,
        node: call,
        kind,
        ...(sink.halfEscaped && { halfEscaped: true }),
        via: hops.map((h) => h.label),
        hops,
        value: facts.sourceText.slice(part.start, part.end).replace(/\s+/g, " "),
      });
    }
  }
  return sites;
};
