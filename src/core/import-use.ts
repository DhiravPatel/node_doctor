/**
 * How a module uses the names it imports, which decides whether an import can
 * hurt when the two modules depend on each other.
 *
 *   type — only in type positions. TypeScript erases the import, so there is no
 *          runtime edge at all, with or without the `type` keyword.
 *   call — only inside functions and instance fields, which run after loading.
 *   load — read while the module body runs: `class B extends A`, `static x = a`,
 *          `export const y = a + 1`. In a cycle, `a` may not exist yet.
 *
 * Verified under Node's ESM loader: a cycle whose imports are all "call" loads
 * from either end; a "load" use of a `const` or `class` throws a ReferenceError
 * when the other module is entered first.
 */

import type { AstNode } from "./types.ts";
import { isFunctionLike } from "./ast.ts";
import { childNodes } from "./walk.ts";

export type ImportUse = "type" | "call" | "load";

const RANK: Record<ImportUse, number> = { type: 0, call: 1, load: 2 };

/** Subtrees that TypeScript erases. An enum and a namespace are real code. */
const TYPE_ONLY = new Set([
  "TSTypeAnnotation",
  "TSTypeParameterInstantiation",
  "TSTypeParameterDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSClassImplements",
  "TSTypeReference",
  "TSTypeQuery",
]);

const hasDecorators = (n: AstNode | null | undefined): boolean => ((n?.decorators as AstNode[] | undefined)?.length ?? 0) > 0;

/**
 * With `emitDecoratorMetadata`, the types of a decorated class's constructor, and of
 * each decorated member, are emitted as values and read when the class is defined.
 * This is the classic circular-import crash of NestJS services, so those types count.
 * A method with no decorator of its own emits nothing.
 */
const emitsTypeMetadata = (member: AstNode): boolean =>
  hasDecorators(member) ||
  ((member.value?.params as AstNode[] | undefined) ?? []).some((p) => hasDecorators(p) || hasDecorators(p.parameter)) ||
  (member.kind === "constructor" && hasDecorators(member.parent?.parent as AstNode | undefined));

const MEMBERS = new Set(["MethodDefinition", "PropertyDefinition", "AccessorProperty"]);
const KEYED_MEMBERS = new Set([...MEMBERS, "TSAbstractMethodDefinition", "TSAbstractPropertyDefinition", "TSAbstractAccessorProperty"]);

/** A name that is a label here, not a read: `x.name`, `{ name: 1 }`, `name() {}`. */
const isLabel = (child: AstNode, parent: AstNode): boolean => {
  if (parent.computed) return false;
  if (parent.type === "MemberExpression") return parent.property === child;
  if (parent.type === "Property") return parent.key === child && !parent.shorthand;
  if (parent.type === "TSEnumMember") return parent.id === child;
  return KEYED_MEMBERS.has(parent.type) && parent.key === child;
};

interface Position {
  node: AstNode;
  erased: boolean;
  deferred: boolean;
  /** Inside a class member whose types are emitted as metadata. */
  metadata: boolean;
  /** `(function () { … })()`: called right where it is written. */
  called: boolean;
}

/** The project graph and the import-cycle rule ask the same question about each file. */
const answered = new WeakMap<AstNode, { names: string; uses: ReadonlyMap<string, ImportUse> }>();

/** Local name → its most demanding use. A name that is never mentioned is absent. */
export const importUses = (program: AstNode, names: ReadonlySet<string>): ReadonlyMap<string, ImportUse> => {
  const key = [...names].join();
  const known = answered.get(program);
  if (known?.names === key) return known.uses;
  const uses = findUses(program, names);
  answered.set(program, { names: key, uses });
  return uses;
};

const findUses = (program: AstNode, names: ReadonlySet<string>): Map<string, ImportUse> => {
  const uses = new Map<string, ImportUse>();
  if (names.size === 0) return uses;
  const record = (name: string, use: ImportUse): void => {
    const seen = uses.get(name);
    if (seen === undefined || RANK[use] > RANK[seen]) uses.set(name, use);
  };

  const stack: Position[] = [{ node: program, erased: false, deferred: false, metadata: false, called: false }];
  while (stack.length > 0) {
    const { node, erased, deferred, metadata, called } = stack.pop()!;
    if (node.type === "ImportDeclaration") continue;
    if ((node.type === "Identifier" || node.type === "JSXIdentifier") && names.has(node.name)) {
      // Metadata is read when the class is defined, whatever surrounds the type.
      record(node.name, erased ? (metadata ? "load" : "type") : deferred ? "call" : "load");
    }

    const inMetadata = MEMBERS.has(node.type) ? emitsTypeMetadata(node) : metadata;
    const typeOnly =
      erased || TYPE_ONLY.has(node.type) || (node.type === "ExportNamedDeclaration" && node.exportKind === "type") || (node.type === "ExportSpecifier" && node.exportKind === "type");
    const isFunction = isFunctionLike(node);
    const isInstanceField = (node.type === "PropertyDefinition" || node.type === "AccessorProperty") && !node.static;

    for (const child of childNodes(node)) {
      if (isLabel(child, node)) continue;
      // Decorators run when the class is defined, not when the member is used.
      // `export { A }` passes the binding on without reading it.
      const later = child.type !== "Decorator" && ((isFunction && !called) || (isInstanceField && node.value === child) || node.type === "ExportSpecifier");
      stack.push({
        node: child,
        // `x as T`: the parser hangs `T` on `x`.
        erased: typeOnly || (node.castTypes as AstNode[] | undefined)?.includes(child) === true,
        deferred: deferred || later,
        // A type written inside a method body is never emitted.
        metadata: inMetadata && !(isFunction && node.body === child),
        called: (node.type === "CallExpression" && node.callee === child) || (called && node.type === "ParenthesizedExpression"),
      });
    }
  }
  return uses;
};
