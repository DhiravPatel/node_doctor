/**
 * The second look at file-scope findings, once the rest of the project can be read.
 *
 * A file rule that sees `rows.map((r) => this.imageUrl(r.key))` knows only the name
 * `imageUrl`. This pass hands the finding back to its rule with the project graph,
 * and the rule may drop it (`Diagnostic.refute`). Nothing is ever added here.
 */

import type { AstNode, Diagnostic } from "./types.ts";
import type { ModuleFacts, ProjectGraph } from "./graph.ts";
import { extractImportSpecifiers } from "./client-modules.ts";
import { createSettlesInProcess } from "./local-work.ts";
import { walk } from "./walk.ts";

/** Which node a finding was reported on. Plain data, so it survives the cache. */
export interface ReportedNode {
  start: number;
  end: number;
  type: string;
}

interface Refutable {
  ruleId: string;
  filePath: string;
  node?: ReportedNode;
}

const keyOf = (n: { start: number; end: number; type: string }): string => `${n.start}:${n.end}:${n.type}`;

/** The findings their own rule disproves, given the graph. */
export const findRefuted = <F extends Refutable>(
  findings: readonly F[],
  diagnostics: ReadonlyMap<string, Diagnostic>,
  graph: ProjectGraph,
  onRuleError?: (ruleId: string, err: unknown) => void,
): Set<F> => {
  const byFile = new Map<string, F[]>();
  for (const f of findings) {
    if (!f.node || !diagnostics.get(f.ruleId)?.refute || !graph.modules.has(f.filePath)) continue;
    byFile.set(f.filePath, [...(byFile.get(f.filePath) ?? []), f]);
  }
  const refuted = new Set<F>();
  if (byFile.size === 0) return refuted;
  const settles = createSettlesInProcess(graph);
  for (const [filePath, own] of byFile) {
    const module = graph.modules.get(filePath)!;
    const wanted = new Set(own.map((f) => keyOf(f.node!)));
    const starts = new Set(own.map((f) => f.node!.start));
    const nodes = new Map<string, AstNode>();
    walk(module.program, {
      enter: (n) => {
        if (!starts.has(n.start)) return;
        const key = keyOf(n);
        if (wanted.has(key)) nodes.set(key, n);
      },
    });
    for (const f of own) {
      const node = nodes.get(keyOf(f.node!));
      if (!node) continue;
      try {
        if (diagnostics.get(f.ruleId)!.refute!(node, { module, graph, settles })) refuted.add(f);
      } catch (err) {
        onRuleError?.(f.ruleId, err);
      }
    }
  }
  return refuted;
};

/** Helpers behind helpers are read this far, and no more files than this in all. */
const CLOSURE_DEPTH = 3;
const CLOSURE_FILES = 300;

/**
 * The files that `from` imports, and that those import. A scan of changed files only
 * has to read an unchanged helper too, or it would report what a full scan does not.
 */
export const importClosure = async (
  from: readonly string[],
  resolve: (specifier: string, fromFile: string) => string | null,
  read: (filePath: string) => Promise<string | null>,
  known: ReadonlySet<string>,
): Promise<Map<string, string>> => {
  const found = new Map<string, string>();
  let frontier = [...from].sort();
  for (let depth = 0; depth < CLOSURE_DEPTH && frontier.length > 0; depth++) {
    const next = new Set<string>();
    for (const file of frontier) {
      const text = found.get(file) ?? (await read(file));
      if (text === null) continue;
      for (const specifier of extractImportSpecifiers(text)) {
        const target = resolve(specifier, file);
        if (target === null || found.has(target) || next.has(target)) continue;
        next.add(target);
      }
    }
    for (const file of next) {
      if (found.size >= CLOSURE_FILES) return found;
      const text = known.has(file) ? null : await read(file);
      if (text !== null) found.set(file, text);
    }
    frontier = [...next].sort();
  }
  return found;
};
