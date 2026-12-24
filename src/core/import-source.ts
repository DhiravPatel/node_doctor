/** Which module does the function in this call come from? */

import type { AstNode } from "./types.ts";
import type { RequestDataContext } from "./request-data.ts";
import { unwrapChain } from "./ast.ts";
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
