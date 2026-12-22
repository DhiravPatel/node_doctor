import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { containsOwnAwait, isFunctionLike, staticMemberPath } from "../../core/ast.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * An `async` function whose own body never `await`s. The `async` keyword then
 * only wraps the return value in an extra promise and misleads readers into
 * thinking the function does asynchronous work. To stay precise the diagnostic fires
 * ONLY when the body has statements, contains no `await`/`for await`, and every
 * `return` yields a plainly-synchronous value (literal/object/array/template) —
 * so a function that returns a call or an identifier (which may itself be a
 * promise it forwards) is never touched.
 *
 * ❌ async function currentUser(req) { const id = req.user.id; return { id }; }
 * ✅ function currentUser(req) { const id = req.user.id; return { id }; }
 * ✅ async function save(o) { await db.write(o); }             // awaits
 * ✅ async function fetchUser(id) { return db.user.find(id); }  // returns a call (may be a promise)
 *
 * Also silent where `async` is not the author's to drop: a callback, object
 * member or typed binding fills a signature someone else wrote (Next's
 * `async headers()`, an awaited `beforeEach`), a `"use server"` action must be
 * async, a function handed over by name (`return { closeFunction }`,
 * `onClick={handleNext}`) or exported to Next as a page or route fills one too, and
 * a body that throws would start throwing synchronously.
 *
 * Silent, too, under an explicit `Promise<T>` return type: the author declared a
 * promise-returning API, and dropping `async` would not compile without also
 * rewriting that contract and every caller's expectations.
 */

/** Return arguments that are plainly not a promise — safe to demand the async keyword go. */
const SYNC_RETURN_TYPES = new Set([
  "Literal",
  "ObjectExpression",
  "ArrayExpression",
  "TemplateLiteral",
]);

const hasDirective = (body: AstNode | null | undefined, text: string): boolean =>
  ((body?.body as AstNode[] | undefined) ?? []).some(
    (s) => s.type === "ExpressionStatement" && s.expression?.type === "Literal" && s.expression.value === text,
  );

/**
 * Host APIs that read the \`async\` keyword itself. Fastify treats a plugin with
 * no \`done\` callback as finished only when it is async, and VS Code awaits
 * \`activate(context)\`. Recognized by the host's own parameter type, or the
 * conventional \`fastify\` parameter name.
 */
const HOST_PARAMETER_TYPES = /^(?:FastifyInstance|ExtensionContext)$/;

const takesHostInstance = (fn: AstNode): boolean => {
  const first = ((fn.params as AstNode[]) ?? [])[0];
  if (first?.type !== "Identifier") return false;
  if (first.name === "fastify") return true;
  const type = first.typeAnnotation?.typeAnnotation as AstNode | undefined;
  const name = type?.type === "TSTypeReference" ? type.typeName : null;
  const last = name?.type === "TSQualifiedName" ? name.right : name;
  return last?.type === "Identifier" && HOST_PARAMETER_TYPES.test(String(last.name));
};

/** `(): Promise<void>`, `(): PromiseLike<T>` — a declared promise contract. */
const declaresPromiseReturn = (fn: AstNode): boolean => {
  const type = fn.returnType?.typeAnnotation as AstNode | undefined;
  if (type?.type !== "TSTypeReference") return false;
  const name = type.typeName as AstNode | undefined;
  return name?.type === "Identifier" && (name.name === "Promise" || name.name === "PromiseLike");
};

/** Is this function's signature dictated by whoever consumes it? */
const fillsForeignContract = (fn: AstNode): boolean => {
  if (takesHostInstance(fn)) return true;
  let node = fn;
  let parent = fn.parent as AstNode | null | undefined;
  while (parent && ["ParenthesizedExpression", "TSAsExpression", "TSSatisfiesExpression"].includes(parent.type)) {
    if (parent.type !== "ParenthesizedExpression") return true;
    node = parent;
    parent = parent.parent as AstNode | null | undefined;
  }
  if (!parent) return false;
  switch (parent.type) {
    case "CallExpression":
    case "NewExpression":
      return parent.callee !== node; // an argument, not an IIFE
    case "Property":
    case "JSXExpressionContainer":
      return true;
    case "VariableDeclarator":
      return !!parent.id?.typeAnnotation;
    case "PropertyDefinition":
    case "MethodDefinition": {
      if (parent.override || parent.typeAnnotation || ((parent.decorators as AstNode[] | undefined) ?? []).length > 0) return true;
      const cls = parent.parent?.parent as AstNode | undefined;
      return !!cls?.superClass || ((cls?.implements as AstNode[] | undefined) ?? []).length > 0;
    }
    default:
      return false;
  }
};

/** Functions Next.js calls and awaits by name. */
const NEXT_DATA_FUNCTIONS = /^(?:getServerSideProps|getStaticProps|getStaticPaths|getInitialProps|generateMetadata|generateStaticParams)$/;
const NEXT_ENTRY_PATH = /(?:^|\/)(?:pages|app)\/.*\.[jt]sx?$/;

/** The name this function is declared under, when it has one of its own. */
const declaredId = (fn: AstNode): AstNode | null => {
  if (fn.type === "FunctionDeclaration") return (fn.id as AstNode | null) ?? null;
  const parent = fn.parent as AstNode | undefined;
  return parent?.type === "VariableDeclarator" && parent.id?.type === "Identifier" ? (parent.id as AstNode) : null;
};

/** `module.exports = { fn }` publishes the function; it fills nobody's signature. */
const isOwnExports = (object: AstNode): boolean => {
  const parent = object.parent as AstNode | undefined;
  return parent?.type === "AssignmentExpression" && staticMemberPath(parent.left as AstNode) === "module.exports";
};

/** Is the function passed somewhere as a value, to be called by code we cannot see? */
const isHandedOver = (fn: AstNode, ctx: DiagnosticContext): boolean => {
  const id = declaredId(fn);
  if (!id) return false;
  const binding = ctx.scope.getBinding(String(id.name), id);
  return (
    findDescendant(ctx.program, (n) => {
      if (n.type !== "Identifier" || n === id || n.name !== id.name) return false;
      const parent = n.parent as AstNode | undefined;
      const handed =
        (parent?.type === "Property" && parent.value === n && parent.parent?.type === "ObjectExpression" && !isOwnExports(parent.parent)) ||
        parent?.type === "JSXExpressionContainer" ||
        ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && parent.callee !== n);
      return handed && ctx.scope.getBinding(String(n.name), n) === binding;
    }) !== null
  );
};

const isNextEntry = (fn: AstNode, ctx: DiagnosticContext): boolean => {
  if (NEXT_DATA_FUNCTIONS.test(String(declaredId(fn)?.name ?? ""))) return true;
  return fn.parent?.type === "ExportDefaultDeclaration" && NEXT_ENTRY_PATH.test(ctx.normalizedFilePath);
};

export const noDeadAsync = defineDiagnostic({
  id: "no-dead-async",
  title: "async function with no await",
  severity: "warn",
  category: "Maintainability",
  tags: ["async", "hygiene"],
  recommendation:
    "Drop the `async` keyword if the function never awaits. Keep it only when the body uses `await`/`for await` or genuinely returns a promise.",
  create: (ctx) => {
    const isServerActionModule = hasDirective(ctx.program, "use server");
    const check = (node: AstNode): void => {
      if (!node.async || node.generator || isServerActionModule) return;
      const body = node.body as AstNode | null;
      // Only block-bodied functions "have statements"; expression-bodied arrows return directly.
      if (!body || body.type !== "BlockStatement") return;
      const stmts = body.body as AstNode[];
      if (stmts.length === 0) return; // empty body — nothing to advise
      if (containsOwnAwait(node)) return;
      if (fillsForeignContract(node) || declaresPromiseReturn(node) || hasDirective(body, "use server")) return;
      if (findDescendant(body, (n) => n.type === "ThrowStatement", isFunctionLike) !== null) return;

      // If any own-body return could forward a promise, stay silent.
      const returns = collectDescendants(body, (n) => n.type === "ReturnStatement", isFunctionLike);
      for (const ret of returns) {
        const arg = ret.argument as AstNode | null;
        if (arg && !SYNC_RETURN_TYPES.has(arg.type)) return;
      }

      if (isNextEntry(node, ctx) || isHandedOver(node, ctx)) return;

      ctx.report(node, "`async` function never awaits — the keyword only wraps the result in an extra promise and misleads readers.");
    };

    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
    };
  },
});
