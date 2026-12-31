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
  /** Some read may find another value than the initializer's. See `holdsOneValue`. */
  rewritten?: true;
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
  private readonly enclosingCache = new Map<AstNode, Scope>();

  constructor(program: AstNode) {
    this.moduleScope = { kind: "module", node: program, parent: null, bindings: new Map() };
    this.scopes.set(program, this.moduleScope);
    this.build(program);
  }

  private build(program: AstNode): void {
    /** Every name that is assigned after its declaration, where that happens. */
    const written: AstNode[] = [];
    const writes = (target: AstNode | null | undefined): void => {
      if (target?.type === "Identifier") written.push(target);
      else if (target?.type === "ObjectPattern" || target?.type === "ArrayPattern") {
        const names: [AstNode, string][] = [];
        patternNames(target, names);
        for (const [id] of names) written.push(id);
      }
    };
    const vars = new Map<string, Binding[]>();

    // Parents come before children, so by the time a binding is placed every scope
    // around it exists: one walk creates the scopes and fills them.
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

        switch (node.type) {
          case "VariableDeclaration": {
            const kind = node.kind as BindingKind;
            for (const decl of node.declarations as AstNode[]) {
              const names: [AstNode, string][] = [];
              patternNames(decl.id, names);
              const owner = this.enclosingScope(node);
              const target = kind === "var" ? ScopeResolver.hoistTarget(owner) : owner;
              for (const [declNode, name] of names) {
                const binding: Binding = { name, kind, declNode, initNode: decl.init ?? null, scopeKind: ScopeResolver.kindOf(target) };
                this.define(target, binding);
                if (kind !== "var") continue;
                // `var x = 1; … var x = 2;` is one variable, written twice.
                if (target.bindings.get(name) !== binding && (decl.init || /^For(?:Of|In)/.test(parent!.type))) written.push(declNode);
                const same = vars.get(name);
                if (same) same.push(binding);
                else vars.set(name, [binding]);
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
              // Declared twice: which one a caller gets depends on where it stands.
              const holder = target.bindings.get(node.id.name)!;
              if (holder.declNode !== node) holder.rewritten = true;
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
          case "AssignmentExpression":
            writes(node.left);
            break;
          case "UpdateExpression":
            writes(node.argument);
            break;
          case "ForOfStatement":
          case "ForInStatement":
            writes(node.left);
            break;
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

    for (const id of written) {
      const binding = this.getBinding(id.name, id);
      if (binding) binding.rewritten = true;
    }
    if (vars.size > 0) this.markVarsReadUnset(program, vars);
  }

  /**
   * A `var` exists before its line runs and outside its block, and is `undefined`
   * there: `if (a) { var found = true; } if (found) …`. A `const` cannot be read in
   * either place, so such a `var` does not stand for its initializer.
   */
  private markVarsReadUnset(program: AstNode, vars: ReadonlyMap<string, readonly Binding[]>): void {
    /** Where the declaration is certain to have run: its block, or the whole function. */
    const regions = new Map<Binding, AstNode>();
    for (const bindings of vars.values()) {
      for (const binding of bindings) {
        if (binding.rewritten || !binding.initNode) continue;
        let at = binding.declNode;
        while (at.type !== "VariableDeclaration") at = at.parent!;
        const holder = at.parent!;
        regions.set(binding, holder.type === "ExportNamedDeclaration" ? program : holder);
      }
    }
    if (regions.size === 0) return;
    walk(program, {
      enter: (node) => {
        if (node.type !== "Identifier" || !vars.has(node.name)) return;
        const parent = node.parent;
        if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) return;
        if (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand) return;
        const binding = this.getBinding(node.name, node);
        const region = binding ? regions.get(binding) : undefined;
        if (region && (node.start < binding!.declNode.start || node.end > region.end)) binding!.rewritten = true;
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
 * Does this name stand for its initializer wherever it is read? A `const` does. So does
 * a `let` or `var` that nothing writes after its declaration, which is how most older
 * code spells a constant. One that any function writes to later stays a variable.
 *
 * A rule for which such a `let` proves less than a `const` can compare `kind` itself.
 */
export const holdsOneValue = (binding: Binding | null | undefined): boolean =>
  binding?.kind === "const" || ((binding?.kind === "let" || binding?.kind === "var") && binding.rewritten !== true);

/**
 * The initializer of a plain `const name = …`, or of a `let` or `var` that keeps its
 * first value; otherwise null. A destructured or reassigned name has no single
 * expression that says what it holds.
 */
export const constInitializer = (binding: Binding | null | undefined): AstNode | null => {
  const decl = binding?.declNode;
  if (!binding?.initNode || !holdsOneValue(binding)) return null;
  return decl?.parent?.type === "VariableDeclarator" && decl.parent.id === decl ? binding.initNode : null;
};

/**
 * The function behind an argument: written in place, or declared in this file and passed
 * by its name. Null for an imported name, a parameter and a name that is written again.
 */
export const functionArgument = (arg: AstNode | null | undefined, scope: ScopeResolver): AstNode | null => {
  let fn: AstNode | null = arg ?? null;
  if (arg?.type === "Identifier") {
    const binding = scope.resolveIdentifier(arg);
    fn = binding?.kind === "function" && !binding.rewritten ? binding.initNode : constInitializer(binding);
  }
  return fn && FUNCTION_TYPES.has(fn.type) ? fn : null;
};

const MAX_NAME_HOPS = 4;

/**
 * The number written here, directly or through a name: `12`, or `ROUNDS` after
 * `const ROUNDS = 12`. `fixedText` answers the same question for strings.
 */
export const fixedNumber = (node: AstNode | null | undefined, scope: ScopeResolver, hops = MAX_NAME_HOPS): number | null => {
  if (node?.type === "Literal") return typeof node.value === "number" ? node.value : null;
  if (node?.type !== "Identifier" || hops === 0) return null;
  return fixedNumber(constInitializer(scope.resolveIdentifier(node)), scope, hops - 1);
};

/**
 * What a destructured name was taken from: `const { body: data } = req` gives `data` the
 * member `body` of `req`. Null for `...rest`, a nested pattern, an array and a computed key.
 */
export const destructuredMember = (binding: Binding | null | undefined): { object: AstNode; key: string } | null => {
  if (!binding?.initNode || !holdsOneValue(binding)) return null;
  const holder = binding.declNode.parent?.type === "AssignmentPattern" ? binding.declNode.parent : binding.declNode;
  const property = holder.parent;
  if (property?.type !== "Property" || property.computed || property.value !== holder) return null;
  const declarator = property.parent?.parent;
  if (declarator?.type !== "VariableDeclarator" || declarator.id !== property.parent) return null;
  const key = property.key?.name ?? property.key?.value;
  return typeof key === "string" ? { object: binding.initNode, key } : null;
};
