import { defineDiagnostic } from "../../core/types.ts";
import { classifyFileContext } from "../../core/file-context.ts";
import type { AstNode, Visitors, DiagnosticContext } from "../../core/types.ts";
import { findAncestor, isFunctionLike } from "../../core/ast.ts";
import { collectDescendants } from "../../core/walk.ts";

/**
 * `throw` of a value that is provably NOT an `Error` instance — a string, a
 * number, a boolean, `null`/`undefined`, an object literal, an array, or a
 * template string.
 *
 * WHY THIS BITES IN PRODUCTION
 *   A thrown non-Error carries no `.stack`, so the log line that would have
 *   pointed at the failing frame is gone — you get `throw "boom"` and a bare
 *   "boom" with no trace. It also breaks the near-universal `catch (e) { if (e
 *   instanceof Error) … }` shape (the guard silently takes the wrong branch),
 *   and it serializes uselessly: an object literal logs as `[object Object]`
 *   and a string loses its type. The fix is always `throw new Error(...)` (or a
 *   subclass) so the stack and `instanceof` contract hold.
 *
 * PRECISION — sound toward silence (§3.4). We fire ONLY when we can prove the
 * thrown value is a non-Error:
 *   - a direct Literal / ObjectExpression / ArrayExpression / TemplateLiteral, or
 *   - a `const` identifier whose initializer is one of those (a `let`/`var`
 *     could be reassigned to an Error before the throw, so those stay silent).
 * Everything else is left alone: `throw new X(...)` (any NewExpression — Error
 * or an unknown class we assume is Error-like), `throw factory()` (a call may
 * return an Error), and `throw err` on an unresolved/caught identifier (it could
 * well be a real Error — a re-throw in a `catch` is exactly this shape).
 *
 * A worse one is told apart: `catch (e) { throw { error: ex }; }`. There is no `ex`, so
 * building the object fails, and a ReferenceError leaves in place of the real error.
 *
 * ❌ throw "user not found";                 // no stack, breaks instanceof Error
 * ❌ throw { code: "ENOENT", message: "…" }; // serializes as [object Object]
 * ✅ throw new Error("user not found");
 * ✅ catch (err) { throw err; }              // re-throw — left alone
 */

/** Node types that construct a plainly non-Error value inline. */
const NON_ERROR_LITERAL_TYPES = new Set([
  "Literal",
  "ObjectExpression",
  "ArrayExpression",
  "TemplateLiteral",
]);

/** Is this node a syntactic non-Error value (literal/object/array/template)? */
const isNonErrorLiteralNode = (node: AstNode | null | undefined): boolean =>
  !!node && NON_ERROR_LITERAL_TYPES.has(node.type);

/** A short human description of the thrown value, for the message. */
const describeThrown = (node: AstNode): string => {
  switch (node.type) {
    case "ObjectExpression":
      return "an object literal";
    case "ArrayExpression":
      return "an array literal";
    case "TemplateLiteral":
      return "a template string";
    case "Literal": {
      if (node.regex) return "a RegExp literal";
      if (node.value === null) return "null";
      if (typeof node.bigint === "string" || typeof node.value === "bigint") return "a BigInt";
      const kind = typeof node.value;
      if (kind === "string") return "a string";
      if (kind === "number") return "a number";
      if (kind === "boolean") return "a boolean";
      return "a non-Error value";
    }
    default:
      return "a non-Error value";
  }
};

/**
 * Resolve a thrown Identifier to a provably-non-Error initializer, or null.
 * Only `const` bindings are trusted: a reassignable binding may hold an Error by
 * the time the throw runs, so proving its initializer is a literal proves
 * nothing. A bare `undefined` (the global, no binding) is itself non-Error.
 */
const nonErrorInitFor = (arg: AstNode, ctx: DiagnosticContext): AstNode | null => {
  const binding = ctx.scope.getBinding(arg.name, arg);
  if (!binding) {
    // `throw undefined` — the global identifier, no local binding shadows it.
    return arg.name === "undefined" ? arg : null;
  }
  if (binding.kind !== "const") return null;
  const init = binding.initNode;
  return init && isNonErrorLiteralNode(init) ? init : null;
};

/** What people call a caught error. Other undeclared names may be globals of some page. */
const ERROR_NAME_RE = /^_?(?:e|ex|er|err|error|exception)$/;

/** In a `catch`, the name of an error this throw reads and nobody declared, or null. */
const undeclaredErrorIn = (thrown: AstNode, ctx: DiagnosticContext): { name: string; caught: string } | null => {
  const handler = findAncestor(thrown, (n) => n.type === "CatchClause" || isFunctionLike(n));
  if (handler?.type !== "CatchClause" || handler.param?.type !== "Identifier") return null;
  const caught = handler.param.name as string;
  const isRead = (n: AstNode): boolean => {
    if (n.type !== "Identifier" || n.name === caught || !ERROR_NAME_RE.test(n.name)) return false;
    const parent = n.parent;
    if (parent?.type === "MemberExpression" && parent.property === n && !parent.computed) return false;
    if (parent?.type === "Property" && parent.key === n && !parent.shorthand && !parent.computed) return false;
    return !ctx.scope.getBinding(n.name, n);
  };
  const name = collectDescendants(thrown, isRead, isFunctionLike, true)[0]?.name as string | undefined;
  if (name === undefined || isDeclaredSomewhere(name, ctx)) return null;
  return { name, caught };
};

/** An outer `catch (err)`, or an `err = …` that makes a global, gives the name a value. */
const isDeclaredSomewhere = (name: string, ctx: DiagnosticContext): boolean =>
  collectDescendants(
    ctx.program,
    (n) => n.type === "AssignmentExpression" && n.left?.type === "Identifier" && n.left.name === name,
  ).length > 0;

export const noThrowLiteral = defineDiagnostic({
  id: "no-throw-literal",
  title: "Thrown value is not an Error",
  severity: "warn",
  category: "Bugs",
  scope: "file",
  tags: ["error-handling"],
  defaultEnabled: true,
  confidence: "high",
  recommendation:
    "Throw an Error instance: `throw new Error(message)` (or a subclass). Only an Error carries a stack trace, satisfies `instanceof Error` handlers, and serializes to a readable message.",
  create: (ctx): Visitors => ({
    ThrowStatement: (node) => {
      // A test throws the odd value on purpose, to see what the code under test makes of it.
      if (classifyFileContext(ctx.normalizedFilePath, ctx.sourceText) === "test") return;
      const arg = node.argument as AstNode | null | undefined;
      if (!arg) return;

      const missing = undeclaredErrorIn(arg, ctx);
      if (missing) {
        ctx.report(
          arg,
          `There is no \`${missing.name}\` here: the caught error is called \`${missing.caught}\`. This line fails with "ReferenceError: ${missing.name} is not defined", and the real error is lost.`,
          { recommendation: `Read \`${missing.caught}\`, or throw it as it is.` },
        );
        return;
      }

      if (isNonErrorLiteralNode(arg)) {
        ctx.report(arg, `\`throw\` of ${describeThrown(arg)} — throw \`new Error(...)\` instead so the error carries a stack trace and passes \`instanceof Error\`.`);
        return;
      }

      // An identifier: report only when it provably resolves to a non-Error.
      // Unresolved names (including a caught `catch (err)` param, which this
      // scope model does not bind) stay silent — they may be real Errors.
      if (arg.type === "Identifier") {
        const init = nonErrorInitFor(arg, ctx);
        if (init) {
          ctx.report(arg, `\`throw\` of ${describeThrown(init)} value \`${arg.name}\` — throw \`new Error(...)\` instead so the error carries a stack trace and passes \`instanceof Error\`.`);
        }
        return;
      }

      // NewExpression, CallExpression, MemberExpression, etc. — could be an
      // Error (or Error-producing). Sound toward silence.
    },
  }),
});
