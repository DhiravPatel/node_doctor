/**
 * Does the code itself fix how many values this type has?
 *
 * A union of literals, an enum, `keyof typeof CONFIG` and `(typeof KEYS)[number]` do;
 * `string` does not, and neither does a branded string. The type is often declared in
 * another file, so names are followed through imports when the project can be read.
 *
 * Types are gone when the program runs. `request.input("kind") as Kind` is still
 * whatever the caller sent, so a type that request input is cast to counts as open.
 */

import type { ModuleFacts, ProjectGraph } from "./graph.ts";
import type { AstNode, TaintLookup } from "./types.ts";
import { looksCallerControlled } from "./ast.ts";
import { collectDescendants } from "./walk.ts";

/** Where a type is written. A rule's context and a module's facts both have it. */
export interface TypeFile {
  filePath: string;
  program: AstNode;
  sourceText: string;
  taintedBindings: TaintLookup;
}

/** Types whose values the code defines: constructors and DI tokens. */
const CODE_DEFINED = /^(?:Class|Constructor|Newable|Function|ServiceIdentifier|InjectionToken)$|Ctor$/;

/** `Exclude<Kind, "x">` has no more values than `Kind`. */
const NARROWING = /^(?:Exclude|Extract|NonNullable|Uppercase|Lowercase|Capitalize|Uncapitalize)$/;

const MAX_HOPS = 8;

/** The types in `x as T` and `x satisfies T`: the parser keeps them on `x`. */
const castTypesOf = (node: AstNode): AstNode[] => (node.castTypes as AstNode[] | undefined) ?? [];

interface Declared {
  node: AstNode;
  file: TypeFile;
}

/** The declaration a name stands for here, or the one its import leads to. */
export const declarationOf = (name: string, file: TypeFile, graph: ProjectGraph | null, hops = MAX_HOPS): Declared | null => {
  if (hops <= 0) return null;
  const follow = (source: unknown, imported: string): Declared | null => {
    const path = graph && typeof source === "string" ? graph.resolveImport(source, file.filePath) : null;
    const target = path === null ? undefined : graph!.modules.get(path);
    return target ? declarationOf(imported, target, graph, hops - 1) : null;
  };
  const stars: AstNode[] = [];
  for (const stmt of (file.program.body as AstNode[]) ?? []) {
    if (stmt.type === "ImportDeclaration" || (stmt.type === "ExportNamedDeclaration" && stmt.source)) {
      for (const spec of (stmt.specifiers as AstNode[]) ?? []) {
        const local = stmt.type === "ImportDeclaration" ? spec.local : spec.exported;
        const source = stmt.type === "ImportDeclaration" ? spec.imported : spec.local;
        if ((local?.name ?? local?.value) === name && source) return follow(stmt.source.value, String(source.name ?? source.value));
      }
      continue;
    }
    if (stmt.type === "ExportAllDeclaration") stars.push(stmt);
    const decl = stmt.type === "ExportNamedDeclaration" ? (stmt.declaration as AstNode | null) : stmt;
    if (decl?.type === "VariableDeclaration") {
      const own = (decl.declarations as AstNode[]).find((d) => d.id?.type === "Identifier" && d.id.name === name);
      if (own) return { node: own, file };
    } else if (decl?.id?.name === name) return { node: decl!, file };
  }
  for (const star of stars) {
    const found = follow(star.source?.value, name);
    if (found) return found;
  }
  return null;
};

/** `["a", "b"] as const`: the literal, or null when its type is only `string[]`. */
const constLiteral = (declarator: AstNode): AstNode | null => {
  const init = declarator.init as AstNode | null;
  return init && castTypesOf(init).some((type) => type.typeName?.name === "const") ? init : null;
};

const isLiteral = (n: AstNode | null | undefined): boolean => n?.type === "Literal" || (n?.type === "TemplateLiteral" && (n.expressions as AstNode[]).length === 0);

/** `(typeof KEYS)[number]`, `(typeof LABELS)[keyof typeof LABELS]`: an element of a constant. */
const isElementOfConstant = (type: AstNode, file: TypeFile, graph: ProjectGraph | null, hops: number): boolean => {
  let object = type.objectType as AstNode | undefined;
  while (object?.type === "TSParenthesizedType") object = object.typeAnnotation as AstNode;
  if (object?.type !== "TSTypeQuery" || object.exprName?.type !== "Identifier") return false;
  const found = declarationOf(object.exprName.name, file, graph, hops);
  const literal = found?.node.type === "VariableDeclarator" ? constLiteral(found.node) : null;
  if (literal?.type === "ArrayExpression") return (literal.elements as (AstNode | null)[]).every(isLiteral);
  return literal?.type === "ObjectExpression" && (literal.properties as AstNode[]).every((p) => p.type === "Property" && isLiteral(p.value));
};

/** `names` collects the type names the answer rests on. */
const isClosed = (type: AstNode | null | undefined, file: TypeFile, graph: ProjectGraph | null, names: Set<string>, hops: number): boolean => {
  if (!type || hops <= 0) return false;
  switch (type.type) {
    case "TSLiteralType":
    case "TSBooleanKeyword":
      return true;
    case "TSTypeOperator": // `keyof typeof CONFIG`, not `readonly string[]`
      return type.operator !== "readonly";
    case "TSParenthesizedType":
      return isClosed(type.typeAnnotation, file, graph, names, hops);
    case "TSUnionType":
    case "TSTemplateLiteralType":
      return (type.types as AstNode[]).every((t) => isClosed(t, file, graph, names, hops - 1));
    case "TSIndexedAccessType":
      return isElementOfConstant(type, file, graph, hops - 1);
    case "TSTypeReference": {
      const name = type.typeName?.type === "Identifier" ? String(type.typeName.name) : null;
      if (name === null) return false;
      if (CODE_DEFINED.test(name)) return true;
      if (NARROWING.test(name)) return isClosed((type.typeArguments?.params as AstNode[] | undefined)?.[0], file, graph, names, hops - 1);
      const found = declarationOf(name, file, graph, hops - 1);
      if (!found) return false;
      names.add(name);
      if (found.node.type === "TSEnumDeclaration") return true;
      return found.node.type === "TSTypeAliasDeclaration" && !found.node.typeParameters && isClosed(found.node.typeAnnotation, found.file, graph, names, hops - 1);
    }
    default:
      return false;
  }
};

/** `request.input("gateway") as Gateway`: the type says one thing and the caller may send another. */
const castsRequestTo = (names: ReadonlySet<string>, file: TypeFile): boolean => {
  const named = [...names].filter((name) => file.sourceText.includes(name));
  if (named.length === 0) return false;
  return (
    collectDescendants(
      file.program,
      (n) =>
        castTypesOf(n).some((type) => collectDescendants(type, (t) => t.type === "TSTypeReference" && names.has(t.typeName?.name), undefined, true).length > 0) &&
        looksCallerControlled(n, file.taintedBindings),
    ).length > 0
  );
};

/** Is this a type with a fixed set of values, which nobody claims for request input? */
export const isClosedType = (type: AstNode | null | undefined, file: TypeFile | ModuleFacts, graph: ProjectGraph | null): boolean => {
  const names = new Set<string>();
  if (!isClosed(type, file, graph, names, MAX_HOPS)) return false;
  return ![...(graph?.modules.values() ?? [file])].some((module) => castsRequestTo(names, module));
};
