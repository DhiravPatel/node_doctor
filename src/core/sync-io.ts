/** How much a synchronous call costs the requests that wait for it. Shared by both rules that report them. */

import type { AstNode } from "./types.ts";
import { findAncestor, findEnclosingFunction, getMethodName } from "./ast.ts";

/** They ask the file system one question, which a local disk answers in microseconds. */
const ONE_QUESTION = new Set(["existsSync", "accessSync", "statSync", "lstatSync", "fstatSync", "mkdirSync", "unlinkSync", "rmdirSync", "renameSync", "chmodSync", "readlinkSync", "realpathSync"]);

const LOOPS = new Set(["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement", "DoWhileStatement"]);
const PER_ELEMENT = new Set(["map", "forEach", "filter", "some", "every", "find", "findIndex", "flatMap", "reduce"]);

/** The nearest thing that runs this once per element of something. */
const repeatedBy = (node: AstNode): AstNode | null => findAncestor(node, (n) => LOOPS.has(n.type) || (n.type === "CallExpression" && PER_ELEMENT.has(getMethodName(n) ?? "")));

export interface SyncCall {
  node: AstNode;
  method: string;
}

/**
 * Which of a file's synchronous calls to report. Reads, writes and child processes all
 * are. A call that asks one question is repeated in a loop, or it is small: one per
 * function, as a warning, and none where a heavier call beside it is reported, since
 * making that one asynchronous means rewriting the same lines.
 */
export const weighSyncCalls = (calls: readonly SyncCall[]): (SyncCall & { small: boolean })[] => {
  const heavy = calls.filter((c) => !ONE_QUESTION.has(c.method));
  const besideHeavy = new Set(heavy.map((c) => findEnclosingFunction(c.node)));
  const heavyLoops = heavy.map((c) => repeatedBy(c.node)).filter((l): l is AstNode => l !== null);
  const within = (n: AstNode, loop: AstNode): boolean => n.start >= loop.start && n.end <= loop.end;
  const repeats = (c: SyncCall): boolean => repeatedBy(c.node) !== null;
  for (const c of calls) if (ONE_QUESTION.has(c.method) && repeats(c)) besideHeavy.add(findEnclosingFunction(c.node));
  const warned = new Set<AstNode | null>();
  const out: (SyncCall & { small: boolean })[] = [];
  for (const c of calls) {
    if (!ONE_QUESTION.has(c.method)) out.push({ ...c, small: false });
    else if (repeats(c)) {
      if (!heavyLoops.some((loop) => within(c.node, loop))) out.push({ ...c, small: false });
    } else {
      const fn = findEnclosingFunction(c.node);
      if (besideHeavy.has(fn) || warned.has(fn)) continue;
      warned.add(fn);
      out.push({ ...c, small: true });
    }
  }
  return out;
};
