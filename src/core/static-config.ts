/**
 * Read `node-doctor.config.js` without running it.
 *
 * Importing the file would run whatever a pull request put in it, on the machine
 * that scans the pull request. A config is data, so its text is parsed and only
 * literal values are read: objects, arrays, strings, numbers, booleans, spreads and
 * `const`s of the same, `defineConfig({ … })`, `as const`, `module.exports = { … }`.
 * Anything computed has no answer here, and the caller says so.
 */

import type { AstNode } from "./types.ts";
import { parseSource } from "./parse.ts";

const MAX_STEPS = 50_000;

/** Thrown inside the reader when a value would need the file to run. */
class NotStatic extends Error {}

export const readStaticConfig = (filePath: string, sourceText: string): { config: unknown } | { computed: string } => {
  const parsed = parseSource(filePath, sourceText);
  const body = (parsed.program?.body as AstNode[] | undefined) ?? [];
  const constants = new Map<string, AstNode>();
  let exported: AstNode | null = null;
  for (const stmt of body) {
    if (stmt.type === "VariableDeclaration" && stmt.kind === "const") {
      for (const d of stmt.declarations as AstNode[]) if (d.id?.type === "Identifier" && d.init) constants.set(d.id.name, d.init);
    } else if (stmt.type === "ExportDefaultDeclaration") {
      exported = stmt.declaration as AstNode;
    } else if (stmt.type === "ExpressionStatement" && stmt.expression?.type === "AssignmentExpression") {
      const left = stmt.expression.left as AstNode;
      if (left.type === "MemberExpression" && left.object?.name === "module" && left.property?.name === "exports") exported = stmt.expression.right as AstNode;
    }
  }

  // Lists built from lists built from lists: nine lines can describe a billion entries.
  let steps = 0;
  const read = (n: AstNode | null | undefined, depth: number): unknown => {
    if (++steps > MAX_STEPS) throw new NotStatic("it is too large");
    if (!n || depth > 20) throw new NotStatic("it has no value that can be read");
    const next = (x: AstNode | null | undefined): unknown => read(x, depth + 1);
    switch (n.type) {
      case "Literal":
        if (n.regex) break;
        return n.value;
      case "TemplateLiteral":
        if ((n.expressions as AstNode[]).length === 0) return (n.quasis as AstNode[])[0]?.value?.cooked;
        break;
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
        return next(n.expression);
      case "Identifier":
        if (n.name === "undefined") return undefined;
        if (constants.has(n.name)) return next(constants.get(n.name));
        break;
      case "CallExpression":
        if (n.callee?.name === "defineConfig" && (n.arguments as AstNode[]).length === 1) return next((n.arguments as AstNode[])[0]);
        break;
      case "ArrayExpression":
        return (n.elements as (AstNode | null)[]).flatMap((e) => {
          if (e?.type !== "SpreadElement") return [next(e)];
          const items = next(e.argument);
          if (!Array.isArray(items)) throw new NotStatic("it spreads something that is not a list");
          return items;
        });
      case "ObjectExpression": {
        // No prototype, so a key named `__proto__` is only a key.
        const out: Record<string, unknown> = Object.create(null);
        for (const p of n.properties as AstNode[]) {
          if (p.type === "SpreadElement") {
            Object.assign(out, next(p.argument));
            continue;
          }
          const key = p.computed || p.kind !== "init" || p.method ? undefined : (p.key?.name ?? p.key?.value);
          if (key === undefined) throw new NotStatic("it has a computed key or a method");
          out[String(key)] = next(p.value);
        }
        return out;
      }
    }
    throw new NotStatic(`\`${sourceText.slice(n.start, n.end).replace(/\s+/g, " ").slice(0, 60)}\` is computed`);
  };

  if (parsed.errors?.length) return { computed: "it has a syntax error" };
  if (!exported) return { computed: "it has no default export" };
  try {
    return { config: read(exported, 0) };
  } catch (error) {
    if (error instanceof NotStatic) return { computed: error.message };
    throw error;
  }
};
