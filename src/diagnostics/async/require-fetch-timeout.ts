import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findEnclosingFunction, getCalleeName, getObjectProperty, getStaticStringValue } from "../../core/ast.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * An outbound `fetch` with no `signal` / timeout. Node's built-in `fetch` waits
 * five minutes for a server that accepts the socket and then never answers.
 * Measured on Node 22.21 against a TCP server that reads and never writes: the
 * call rejected after 301 s with `UND_ERR_HEADERS_TIMEOUT`, undici's default.
 * Each stalled call holds its request slot, its pooled connection, and whatever
 * the caller is waiting on for that long, so one slow upstream backs up the pool.
 *
 * ❌ const res = await fetch("https://partner.api/sync");
 * ✅ const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
 *
 * Also silent for a root-relative URL (`fetch("/api/x")`): Node's `fetch` throws on
 * one, so the call can only ever run in a browser.
 *
 * Stays silent when a `signal` is present, or the options are spread/variable
 * (unanalyzable without types — we stay quiet rather than guess). Options spread
 * from a parameter are judged only when every caller is in this file.
 */
/** `"/api/users"` or `` `/api/users/${id}` `` — not the protocol-relative `//host`. */
const isRootRelative = (url: AstNode | undefined): boolean => {
  const text =
    url?.type === "TemplateLiteral"
      ? ((url.quasis as AstNode[])[0]?.value as { cooked?: string } | undefined)?.cooked
      : getStaticStringValue(url);
  return typeof text === "string" && /^\/(?!\/)./.test(text);
};

/** The variable, function or private member a function is reached through, unless other files can reach it. */
const fileLocalName = (fn: AstNode): string | null => {
  const holder = fn.type === "FunctionDeclaration" ? fn : (fn.parent as AstNode | undefined);
  if (holder?.type === "FunctionDeclaration" || holder?.type === "VariableDeclarator") {
    const statement = holder.type === "FunctionDeclaration" ? holder : (holder.parent as AstNode | undefined);
    return String(statement?.parent?.type).startsWith("Export") ? null : (holder.id?.name ?? null);
  }
  if (holder?.type !== "PropertyDefinition" && holder?.type !== "MethodDefinition") return null;
  return holder.accessibility === "private" || holder.key?.type === "PrivateIdentifier" ? (holder.key?.name ?? null) : null;
};

/**
 * `const request = (url, options) => fetch(url, { ...options })`, private to this
 * file, only ever called, in a file that never says `signal`: every caller is here
 * and none passes one. An exported wrapper has callers this rule cannot see.
 */
const callersPassNoSignal = (value: AstNode, ctx: DiagnosticContext): boolean => {
  const binding = value.type === "Identifier" ? ctx.scope.resolveIdentifier(value) : null;
  if (binding?.kind !== "param") return false;
  const fn = findEnclosingFunction(binding.declNode);
  const name = fn && fileLocalName(fn);
  if (!name || /\b(?:signal|timeout)\b/i.test(ctx.sourceText)) return false;
  return (
    findDescendant(ctx.program, (n) => {
      if ((n.type !== "Identifier" && n.type !== "PrivateIdentifier") || n.name !== name) return false;
      const parent = n.parent as AstNode;
      if (parent === fn || parent.id === n || parent.key === n) return parent.type === "Property"; // its declaration
      const callee = parent.type === "MemberExpression" && parent.property === n ? parent : n;
      return !(callee.parent?.type === "CallExpression" && callee.parent.callee === callee);
    }) === null
  );
};

/** Could these options, or anything spread into them, bring a `signal` along? */
const mayCarrySignal = (value: AstNode | null | undefined, ctx: DiagnosticContext): boolean => {
  if (!value) return false;
  if (value.type === "ObjectExpression") {
    return (
      !!(getObjectProperty(value, "signal") || getObjectProperty(value, "timeout")) ||
      (value.properties as AstNode[]).some((p) => p.type === "SpreadElement" && mayCarrySignal(p.argument, ctx))
    );
  }
  if (value.type === "ConditionalExpression") return mayCarrySignal(value.consequent, ctx) || mayCarrySignal(value.alternate, ctx);
  if (value.type === "LogicalExpression") return mayCarrySignal(value.right, ctx) || (value.operator !== "&&" && mayCarrySignal(value.left, ctx));
  return value.type !== "Literal" && !callersPassNoSignal(value, ctx);
};

export const requireFetchTimeout = defineDiagnostic({
  id: "require-fetch-timeout",
  title: "Outbound fetch without a timeout or abort signal",
  severity: "warn",
  category: "Reliability",
  tags: ["async", "network"],
  recommendation:
    "Pass an abort signal: `fetch(url, { signal: AbortSignal.timeout(5_000) })` (Node 18+). Without it a stalled upstream pins a request slot, then a connection, then the whole pool.",
  create: (ctx) => ({
    CallExpression: (node) => {
      // Only bare, global `fetch(...)` — not `client.fetch(...)`.
      if (getCalleeName(node) !== "fetch") return;

      if (isRootRelative((node.arguments as AstNode[])[0])) return;

      const opts = (node.arguments as AstNode[])[1];
      if (!opts) {
        ctx.report(
          node,
          "This `fetch` has no options and so no timeout. Node waits five minutes for a stalled upstream before it gives up, holding the request and its connection the whole time.",
        );
        return;
      }
      // Only reason about an object literal; variable options are opaque.
      if (opts.type !== "ObjectExpression") return;

      if (mayCarrySignal(opts, ctx)) return;

      ctx.report(
        node,
        "This `fetch` passes options but no `signal`. Node waits five minutes for a stalled upstream before it gives up, holding the request and its connection the whole time.",
      );
    },
  }),
});
