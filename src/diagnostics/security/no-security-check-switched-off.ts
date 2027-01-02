import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext, Visitors } from "../../core/types.ts";
import { enclosingFunctionName, findEnclosingFunction, getMethodName, isFunctionLike } from "../../core/ast.ts";
import { unwrap } from "../../core/request-data.ts";
import { constInitializer } from "../../core/scope.ts";
import { isTestFile } from "../../core/test-file.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * A guard that looks active and never runs: a constant written in the same file lets
 * every request past it. Usually a check that was switched off "for now"; the routes
 * still list the middleware, so everyone who reads them believes it protects something.
 *
 * ❌ // const IS_PRODUCTION = process.env.NODE_ENV === "production";
 *    const IS_PRODUCTION = false;
 *    if (!IS_PRODUCTION) return next();          // always
 *    if (!ALLOWED_IPS.includes(ip)) return res.sendStatus(403);
 * ❌ if (true || isAllowed(ip)) return next();
 * ❌ if (ENFORCE && !allowed) return res.sendStatus(403);   // const ENFORCE = false
 * ✅ const IS_PRODUCTION = process.env.NODE_ENV === "production";
 *
 * What is lost must be a refusal: a 401, 403 or 429 answer, or an error of that name. A
 * constant that turns off a banner or a log line is a feature switch.
 *
 * DELIBERATE SILENCE
 *   - `if (true) …`, `if (!false) …` and code after a bare `return next()`:
 *     `no-constant-condition` and `no-unreachable-code` report those already.
 *   - An imported constant, and anything read from the environment: its value is not here.
 *   - A constant that leaves the check on: `const SKIP_AUTH = false; if (SKIP_AUTH) return next();`.
 *
 * Measured on 73 projects: 56 tests read a constant that is plain `true` or `false`, and
 * 51 have one written in them. One guards a refusal: an IP allowlist, in two copies of one
 * backend, mounted in front of every request.
 */

const REFUSING_STATUS = new Set([401, 403, 429]);
const REFUSING_NAME_RE = /^(?:(?:send_?)?(?:forbidden|unauthori[sz]ed|too_?many_?requests)(?:_?(?:error|exception|response))?)$/i;
const STATUS_SETTERS = new Set(["status", "sendStatus", "code", "writeHead", "abort", "abortIf", "json"]);

/** What a test always gives. `named` once a constant took part in it, rather than only `true` and `false`. */
interface Fixed {
  value: boolean;
  by: string | null;
  /** `true || check()`: another operand was meant to decide. */
  overrides: boolean;
}

const fixedTest = (raw: AstNode | null | undefined, ctx: DiagnosticContext, hops = 3): Fixed | null => {
  const n = unwrap(raw);
  if (!n) return null;
  if (n.type === "Literal") return typeof n.value === "boolean" ? { value: n.value, by: null, overrides: false } : null;
  if (n.type === "UnaryExpression" && n.operator === "!") {
    const inner = fixedTest(n.argument, ctx, hops);
    return inner && { ...inner, value: !inner.value };
  }
  if (n.type === "Identifier") {
    const inner = hops === 0 ? null : fixedTest(constInitializer(ctx.scope.resolveIdentifier(n)), ctx, hops - 1);
    return inner && { ...inner, by: n.name };
  }
  if (n.type !== "LogicalExpression" || n.operator === "??") return null;
  const left = fixedTest(n.left, ctx, hops);
  const right = fixedTest(n.right, ctx, hops);
  // One `true` settles an `||`, one `false` an `&&`; otherwise both sides have to be known.
  const decides = n.operator === "||";
  const settled = [left, right].find((side) => side?.value === decides);
  if (settled) return { ...settled, overrides: true };
  return left && right ? { ...left, by: left.by ?? right.by } : null;
};

const isRefusal = (n: AstNode): boolean => {
  if (n.type === "AssignmentExpression") return getMethodName(n.left) === "statusCode" && REFUSING_STATUS.has(n.right?.value);
  if (n.type !== "CallExpression" && n.type !== "NewExpression") return false;
  const name = getMethodName(n) ?? "";
  if (REFUSING_NAME_RE.test(name)) return true;
  const args = n.arguments as AstNode[];
  if (STATUS_SETTERS.has(name) || /(?:Error|Exception)$/.test(name)) {
    if (args.some((a) => a.type === "Literal" && REFUSING_STATUS.has(a.value))) return true;
    return args.some((a) => a.type === "ObjectExpression" && (a.properties as AstNode[]).some((p) => /^status(?:Code)?$/.test(p.key?.name ?? "") && REFUSING_STATUS.has(p.value?.value)));
  }
  return false;
};

const refuses = (n: AstNode): boolean => isRefusal(n) || findDescendant(n, isRefusal, isFunctionLike) !== null;

/** `return next()`, `return true`, or `next(); return;`: the request goes on. */
const letsThrough = (branch: AstNode): boolean => {
  const statements: AstNode[] = branch.type === "BlockStatement" ? branch.body : [branch];
  const last = statements.at(-1);
  if (last?.type !== "ReturnStatement") return false;
  const isNext = (raw: AstNode | null | undefined): boolean => {
    const call = unwrap(raw);
    return call?.type === "CallExpression" && getMethodName(call) === "next" && call.arguments.length === 0;
  };
  const answer = unwrap(last.argument);
  if (isNext(answer) || (answer?.type === "Literal" && answer.value === true)) return true;
  return !answer && statements.some((s) => s.type === "ExpressionStatement" && isNext(s.expression));
};

export const noSecurityCheckSwitchedOff = defineDiagnostic({
  id: "no-security-check-switched-off",
  title: "Security check is switched off by a constant",
  severity: "warn",
  category: "Security",
  scope: "file",
  tags: ["auth", "control-flow"],
  confidence: "high",
  recommendation:
    "Take the switch from the environment again (`process.env.NODE_ENV === \"production\"`), and test the check before it goes live: the list may be out of date. If the check is no longer wanted, delete it and take it off the routes, so that nobody counts on it.",
  create: (ctx): Visitors => {
    if (isTestFile(ctx.program, ctx.normalizedFilePath)) return {};
    return {
      IfStatement: (node) => {
        const fixed = fixedTest(node.test, ctx);
        if (!fixed || (!fixed.by && !fixed.overrides)) return;
        const fn = findEnclosingFunction(node);
        const list = (node.parent as AstNode | undefined)?.body;
        if (!fn || !Array.isArray(list)) return;

        const skipsRest = fixed.value && letsThrough(node.consequent) && !refuses(node.consequent) && (list as AstNode[]).slice(list.indexOf(node) + 1).some(refuses);
        const neverRefuses = !fixed.value && refuses(node.consequent);
        if (!skipsRest && !neverRefuses) return;
        const inFunction = enclosingFunctionName(fn);
        const cause = fixed.by ? `\`${fixed.by}\` is a fixed value in this file` : `\`${fixed.value}\` is written into the test`;
        ctx.report(
          node.test,
          skipsRest
            ? `This security check never runs: ${cause}, so ${inFunction ? `\`${inFunction}\`` : "this function"} always lets the request through here and the refusal below it is dead code.`
            : `This request is never refused: ${cause}, so the test is always false.`,
        );
      },
    };
  },
});
