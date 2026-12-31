/** Which module does the function in this call come from? */

import type { AstNode } from "./types.ts";
import type { RequestDataContext } from "./request-data.ts";
import type { ScopeResolver } from "./scope.ts";
import { getMethodName, unwrapChain } from "./ast.ts";
import { constInitializer, destructuredMember } from "./scope.ts";
import { requiredPath } from "./value-resolver.ts";

/** The object at the start of `fs.promises.readFile`, or the call in `require("fs").promises`. */
const rootOf = (raw: AstNode | null | undefined): AstNode | null => {
  let n = unwrapChain(raw);
  while (n?.type === "MemberExpression") n = unwrapChain(n.object as AstNode);
  return n;
};

/**
 * `fs` for `fs.readFile()`, `readFile()` imported from it, and `require("fs").readFile()`.
 * Null when the name is not bound to an import: a parameter, a global, a local.
 */
export const calleeSource = (call: AstNode, ctx: Pick<RequestDataContext, "scope">): string | null => {
  const root = rootOf(call.callee as AstNode);
  if (root?.type !== "Identifier") return requiredPath(root);
  const binding = ctx.scope.resolveIdentifier(root);
  if (binding?.kind !== "import") return requiredPath(rootOf(binding?.initNode));
  const decl = binding.declNode;
  const spec = /^Import\w*Specifier$/.test(decl.type) ? decl : (decl.parent as AstNode | undefined);
  const source = spec?.parent?.source?.value;
  return typeof source === "string" ? source : null;
};

/** What an expression is called in the module it comes from, whatever this file calls it. */
export interface ImportedName {
  /** Without the `node:` prefix. */
  module: string;
  /** `exec`, `promises.readFile`; empty for the module itself and for its default export. */
  name: string;
  /** Wrapped in `promisify(…)`: the same function with the same arguments. */
  promisified: boolean;
}

const MAX_HOPS = 8;

const memberOf = (from: ImportedName | null, key: string | null): ImportedName | null => {
  if (!from || key === null) return null;
  // `(await import("x")).default` and an interop `.default` are the module again.
  if (key === "default" && from.name === "") return from;
  return { ...from, name: from.name === "" ? key : `${from.name}.${key}` };
};

/**
 * Follows a name to its import: `import { exec as run }`, `import * as cp` then `cp.exec`,
 * `const { exec: run } = require("child_process")`, `const run = cp.exec`, and
 * `const run = promisify(exec)`. Null for a local function, a parameter or a global, also
 * when it has the same name as an exported one.
 */
export const importedName = (node: AstNode | null | undefined, scope: ScopeResolver, hops = MAX_HOPS): ImportedName | null => {
  if (!node || hops === 0) return null;
  const next = (n: AstNode | null | undefined): ImportedName | null => importedName(n, scope, hops - 1);
  const wholeModule = (path: unknown): ImportedName | null =>
    typeof path === "string" ? { module: path.replace(/^node:/, ""), name: "", promisified: false } : null;
  switch (node.type) {
    case "Identifier": {
      const binding = scope.resolveIdentifier(node);
      if (binding?.kind === "import") {
        const spec = binding.declNode;
        const from = wholeModule(spec.parent?.source?.value);
        return spec.type === "ImportSpecifier" ? memberOf(from, spec.imported?.name ?? spec.imported?.value ?? null) : from;
      }
      const taken = destructuredMember(binding);
      return taken ? memberOf(next(taken.object), taken.key) : next(constInitializer(binding));
    }
    case "MemberExpression":
      return memberOf(next(node.object as AstNode), getMethodName(node));
    case "AwaitExpression":
      return next(node.argument as AstNode);
    case "ImportExpression":
      return wholeModule(node.source?.value);
    case "CallExpression": {
      const path = requiredPath(node);
      if (path !== null) return wholeModule(path);
      const wrapped = getMethodName(node) === "promisify" ? next((node.arguments as AstNode[])[0]) : null;
      return wrapped && { ...wrapped, promisified: true };
    }
    default:
      return null;
  }
};

/** The imported function that a call or `new` runs, under its original name. */
export const calleeImport = (call: AstNode, ctx: Pick<RequestDataContext, "scope">): ImportedName | null =>
  importedName(call.callee as AstNode, ctx.scope);
