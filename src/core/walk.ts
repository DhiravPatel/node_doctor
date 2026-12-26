/**
 * ESTree traversal with parent-link attachment and enter/`:exit` dispatch.
 *
 * The walker is generic: it discovers child nodes structurally (any
 * array-of-nodes or node-valued property) so it never needs a hand-written
 * visitor-keys table and stays correct as the parser's node set grows.
 */

import type { AstNode } from "./types.ts";

const isNode = (value: unknown): value is AstNode =>
  value !== null && typeof value === "object" && typeof (value as AstNode).type === "string";

/**
 * The direct child AST nodes of `node`, in property order. Every rule comes through
 * here many times per file, so it fills a plain array instead of being a generator.
 */
export const childNodes = (node: AstNode): AstNode[] => {
  const out: AstNode[] = [];
  for (const key in node) {
    const value = node[key];
    // Most properties are strings and offsets, so the type is asked before the name.
    // `parent` is our own back-link, the one key that holds a node but no child.
    if (typeof value !== "object" || value === null || key === "parent") continue;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) if (isNode(value[i])) out.push(value[i]);
    } else if (typeof value.type === "string") {
      out.push(value);
    }
  }
  return out;
};

/**
 * Attach `parent` back-links to every node under `root` (root.parent = null).
 * Idempotent. Runs before taint and diagnostic execution.
 */
export const attachParents = (root: AstNode): void => {
  root.parent = null;
  if (root.type === "Program") {
    nodesOfProgram(root); // listing them links them, and the list is wanted next
    return;
  }
  const stack: AstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    for (const child of childNodes(node)) {
      child.parent = node;
      stack.push(child);
    }
  }
};

/**
 * Every node of one file, in the order `walk` enters them. Dozens of rules each go
 * through the whole file in turn, so the list is made once and read again. Only the
 * latest file is kept: files are analyzed one after the other, and a list per file
 * would hold the whole project in memory twice.
 */
let listedProgram: AstNode | null = null;
let listedNodes: readonly AstNode[] = [];

const nodesOfProgram = (program: AstNode): readonly AstNode[] => {
  if (program === listedProgram) return listedNodes;
  const nodes: AstNode[] = [];
  walkTree(program, { enter: (node) => nodes.push(node) });
  listedProgram = program;
  listedNodes = nodes;
  return nodes;
};

export interface WalkVisitor {
  enter?: (node: AstNode, parent: AstNode | null) => void;
  exit?: (node: AstNode, parent: AstNode | null) => void;
}

/**
 * Depth-first traversal dispatching `enter` (pre-order) and `exit` (post-order),
 * attaching parent links as it goes. The recursion is an explicit array stack so
 * deeply nested inputs cannot blow the native call stack.
 */
export const walk = (root: AstNode, visitor: WalkVisitor): void => {
  if (root.type !== "Program" || visitor.exit || !visitor.enter) {
    walkTree(root, visitor);
    return;
  }
  const enter = visitor.enter;
  for (const node of nodesOfProgram(root)) enter(node, node === root ? null : node.parent!);
};

const walkTree = (root: AstNode, visitor: WalkVisitor): void => {
  const enter = visitor.enter;
  const exit = visitor.exit;
  // Nodes still to visit, last first, each beside its parent. With an `exit`, a node
  // goes back under its own children with `null` in front to say it was entered.
  const nodes: Array<AstNode | null> = [root];
  const parents: Array<AstNode | null> = [null];

  while (nodes.length > 0) {
    const node = nodes.pop()!;
    const parent = parents.pop()!;
    if (node === null) {
      exit!(nodes.pop()!, parent);
      continue;
    }
    // The root of a subtree keeps the parent it has: clearing it would cut the
    // subtree off for everything that later climbs out of it.
    if (parent !== null ? node.parent !== parent : node.parent === undefined) node.parent = parent;
    if (enter) enter(node, parent);
    if (exit) {
      nodes.push(node, null);
      parents.push(parent);
    }
    const children = childNodes(node);
    for (let i = children.length - 1; i >= 0; i--) {
      nodes.push(children[i]!);
      parents.push(node);
    }
  }
};

/**
 * Find the first descendant of `node` for which `predicate` is true, without
 * descending into any subtree for which `skip` is true. The starting node is
 * not tested.
 */
export const findDescendant = (
  node: AstNode,
  predicate: (n: AstNode) => boolean,
  skip?: (n: AstNode) => boolean,
): AstNode | null => {
  const stack = childNodes(node);
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (predicate(current)) return current;
    if (skip && skip(current)) continue; // prune subtree, keep siblings
    for (const child of childNodes(current)) stack.push(child);
  }
  return null;
};

/**
 * Collect every descendant (and optionally the node itself) matching a
 * predicate, pruning `skip` subtrees. Pre-order, deterministic.
 */
export const collectDescendants = (
  node: AstNode,
  predicate: (n: AstNode) => boolean,
  skip?: (n: AstNode) => boolean,
  includeSelf = false,
): AstNode[] => {
  if (node.type === "Program" && !skip) {
    return nodesOfProgram(node).filter((n) => (n !== node || includeSelf) && predicate(n));
  }
  const out: AstNode[] = [];
  const visit = (n: AstNode): void => {
    if (predicate(n)) out.push(n);
    if (skip && skip(n)) return;
    for (const child of childNodes(n)) visit(child);
  };
  if (includeSelf && predicate(node)) out.push(node);
  for (const child of childNodes(node)) visit(child);
  return out;
};
