import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { importUses } from "../../core/import-use.ts";

/**
 * A circular import between modules (A imports B, and B imports A directly or
 * transitively). What it costs depends on when the import is read, and the
 * message says which: read while the module loads (`class B extends A`), it throws
 * a `ReferenceError` under ESM, or is `undefined` under CommonJS, for one of the
 * two load orders. Read only inside functions, it loads fine today and breaks the
 * day someone adds a top-level use. An import used only as a type is erased.
 *
 * Anchored at the exact `import` statement that closes the cycle, in each file
 * that participates, so the fix is obvious: break one edge (extract the shared
 * piece into a third module, or switch to a type-only / lazy import).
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
        ctx.report(
          stmt.source ?? stmt,
          atLoad === undefined
            ? `Importing "${source}" closes an import cycle. It loads today because nothing it brings in is needed until later; the first base class or top-level constant built from it can fail, depending on which file loads first.`
            : `Importing "${source}" closes an import cycle, and \`${atLoad}\` is read while this module loads — if the other file is loaded first, \`${atLoad}\` does not exist yet and startup fails.`,
        );
      }
    },
  }),
});
