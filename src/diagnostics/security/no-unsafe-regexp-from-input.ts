import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getCalleeName, getMethodName, getStaticStringValue } from "../../core/ast.ts";
import { comesFromCaller } from "../../core/sql-text.ts";
import { constInitializer } from "../../core/scope.ts";

/**
 * `new RegExp(x)` (or `RegExp(x)`) whose pattern is caller-controlled. An
 * attacker who controls the source of a regular expression controls its grammar:
 * a crafted pattern like `(a+)+$` triggers catastrophic backtracking (ReDoS),
 * pinning the single event-loop thread, and an injected fragment can break out of
 * an intended sub-match.
 *
 * ❌ app.get("/find", (req, res) => { const re = new RegExp(req.query.q); ... });
 * ✅ const re = new RegExp("^[a-z0-9_]+$"); // fixed, literal pattern
 * ✅ const re = new RegExp(escapeRegExp(userInput)); // escaped, not raw
 * ✅ const field = await Fields.findById(req.body.id); new RegExp(field.pattern); // stored, not sent
 */
/** A function whose name says it escapes: `escapeRegExp`, `escapeStringRegexp`, `_.escapeRegExp`. */
const ESCAPE_NAME_RE = /escape|quotemeta/i;

/** `.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")` — the canonical inline escape. */
const isInlineEscape = (node: AstNode): boolean => {
  const method = getMethodName(node);
  if (method !== "replace" && method !== "replaceAll") return false;
  const [pattern, replacement] = (node.arguments as AstNode[]) ?? [];
  const source = pattern?.type === "Literal" ? (pattern.regex?.pattern as string | undefined) : undefined;
  if (source === undefined || !String(pattern!.regex?.flags ?? "").includes("g")) return false;
  const text = getStaticStringValue(replacement);
  if (text === "\\$&") return true;
  // `.replace(/([.*+?])/g, "\\$1")` escapes through a capture group. A pattern
  // that strips everything but word characters leaves no syntax to inject.
  if (text === "\\$1") return source.startsWith("(");
  return text === "" && /^\[\^[\w\s\\-]*\]\+?$/.test(source);
};

/** Methods that rearrange an already-escaped string without adding to it. */
const PRESERVING_METHODS = new Set(["trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "toString", "join"]);

/**
 * Can the caller inject regex SYNTAX through this expression? Every tainted part
 * must pass through an escape; a plain `const` is followed to its initializer.
 */
const carriesRawInput = (node: AstNode | null | undefined, ctx: DiagnosticContext, hops: number): boolean => {
  // A pattern stored with a form field is the server's, though the caller chose the form.
  if (!node || !comesFromCaller(node, ctx)) return false;
  const any = (nodes: AstNode[]): boolean => nodes.some((n) => carriesRawInput(n, ctx, hops));
  switch (node.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return any([node.expression]);
    case "TemplateLiteral":
      return any(node.expressions as AstNode[]);
    case "BinaryExpression":
    case "LogicalExpression":
      return any([node.left, node.right]);
    case "ConditionalExpression":
      return any([node.consequent, node.alternate]);
    case "CallExpression": {
      const name = getMethodName(node) ?? getCalleeName(node);
      if (name && ESCAPE_NAME_RE.test(name.split(".").pop()!)) return false;
      if (isInlineEscape(node)) return false;
      const receiver = node.callee?.type === "MemberExpression" ? (node.callee.object as AstNode) : null;
      if (receiver && name) {
        if (PRESERVING_METHODS.has(name)) return any([receiver]);
        // `words.map(escapeRegExp)` and `words.map((w) => escapeRegExp(w))`
        if (name === "map") {
          const mapper = (node.arguments as AstNode[])[0];
          if (mapper?.type === "Identifier" && ESCAPE_NAME_RE.test(mapper.name)) return false;
          if (mapper?.type === "ArrowFunctionExpression" && mapper.body?.type === "CallExpression") {
            const inner = getMethodName(mapper.body) ?? getCalleeName(mapper.body);
            if ((inner && ESCAPE_NAME_RE.test(inner.split(".").pop()!)) || isInlineEscape(mapper.body)) return false;
          }
        }
      }
      return true;
    }
    case "Identifier": {
      const init = hops > 0 ? constInitializer(ctx.scope.getBinding(node.name, node)) : null;
      return init ? carriesRawInput(init, ctx, hops - 1) : true;
    }
    default:
      return true;
  }
};

export const noUnsafeRegexpFromInput = defineDiagnostic({
  id: "no-unsafe-regexp-from-input",
  title: "RegExp constructed from caller input",
  severity: "warn",
  category: "Security",
  tags: ["injection", "event-loop"],
  recommendation:
    "Never build a RegExp from raw input. Escape the value with an escape-regexp helper before interpolating it, or match against a fixed pattern and treat input as data.",
  create: (ctx) => {
    const check = (node: AstNode): void => {
      if (getCalleeName(node) !== "RegExp") return;
      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0) return;
      // Precision gate: only caller-controlled sources. A static literal or an
      // internal (non-tainted) variable stays silent.
      if (!carriesRawInput(arg0, ctx, 3)) return;
      ctx.report(
        arg0,
        "RegExp pattern is built from caller-controlled input — this enables ReDoS (catastrophic backtracking) and pattern injection.",
      );
    };
    return {
      NewExpression: check,
      CallExpression: check,
    };
  },
});
