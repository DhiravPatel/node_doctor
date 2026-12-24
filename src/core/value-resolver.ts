/**
 * What does this expression name, across files? `KotService.save` → the static
 * method; `common.execQuery` → the function behind `exports.execQuery = …`.
 *
 * Followed: ES imports and re-exports, `require` (bound, destructured, inline or
 * inside a function), every usual way to fill `exports`, object literals, members
 * assigned later (`const X = {}; X.login = …`), static methods, methods of
 * `new Service()`, `this.helper()`, one class extending another, and a service that
 * is injected: `constructor(private users: UserService)` names its class, and so do
 * `this.users = users`, a typed field and `Container.get(UserService)`.
 *
 * Not followed: a value chosen at run time, a variable written more than once, or an
 * injected value typed as an interface. Those answer null, never a guess.
 */

import type { AstNode } from "./types.ts";
import type { ScopeResolver } from "./scope.ts";
import { isFunctionLike, unwrapChain } from "./ast.ts";
import { writesTo } from "./sql-text.ts";
import { childNodes } from "./walk.ts";

export interface ModuleValues {
  /** ES export name → the exported expression or declaration. */
  named: Map<string, AstNode>;
  /** `export { a as b } from "./x"` → where `b` really lives. */
  forwarded: Map<string, { source: string; imported: string }>;
  /** `export * from "./x"`. */
  stars: string[];
  /** `module.exports = …`. */
  whole: AstNode | null;
  /** `const X = {}; X.login = fn` → "X" → "login" → fn. */
  assigned: Map<string, Map<string, AstNode>>;
}

interface ResolvableModule {
  filePath: string;
  program: AstNode;
  scope: ScopeResolver;
  values: ModuleValues;
}

/** A function, class or object literal, or a whole module, with the file it is in. */
interface Value<M> {
  module: M;
  /** Null for the module itself. */
  node: AstNode | null;
  /** `new Service()` or `this`: instance methods, not static ones. */
  instance: boolean;
  /** The variable that held it, whose later assignments also count. */
  name: string | null;
}

const MAX_HOPS = 14;

/** typedi, tsyringe, inversify, AdonisJS (`app.container.make`) and NestJS (`moduleRef.get`). */
const CONTAINER_RE = /^(?:\w*container|moduleRef|injector)$/i;
const CONTAINER_METHODS = new Set(["get", "make", "resolve"]);

const memberName = (n: AstNode): string | null =>
  n.computed ? (typeof n.property?.value === "string" ? n.property.value : null) : (n.property?.name ?? null);

const keyOf = (p: AstNode): string | null => {
  if (p.computed) return null;
  const name = p.key?.name ?? p.key?.value;
  return name === undefined ? null : String(name);
};

const isModuleExports = (n: AstNode | null | undefined): boolean =>
  n?.type === "MemberExpression" && n.object?.type === "Identifier" && n.object.name === "module" && memberName(n) === "exports";

const isExportsObject = (n: AstNode | null | undefined): boolean => isModuleExports(n) || (n?.type === "Identifier" && n.name === "exports");

/** Collect what a module exports and what it adds to its own objects, from its top-level statements. */
export const collectModuleValues = (program: AstNode): ModuleValues => {
  const values: ModuleValues = { named: new Map(), forwarded: new Map(), stars: [], whole: null, assigned: new Map() };

  const assign = (left: AstNode, right: AstNode): void => {
    // `module.exports = exports = { … }`
    if (right.type === "AssignmentExpression") {
      assign(right.left, right.right);
      assign(left, right.right);
      return;
    }
    if (isExportsObject(left)) {
      values.whole = right;
      return;
    }
    if (left.type !== "MemberExpression") return;
    const name = memberName(left);
    if (name === null) return;
    if (isExportsObject(left.object)) values.named.set(name, right);
    else if (left.object?.type === "Identifier") {
      const members = values.assigned.get(left.object.name) ?? new Map<string, AstNode>();
      members.set(name, right);
      values.assigned.set(left.object.name, members);
    }
  };

  for (const stmt of (program.body as AstNode[]) ?? []) {
    if (stmt.type === "ExpressionStatement" && stmt.expression?.type === "AssignmentExpression" && stmt.expression.operator === "=") {
      assign(stmt.expression.left, stmt.expression.right);
    } else if (stmt.type === "ExportDefaultDeclaration") {
      values.named.set("default", stmt.declaration);
    } else if (stmt.type === "ExportAllDeclaration" && typeof stmt.source?.value === "string") {
      if (!stmt.exported) values.stars.push(stmt.source.value);
    } else if (stmt.type === "ExportNamedDeclaration") {
      const decl = stmt.declaration as AstNode | null;
      if (decl?.id?.type === "Identifier") values.named.set(decl.id.name, decl);
      for (const d of (decl?.declarations as AstNode[] | undefined) ?? []) if (d.id?.type === "Identifier" && d.init) values.named.set(d.id.name, d.init);
      for (const spec of (stmt.specifiers as AstNode[]) ?? []) {
        const exported = String(spec.exported?.name ?? spec.exported?.value);
        if (typeof stmt.source?.value === "string") values.forwarded.set(exported, { source: stmt.source.value, imported: String(spec.local?.name ?? spec.local?.value) });
        else if (spec.local) values.named.set(exported, spec.local);
      }
    }
  }
  return values;
};

/** The path in `require("./x")`. */
export const requiredPath = (raw: AstNode | null | undefined): string | null => {
  const n = unwrapChain(raw);
  if (n?.type !== "CallExpression" || n.callee?.type !== "Identifier" || n.callee.name !== "require") return null;
  const path = (n.arguments as AstNode[])[0]?.value;
  return typeof path === "string" ? path : null;
};

/** Every `require("…")` in a file, wherever it is written. */
export const requiredPaths = (program: AstNode): string[] => {
  const found = new Set<string>();
  const stack = [program];
  while (stack.length > 0) {
    const n = stack.pop()!;
    const path = requiredPath(n);
    if (path !== null) found.add(path);
    for (const child of childNodes(n)) stack.push(child);
  }
  return [...found].sort();
};

/** The class or object literal whose method contains `n`, as `this` sees it. */
const ownerOfThis = (n: AstNode): { node: AstNode; instance: boolean } | null => {
  for (let at = n.parent as AstNode | null | undefined, from = n; at; from = at, at = at.parent as AstNode | null | undefined) {
    if (at.type === "MethodDefinition" || at.type === "PropertyDefinition") {
      const owner = at.parent?.parent as AstNode | undefined;
      return owner && at.value === from ? { node: owner, instance: !at.static } : null;
    }
    if ((at.type === "FunctionExpression" || at.type === "FunctionDeclaration") && at.parent?.type !== "MethodDefinition") {
      // `{ save() { this.check() } }`; any other plain function has its own `this`.
      const prop = at.parent as AstNode | undefined;
      return prop?.type === "Property" && prop.value === at && prop.parent?.type === "ObjectExpression" ? { node: prop.parent, instance: false } : null;
    }
  }
  return null;
};

/** `Container.get(UserService)` → `UserService`. */
const requestedFromContainer = (call: AstNode): AstNode | null => {
  const callee = unwrapChain(call.callee as AstNode);
  if (callee?.type !== "MemberExpression" || !CONTAINER_METHODS.has(memberName(callee) ?? "")) return null;
  const on = unwrapChain(callee.object as AstNode);
  const name = on?.type === "MemberExpression" ? memberName(on) : on?.type === "Identifier" ? on.name : null;
  return name && CONTAINER_RE.test(name) ? ((call.arguments as AstNode[])[0] ?? null) : null;
};

const isClass = (n: AstNode | null | undefined): boolean => n?.type === "ClassDeclaration" || n?.type === "ClassExpression";

/** Every `this.x = …` in a class, by name. */
const fieldWrites = new WeakMap<AstNode, Map<string, AstNode[]>>();

const writesToField = (cls: AstNode, name: string): AstNode[] => {
  let writes = fieldWrites.get(cls);
  if (!writes) {
    fieldWrites.set(cls, (writes = new Map()));
    const stack = [cls.body as AstNode];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (n.type === "AssignmentExpression" && n.left?.type === "MemberExpression" && n.left.object?.type === "ThisExpression") {
        const field = memberName(n.left);
        const owner = ownerOfThis(n.left.object);
        if (field !== null && owner?.node === cls && owner.instance) writes.set(field, [...(writes.get(field) ?? []), n.right]);
      }
      for (const child of childNodes(n)) stack.push(child);
    }
  }
  return writes.get(name) ?? [];
};

/** `constructor(private users: UserService)` → the parameter that is also the field `users`. */
const parameterField = (cls: AstNode, name: string): AstNode | null => {
  const ctor = ((cls.body?.body as AstNode[]) ?? []).find((m) => m.type === "MethodDefinition" && m.kind === "constructor" && isFunctionLike(m.value));
  for (const p of (ctor?.value.params as AstNode[] | undefined) ?? []) {
    if (p.type !== "TSParameterProperty") continue;
    const id = p.parameter?.type === "AssignmentPattern" ? p.parameter.left : p.parameter;
    if (id?.name === name) return id;
  }
  return null;
};

export const createValueResolver = <M extends ResolvableModule>(resolveModule: (source: string, from: M) => M | null) => {
  const whole = (module: M): Value<M> => ({ module, node: null, instance: false, name: null });

  /** A name exported by a module. `default` on a CommonJS module is all of it. */
  const exported = (module: M, name: string, hops: number): Value<M> | null => {
    if (hops <= 0) return null;
    const { named, forwarded, stars, whole: all } = module.values;
    const own = named.get(name);
    if (own) return valueOf(own, module, hops - 1);
    const forward = forwarded.get(name);
    if (forward) {
      const target = resolveModule(forward.source, module);
      return target && (forward.imported === "*" ? whole(target) : exported(target, forward.imported, hops - 1));
    }
    if (all) {
      const value = valueOf(all, module, hops - 1);
      return name === "default" ? value : value && memberOf(value, name, hops - 1);
    }
    if (name === "default") return null;
    for (const source of stars) {
      const target = resolveModule(source, module);
      const found = target && exported(target, name, hops - 1);
      if (found) return found;
    }
    return null;
  };

  const memberOf = (value: Value<M>, name: string, hops: number): Value<M> | null => {
    if (hops <= 0) return null;
    const { module, node } = value;
    if (node === null) return exported(module, name, hops - 1);
    const later = value.name === null ? undefined : module.values.assigned.get(value.name)?.get(name);
    if (later) return valueOf(later, module, hops - 1);
    if (node.type === "ObjectExpression") {
      const prop = (node.properties as AstNode[]).find((p) => p.type === "Property" && keyOf(p) === name);
      return prop ? valueOf(prop.value, module, hops - 1) : null;
    }
    if (!isClass(node)) return null;
    const member = ((node.body?.body as AstNode[]) ?? []).find(
      (m) =>
        (m.type === "MethodDefinition" || m.type === "PropertyDefinition") &&
        m.kind !== "get" &&
        m.kind !== "set" &&
        m.value?.type !== "TSEmptyBodyFunctionExpression" && // an overload's signature
        !!m.static !== value.instance &&
        keyOf(m) === name,
    );
    if (member?.type === "MethodDefinition") return valueOf(member.value, module, hops - 1);
    const injected = value.instance && !member ? parameterField(node, name) : null;
    const writes = [...(member?.value ? [member.value as AstNode] : []), ...(value.instance ? writesToField(node, name) : [])].filter((w) => w.type !== "Literal");
    if (member || injected || writes.length > 0) {
      const only = writes.length === 1 && !injected ? valueOf(writes[0], module, hops - 1) : null;
      return only ?? instanceOfType(member ?? injected, module, hops - 1);
    }
    const parent = node.superClass ? valueOf(node.superClass, module, hops - 1) : null;
    return parent && memberOf({ ...parent, instance: value.instance }, name, hops - 1);
  };

  /** `users: UserService` → an instance of that class; an interface has no body to follow. */
  const instanceOfType = (declared: AstNode | null | undefined, module: M, hops: number): Value<M> | null => {
    const type = declared?.typeAnnotation?.typeAnnotation as AstNode | undefined;
    if (type?.type !== "TSTypeReference" || type.typeName?.type !== "Identifier") return null;
    return instanceOf(type.typeName, module, hops);
  };

  const instanceOf = (cls: AstNode, module: M, hops: number): Value<M> | null => {
    const value = valueOf(cls, module, hops - 1);
    return value && isClass(value.node) ? { ...value, instance: true, name: null } : null;
  };

  const valueOf = (raw: AstNode | null | undefined, module: M, hops: number = MAX_HOPS): Value<M> | null => {
    const n = unwrapChain(raw);
    if (!n || hops <= 0) return null;
    if (isFunctionLike(n) || n.type === "ObjectExpression" || n.type === "ClassDeclaration" || n.type === "ClassExpression") {
      return { module, node: n, instance: false, name: n.type === "ClassDeclaration" ? (n.id?.name ?? null) : null };
    }
    switch (n.type) {
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
        return valueOf(n.expression, module, hops);
      case "ThisExpression": {
        const owner = ownerOfThis(n);
        return owner && { module, node: owner.node, instance: owner.instance, name: null };
      }
      case "NewExpression":
        return instanceOf(n.callee, module, hops);
      case "AwaitExpression":
        return valueOf(n.argument, module, hops - 1);
      case "ImportExpression": {
        const target = typeof n.source?.value === "string" ? resolveModule(n.source.value, module) : null;
        return target && whole(target);
      }
      case "CallExpression": {
        const requested = requestedFromContainer(n);
        if (requested) return instanceOf(requested, module, hops);
        const path = requiredPath(n);
        const target = path === null ? null : resolveModule(path, module);
        if (!target) return null;
        // `require` gives `module.exports`; calling it needs the function itself.
        const all = target.values.whole ? valueOf(target.values.whole, target, hops - 1) : null;
        return all ?? whole(target);
      }
      case "MemberExpression": {
        if (isModuleExports(n)) return whole(module);
        const name = memberName(n);
        const object = name === null ? null : valueOf(n.object, module, hops - 1);
        return object && memberOf(object, name!, hops - 1);
      }
      case "Identifier": {
        const binding = module.scope.resolveIdentifier(n);
        if (!binding) return n.name === "exports" ? whole(module) : null;
        if (binding.kind === "import") return imported(binding.declNode, module, hops);
        const decl = binding.declNode;
        const typed = (): Value<M> | null => instanceOfType(decl, module, hops - 1);
        if (binding.kind === "param") return typed();
        const from = binding.initNode;
        if (!from) return typed();
        if (binding.kind !== "const" && writesTo(binding, module).length > 1) return typed();
        if (isFunctionLike(from) || /^Class/.test(from.type)) return { module, node: from, instance: false, name: binding.name };
        const holder = decl.parent as AstNode | undefined;
        if (holder?.type === "VariableDeclarator" && holder.id === decl) {
          const value = valueOf(from, module, hops - 1);
          if (!value) return typed();
          return { ...value, name: value.module === module && value.node === unwrapChain(from) ? binding.name : value.name };
        }
        // `const { save } = require("./x")`
        if (holder?.type === "Property" && holder.parent?.parent?.type === "VariableDeclarator") {
          const value = valueOf(from, module, hops - 1);
          const key = keyOf(holder);
          return value && key !== null ? memberOf(value, key, hops - 1) : null;
        }
        return null;
      }
      default:
        return null;
    }
  };

  const imported = (decl: AstNode, module: M, hops: number): Value<M> | null => {
    const spec = /^Import\w*Specifier$/.test(decl.type) ? decl : (decl.parent as AstNode | undefined);
    const source = spec?.parent?.source?.value;
    const target = typeof source === "string" ? resolveModule(source, module) : null;
    if (!spec || !target) return null;
    if (spec.type === "ImportNamespaceSpecifier") return whole(target);
    return exported(target, spec.type === "ImportDefaultSpecifier" ? "default" : String(spec.imported?.name ?? spec.imported?.value ?? spec.local?.name), hops - 1);
  };

  return {
    /** The function a call runs, and its module. */
    calledFunction: (call: AstNode, module: M): { fn: AstNode; module: M } | null => {
      const value = valueOf(call.callee as AstNode, module);
      return value?.node && isFunctionLike(value.node) ? { fn: value.node, module: value.module } : null;
    },
  };
};
