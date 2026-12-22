/**
 * Text that is settled when the program is written. Two questions, because rules
 * need different proofs:
 *
 *  - `fixedText`: WHICH string is this? (`"a" + "b"`, a template over constants).
 *    A signing key that has an answer is a key anyone can read in the source.
 *  - `cannotCarryInput`: could anyone else have CHOSEN this value? A number, a
 *    process id and a path built from `__dirname` have no fixed text, and still
 *    nobody can put `; rm -rf /` in them.
 *
 * Only `const` is followed: a `let` may hold something else by the time it is read.
 */

import type { AstNode, TaintLookup } from "./types.ts";
import type { ScopeResolver } from "./scope.ts";
import { constInitializer } from "./scope.ts";
import { getMethodName, getReceiverName, getStaticStringValue, looksCallerControlled, staticMemberPath, unwrapChain } from "./ast.ts";
import { findDescendant } from "./walk.ts";

const MAX_DEPTH = 8;

/** The exact string this expression always evaluates to, or null. */
export const fixedText = (node: AstNode | null | undefined, scope: ScopeResolver, depth = 0): string | null => {
  const n = unwrapChain(node);
  if (!n || depth > MAX_DEPTH) return null;
  const literal = getStaticStringValue(n);
  if (literal !== null) return literal;
  if (n.type === "BinaryExpression" && n.operator === "+") {
    const left = fixedText(n.left, scope, depth + 1);
    const right = left === null ? null : fixedText(n.right, scope, depth + 1);
    return right === null ? null : `${left}${right}`;
  }
  if (n.type === "TemplateLiteral") {
    let text = "";
    for (let i = 0; i < n.quasis.length; i++) {
      text += n.quasis[i].value.cooked ?? "";
      if (i >= n.expressions.length) continue;
      const part = fixedText(n.expressions[i], scope, depth + 1);
      if (part === null) return null;
      text += part;
    }
    return text;
  }
  if (n.type === "Identifier") return fixedText(constInitializer(scope.resolveIdentifier(n)), scope, depth + 1);
  return null;
};

/** The array a `for (const x of …)` binding walks, or null for any other binding. */
const iteratedArray = (decl: AstNode | undefined): AstNode | null => {
  const declarator = decl?.type === "VariableDeclarator" ? decl : decl?.parent;
  if (declarator?.type !== "VariableDeclarator" || (decl !== declarator && declarator.id !== decl)) return null;
  if (declarator.id?.type !== "Identifier") return null;
  const loop = declarator.parent?.parent;
  return loop?.type === "ForOfStatement" && loop.left === declarator.parent ? (loop.right as AstNode) : null;
};

const GROWS = new Set(["push", "unshift", "splice", "fill"]);

/** Does anything add to, or overwrite an element of, the array called `name`? */
const isAddedTo = (name: string, program: AstNode): boolean =>
  findDescendant(program, (n) => {
    if (n.type === "CallExpression") return GROWS.has(getMethodName(n) ?? "") && getReceiverName(n) === name;
    if (n.type !== "AssignmentExpression" || n.left?.type !== "MemberExpression") return false;
    return n.left.object?.type === "Identifier" && n.left.object.name === name;
  }) !== null;

const PATH_BUILDERS = new Set(["path.join", "path.resolve", "path.dirname", "path.normalize"]);

/** A commit hash: hex, whatever the repository holds. A branch name is not. */
const COMMIT_HASH_COMMAND = /^git rev-parse (?:--short(?:=\d+)? )?HEAD$/;
const TEXT_CLEANUP = new Set(["toString", "trim"]);

export interface FixedContext {
  scope: ScopeResolver;
  program: AstNode;
  taintedBindings: TaintLookup;
}

/** Is it proven that nobody outside this program chose this value? */
export const cannotCarryInput = (node: AstNode | null | undefined, ctx: FixedContext, depth = 0): boolean => {
  const n = unwrapChain(node);
  if (!n || depth > MAX_DEPTH) return false;
  const recurse = (child: AstNode | null | undefined): boolean => cannotCarryInput(child, ctx, depth + 1);
  switch (n.type) {
    case "Literal":
      return true;
    case "TemplateLiteral":
      return (n.expressions as AstNode[]).every(recurse);
    case "BinaryExpression":
      return n.operator === "+" && recurse(n.left) && recurse(n.right);
    case "ConditionalExpression":
      return recurse(n.consequent) && recurse(n.alternate);
    case "MemberExpression":
      // `child.pid` is a number the operating system assigned; `req.body.pid` is not.
      return !n.computed && n.property?.name === "pid" && !looksCallerControlled(n, ctx.taintedBindings);
    case "CallExpression": {
      if (PATH_BUILDERS.has(staticMemberPath(n.callee) ?? "")) return (n.arguments as AstNode[]).every(recurse);
      const method = getMethodName(n);
      if (TEXT_CLEANUP.has(method ?? "") && n.callee?.type === "MemberExpression") return recurse(n.callee.object);
      return method === "execSync" && COMMIT_HASH_COMMAND.test(getStaticStringValue(n.arguments[0]) ?? "");
    }
    case "Identifier": {
      const binding = ctx.scope.resolveIdentifier(n);
      if (!binding) return n.name === "__dirname" || n.name === "__filename";
      const init = constInitializer(binding);
      if (init) return recurse(init);
      if (binding.kind !== "const") return false;
      const list = unwrapChain(iteratedArray(binding.declNode));
      const array = list?.type === "Identifier" ? unwrapChain(constInitializer(ctx.scope.resolveIdentifier(list))) : list;
      if (array?.type !== "ArrayExpression") return false;
      if (list!.type === "Identifier" && isAddedTo(String(list!.name), ctx.program)) return false;
      return (array.elements as (AstNode | null)[]).every((e) => recurse(e));
    }
    default:
      return false;
  }
};
