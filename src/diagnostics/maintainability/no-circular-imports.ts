import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { importUses } from "../../core/import-use.ts";
import type { ImportKnot, ProjectGraph } from "../../core/graph.ts";

/** Two files that import each other: both imports are shown, since either may be the one to drop. */
const PAIR = 2;
const NAMED_FILES = 3;

/** ` of 12 files (…). Without this import, 4 of them are still in one.` */
const knotText = ({ files, weakest }: ImportKnot, from: string, graph: ProjectGraph): string => {
  const others = files.filter((f) => f !== from).map((f) => graph.modules.get(f)?.normalizedFilePath ?? f);
  const shown = others.slice(0, NAMED_FILES).join(", ") + (others.length > NAMED_FILES ? ` and ${others.length - NAMED_FILES} more` : "");
  const left = weakest?.stillIn ?? files.length;
  const effect =
    left === 0 ? "Remove this one import and the whole cycle is gone." : left < files.length ? `Start with this import: without it, ${left} of the ${files.length} are still in a cycle.` : "No single import undoes it.";
  return ` of ${files.length} files (with ${shown}). ${effect}`;
};

/**
 * A circular import between modules (A imports B, and B imports A directly or
 * transitively). What it costs depends on when the import is read, and the
 * message says which: read while the module loads (`class B extends A`), it throws
 * a `ReferenceError` under ESM, or is `undefined` under CommonJS, for one of the
 * two load orders. Read only inside functions, it loads fine today and breaks the
 * day someone adds a top-level use. An import used only as a type is erased.
 *
 * Anchored at the exact `import` statement that closes the cycle. When three files or
 * more are tied together, every import among them is part of some cycle, but it is one
 * problem: it is reported once, at the import whose removal frees the most files. An
 * import that is read while its module loads is always reported on its own.
 *
 * ❌ a.ts: import { b } from "./b";   b.ts: import { a } from "./a";
 * ✅ a.ts, b.ts both import shared symbols from "./shared".
 * ✅ b.ts: import { A } from "./a"; const f = (a: A) => a.id;   // only a type
 */
export const noCircularImports = defineDiagnostic({
  id: "no-circular-imports",
  title: "Circular import between modules",
  severity: "warn",
  category: "Maintainability",
  scope: "project",
  tags: ["architecture", "imports"],
  recommendation:
    "Break the cycle: extract the shared symbols into a third module both import, use a type-only import (`import type`) if it's only for types, or defer the import to call time. A cyclic import read while the module loads throws under ESM and is `undefined` under CommonJS.",
  create: (ctx) => ({
    Program: () => {
      if (!ctx.graph || !ctx.graph.hasCycles()) return;

      const facts = ctx.graph.modules.get(ctx.filePath);
      const uses = importUses(ctx.program, new Set(facts?.imports.keys() ?? []));

      for (const stmt of (ctx.program.body as AstNode[]) ?? []) {
        // Only ESM `import … from "…"` forms edges here.
        if (stmt.type !== "ImportDeclaration") continue;
        // Type-only imports are erased at runtime — never a runtime cycle.
        if (stmt.importKind === "type") continue;
        const source = stmt.source?.value;
        if (typeof source !== "string") continue;
        const target = ctx.graph.resolveImport(source, ctx.filePath);
        if (!target) continue;
        if (!ctx.graph.isCycleEdge(ctx.filePath, target)) continue;
        // Another statement may import the same file for real; this one is erased.
        const names = ((stmt.specifiers as AstNode[]) ?? []).map((s) => String(s.local?.name));
        if (names.length > 0 && names.every((n) => facts?.erasedImports.has(n) || !facts?.imports.has(n))) continue;
        // An exported `function` is hoisted: it is callable before its module has run.
        const exported = ctx.graph.modules.get(target)?.exportedFunctions;
        const isHoisted = (n: string): boolean => exported?.get(facts?.imports.get(n)?.imported ?? "")?.type === "FunctionDeclaration";
        const atLoad = names.find((n) => uses.get(n) === "load" && !isHoisted(n));
        // Through an alias (`@/x`, `#services/x`) only the ones that can fail are worth a
        // finding: in an app where every import is an alias, the rest are its layout.
        if (atLoad === undefined && !source.startsWith(".")) continue;
        const knot = ctx.graph.knotOf(ctx.filePath);
        const isKnot = knot !== null && knot.files.length > PAIR;
        if (atLoad === undefined && isKnot && (knot.weakest?.from !== ctx.filePath || knot.weakest.to !== target)) continue;
        ctx.report(
          stmt.source ?? stmt,
          atLoad === undefined
            ? `Importing "${source}" closes an import cycle${isKnot ? knotText(knot, ctx.filePath, ctx.graph) : "."} It loads today because nothing it brings in is needed until later; the first base class or top-level constant built from it can fail, depending on which file loads first.`
            : `Importing "${source}" closes an import cycle, and \`${atLoad}\` is read while this module loads — if the other file is loaded first, \`${atLoad}\` does not exist yet and startup fails.`,
        );
      }
    },
  }),
});
