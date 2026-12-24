/**
 * A lightweight scope + binding resolver.
 *
 * It answers the two questions diagnostics actually ask: "where is this name bound?"
 * (so `no-unbounded-module-cache` can require *module* scope) and "what does
 * this name point at?" (alias resolution — `const db = new PrismaClient()`).
 *
 * `let`, `const` and `class` belong to their block (or `for` head, or `switch`);
 * `var` hoists to the enclosing function. They used to be hoisted alike, which
 * MERGED same-named variables from sibling blocks: the first `const url` in a
 * function answered for every other one, and a tainted `row` in one branch
 * tainted the `row` in the next.
 *
 * A function declared in a block is still hoisted to its function, which is what
 * sloppy-mode CommonJS does and what a caller outside the block relies on.
 */

import type { AstNode } from "./types.ts";
import { walk } from "./walk.ts";

export type BindingKind =
  | "var"
  | "let"
  | "const"
  | "function"
  | "class"
  | "param"
  | "import";

export interface Binding {
  name: string;
  kind: BindingKind;
  /** The declarator/param/specifier node. */
  declNode: AstNode;
  /** The initializer expression, if any. */
  initNode: AstNode | null;
  scopeKind: "module" | "function";
}

interface Scope {
  kind: "module" | "function" | "catch" | "block";
  node: AstNode;
  parent: Scope | null;
  bindings: Map<string, Binding>;
}

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

// A `catch (e)` clause introduces its own block scope whose only binding is the
// caught parameter. Modelling it (rather than hoisting like `let`/`const`) is a
// *precision* fix, not a recall one: without it a `catch (id)` that shadows an
// outer `const id = …` resolves to the wrong, outer binding and every rule that
// asks "what does `id` point at?" is misled.
const BLOCK_TYPES = new Set([
  "BlockStatement",
  "StaticBlock",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
]);

/** A function's or catch clause's own body shares the scope that holds its parameters. */
const isBlockScope = (node: AstNode, parent: AstNode | null | undefined): boolean =>
  BLOCK_TYPES.has(node.type) &&
  !(node.type === "BlockStatement" && parent && (FUNCTION_TYPES.has(parent.type) || parent.type === "CatchClause"));

const isScopeNode = (node: AstNode): boolean =>
  node.type === "Program" ||
  node.type === "CatchClause" ||
  FUNCTION_TYPES.has(node.type) ||
  BLOCK_TYPES.has(node.type);

/** Collect the identifier names bound by a (possibly destructuring) pattern. */
const patternNames = (pattern: AstNode | null | undefined, out: [AstNode, string][]): void => {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier":
      out.push([pattern, pattern.name]);
      break;
    case "AssignmentPattern":
      patternNames(pattern.left, out);
      break;
    case "TSParameterProperty": // `constructor(private users: UserService)`
      patternNames(pattern.parameter, out);
      break;
    case "RestElement":
      patternNames(pattern.argument, out);
      break;
    case "ArrayPattern":
      for (const el of pattern.elements as (AstNode | null)[]) patternNames(el, out);
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties as AstNode[]) {
        if (prop.type === "RestElement") patternNames(prop.argument, out);
        else patternNames(prop.value, out);
      }
      break;
    default:
      break;
  }
};

export class ScopeResolver {
  readonly moduleScope: Scope;
  /** Map from a scope-owning node (Program/function) to its Scope. */
  private readonly scopes = new Map<AstNode, Scope>();
  /** node → its owning scope, memoized (see `enclosingScope`). */
  private readonly enclosingCache = new WeakMap<AstNode, Scope>();

  constructor(program: AstNode) {
    this.moduleScope = { kind: "module", node: program, parent: null, bindings: new Map() };
    this.scopes.set(program, this.moduleScope);
    this.build(program);
  }

  private build(program: AstNode): void {
    // Pass 1: create a Scope for every function, catch clause and block; wire parents.
    walk(program, {
      enter: (node, parent) => {
        const block = isBlockScope(node, parent);
        if (block || FUNCTION_TYPES.has(node.type) || node.type === "CatchClause") {
          const parentScope = this.enclosingScope(parent);
          this.scopes.set(node, {
            kind: block ? "block" : node.type === "CatchClause" ? "catch" : "function",
            node,
            parent: parentScope,
            bindings: new Map(),
          });
        }
      },
    });

    // Pass 2: place bindings in their owning scope.
    walk(program, {
      enter: (node) => {
        switch (node.type) {
          case "VariableDeclaration": {
            const kind = node.kind as BindingKind;
            for (const decl of node.declarations as AstNode[]) {
              const names: [AstNode, string][] = [];
              patternNames(decl.id, names);
              const owner = this.enclosingScope(node);
              const target = kind === "var" ? ScopeResolver.hoistTarget(owner) : owner;
              for (const [declNode, name] of names) {
                this.define(target, {
                  name,
                  kind,
                  declNode,
                  initNode: decl.init ?? null,
                  scopeKind: ScopeResolver.kindOf(target),
                });
              }
            }
            break;
          }
          case "FunctionDeclaration": {
            if (node.id?.type === "Identifier") {
              const target = ScopeResolver.hoistTarget(this.enclosingScope(node.parent));
              this.define(target, {
                name: node.id.name,
                kind: "function",
                declNode: node,
                initNode: node,
                scopeKind: ScopeResolver.kindOf(target),
              });
            }
            this.defineParams(node);
            break;
          }
          case "FunctionExpression":
          case "ArrowFunctionExpression":
            this.defineParams(node);
            break;
          case "CatchClause": {
            // `catch (param)` — bind the caught value in the catch's own scope so
            // it shadows any like-named outer binding. `catch {}` (no binding)
            // simply has an empty scope.
            const scope = this.scopes.get(node);
            if (scope && node.param) {
              const names: [AstNode, string][] = [];
              patternNames(node.param, names);
              for (const [declNode, name] of names) {
                this.define(scope, { name, kind: "param", declNode, initNode: null, scopeKind: "function" });
              }
            }
            break;
          }
          case "ClassDeclaration": {
            if (node.id?.type === "Identifier") {
              const target = this.enclosingScope(node.parent);
              this.define(target, {
                name: node.id.name,
                kind: "class",
                declNode: node,
                initNode: node,
                scopeKind: ScopeResolver.kindOf(target),
              });
            }
            break;
          }
          case "ImportDeclaration": {
            for (const spec of node.specifiers as AstNode[]) {
              if (spec.local?.type === "Identifier") {
                this.define(this.moduleScope, {
                  name: spec.local.name,
                  kind: "import",
                  declNode: spec,
                  initNode: node,
                  scopeKind: "module",
                });
              }
            }
            break;
          }
          default:
            break;
        }
      },
    });
  }

  private defineParams(fn: AstNode): void {
    const scope = this.scopes.get(fn);
    if (!scope) return;
    for (const param of (fn.params as AstNode[]) ?? []) {
      const names: [AstNode, string][] = [];
      patternNames(param, names);
      for (const [declNode, name] of names) {
        this.define(scope, { name, kind: "param", declNode, initNode: null, scopeKind: "function" });
      }
    }
  }

  private define(scope: Scope, binding: Binding): void {
    if (!scope.bindings.has(binding.name)) scope.bindings.set(binding.name, binding);
  }

  /** The function (or module) a `var` or function declaration hoists to. */
  private static hoistTarget(scope: Scope): Scope {
    let cur = scope;
    while (cur.parent && (cur.kind === "block" || cur.kind === "catch")) cur = cur.parent;
    return cur;
  }

  /**
   * A binding's `scopeKind` only distinguishes module from everything else. A
   * block outside any function runs once, when the module loads, so what it
   * declares counts as module state.
   */
  private static kindOf(scope: Scope): "module" | "function" {
    let cur = scope;
    while (cur.kind === "block" && cur.parent) cur = cur.parent;
    return cur.kind === "module" ? "module" : "function";
  }

  /**
   * The nearest scope that owns `node` (walking up through parents).
   *
   * Memoized: scope-keyed taint asks this for every identifier on every
   * fixpoint round, and the parent walk is O(depth) each time. The cache is
   * keyed by node identity and the parent chain never changes after
   * `attachParents`, so it can only save work, never change an answer.
   */
  private enclosingScope(node: AstNode | null | undefined): Scope {
    if (!node) return this.moduleScope;
    const cached = this.enclosingCache.get(node);
    if (cached) return cached;
    let cur: AstNode | null | undefined = node;
    const seen: AstNode[] = [];
    while (cur) {
      if (isScopeNode(cur)) {
        const scope = this.scopes.get(cur);
        if (scope) {
          for (const n of seen) this.enclosingCache.set(n, scope);
          this.enclosingCache.set(cur, scope);
          return scope;
        }
      }
      seen.push(cur);
      cur = cur.parent;
    }
    for (const n of seen) this.enclosingCache.set(n, this.moduleScope);
    return this.moduleScope;
  }

  /** Resolve `name` as seen from `fromNode`, walking the scope chain up. */
  getBinding(name: string, fromNode: AstNode): Binding | null {
    let scope: Scope | null = this.enclosingScope(fromNode);
    while (scope) {
      const found = scope.bindings.get(name);
      if (found) return found;
      scope = scope.parent;
    }
    return null;
  }

  /** Resolve an Identifier reference node to its binding. */
  resolveIdentifier(idNode: AstNode): Binding | null {
    if (!idNode || idNode.type !== "Identifier") return null;
    return this.getBinding(idNode.name, idNode);
  }

  /** Is `name`, as seen from `fromNode`, bound at module scope? */
  isModuleScoped(name: string, fromNode: AstNode): boolean {
    const binding = this.getBinding(name, fromNode);
    return !!binding && binding.scopeKind === "module";
  }
}

/** Build a scope resolver for a parsed program. */
export const resolveScopes = (program: AstNode): ScopeResolver => new ScopeResolver(program);

/**
 * The initializer of a plain `const name = …`, or null. A destructured or
 * reassignable binding has no single expression that says what it holds.
 */
export const constInitializer = (binding: Binding | null | undefined): AstNode | null => {
  const decl = binding?.declNode;
  if (binding?.kind !== "const" || !binding.initNode) return null;
  return decl?.parent?.type === "VariableDeclarator" && decl.parent.id === decl ? binding.initNode : null;
};
