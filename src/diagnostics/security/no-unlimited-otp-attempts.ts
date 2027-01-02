import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext, Visitors } from "../../core/types.ts";
import { findEnclosingFunction, getMethodName, isFunctionLike, unwrapChain } from "../../core/ast.ts";
import { functionInFile, unwrap } from "../../core/request-data.ts";
import { constInitializer } from "../../core/scope.ts";
import type { Binding } from "../../core/scope.ts";
import { isTestFile } from "../../core/test-file.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * A one-time code is compared with the stored one, and a wrong answer changes nothing:
 * no counter, no lock, the code stays valid. Six digits are a million possibilities, and
 * a script goes on guessing for as long as the code lives, then asks for the next one.
 *
 * ❌ const row = await Otp.findOne({ phone });
 *    if (row.otp !== otp) return res.status(400).json({ message: "Invalid OTP" });
 * ✅ const row = await Otp.findOneAndUpdate({ phone, tries: { $lt: 5 } }, { $inc: { tries: 1 } });
 *    if (!row) return res.status(429).json({ message: "Ask for a new code" });
 *    if (row.otp !== otp) return res.status(400).json({ message: "Invalid OTP" });
 *
 * The finding says what this code does, not what stands in front of it: a gateway cannot
 * be seen from here. So everything that could be a limit keeps the rule silent:
 *   - any write, or any awaited call that is not a read or a validation, before the
 *     comparison or on the way out of a wrong answer;
 *   - a name with `attempts`, `tries`, `lock`, `failed`, `wrong` and the like in the
 *     function or in a caller in this file;
 *   - a name with `throttle` or `limiter` anywhere in the file, and a middleware of
 *     unknown purpose beside the handler.
 * A package such as `@adonisjs/limiter` in package.json is no such sign. One backend has
 * it, limits other routes with it, and leaves the public OTP route open.
 *
 * Only a stored record that this function reads itself: a TOTP library call
 * (`totp.verify(code)`) has no record, and its limit belongs with the login.
 *
 * Measured on 73 projects: 8 sites (6 without the copies of one backend), all read, none
 * with a limit on the function, its callers or its route. Two hand-written versions that
 * count wrong tries are silent: one locks the row, one locks the admin's account.
 */

/** `otp`, `otpHash`, `storedOtp`, `demo_verification_otp`, `otp_code`. */
const OTP_RE = /^(?:\w*_)?otp(?:_?(?:code|hash|value))?$|Otp(?:Code|Hash|Value)?$|^otp(?:Code|Hash|Value)$/;
const HASH_COMPARE = new Set(["compare", "compareSync", "verify", "timingSafeEqual", "safeCompare"]);
const EQUALITY = new Set(["===", "!==", "==", "!="]);
const READS = new Set(["findOne", "findById", "findByPk", "findFirst", "findUnique", "findOneBy", "select", "selectFrom", "first", "query", "execute", "get"]);
const WRITE_RE = /^(?:(?:find\w*And)?(?:update|delete|remove|replace|modify)\w*|save|insert\w*|create\w*|upsert\w*|destroy|incr\w*|decr\w*|set|setex|expire|del|increment|decrement|raw|run)$/i;
/** Awaited before the comparison, and no limit: reading and checking the input. */
const INPUT_RE = /^(?:json|text|body|formData|parse\w*|safeParse\w*|validate\w*)$/;
const COUNTS_RE = /^(?:attempts?|tries|retries|fail|failed|failures?|wrong|invalid_?count|lock|locked|lockout|blocked|banned|strikes?|claim|consume|limit_?exceeded)$/i;
const LIMITER_RE = /throttl|limiter|rate_?limit|brute/i;
const KNOWN_MIDDLEWARE_RE = /auth|valid|json|body|cors|async|wrap|catch/i;

const words = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").split(/[^A-Za-z0-9]+|_/);

const propertyName = (n: AstNode): string | null => (n.computed ? null : (n.property?.name as string | undefined) ?? null);

/** `String(row.otp || "").trim()` → `row.otp`, also through a constant. */
const core = (raw: AstNode | null | undefined, ctx: DiagnosticContext, hops = 4): AstNode | null => {
  const n = unwrap(raw);
  if (!n || hops === 0) return n;
  if (n.type === "LogicalExpression") return core(n.left, ctx, hops);
  if (n.type === "ConditionalExpression") return core(n.consequent, ctx, hops);
  if (n.type === "CallExpression") {
    const method = getMethodName(n);
    if (method === "String" || method === "Number" || method === "from") return core(n.arguments[0], ctx, hops);
    return method === "trim" || method === "toString" ? core(unwrapChain(n.callee)?.object, ctx, hops) : n;
  }
  if (n.type !== "Identifier") return n;
  const init = constInitializer(ctx.scope.resolveIdentifier(n));
  const behind = init ? core(init, ctx, hops - 1) : null;
  return behind?.type === "MemberExpression" ? behind : n;
};

/** The methods of `db.select().from(t).where(…)`, last first. */
const chainOf = (raw: AstNode): string[] => {
  const names: string[] = [];
  let n = unwrap(raw);
  while (n?.type === "CallExpression" || n?.type === "MemberExpression") {
    if (n.type === "CallExpression") names.push(getMethodName(n) ?? "");
    n = unwrap(n.type === "CallExpression" ? n.callee : n.object);
    if (n?.type === "MemberExpression") n = unwrap(n.object);
  }
  return names;
};

/** The awaited read behind `row` in `row.otp`, when this function made it. */
const readBehind = (stored: AstNode | null, fn: AstNode, ctx: DiagnosticContext): { record: Binding; read: AstNode } | null => {
  if (stored?.type !== "MemberExpression" || !OTP_RE.test(propertyName(stored) ?? "")) return null;
  const object = unwrap(stored.object);
  const record = object?.type === "Identifier" ? ctx.scope.resolveIdentifier(object) : null;
  const read = record?.initNode;
  if (!record || read?.type !== "AwaitExpression" || findEnclosingFunction(read) !== fn) return null;
  const chain = chainOf(read.argument);
  return chain.some((m) => READS.has(m)) && !chain.some((m) => WRITE_RE.test(m)) ? { record, read } : null;
};

const isGivenCode = (n: AstNode | null, record: Binding, ctx: DiagnosticContext): boolean => {
  if (n?.type === "Identifier") return OTP_RE.test(n.name);
  if (n?.type !== "MemberExpression" || !OTP_RE.test(propertyName(n) ?? "")) return false;
  const object = unwrap(n.object);
  return object?.type !== "Identifier" || ctx.scope.resolveIdentifier(object) !== record;
};

const isWork = (n: AstNode): boolean => n.type === "AwaitExpression" || (n.type === "CallExpression" && WRITE_RE.test(getMethodName(n) ?? ""));
const hasWork = (n: AstNode | null | undefined): boolean => !!n && (isWork(n) || findDescendant(n, isWork) !== null);

/** What the test around a comparison gives when the code is wrong. Null when that depends on more. */
const onWrongCode = (comparison: AstNode, test: AstNode, value: boolean): boolean | null => {
  let result = value;
  for (let at = comparison; at !== test; at = at.parent!) {
    const parent = at.parent;
    if (!parent) return null;
    if (parent.type === "UnaryExpression" && parent.operator === "!") result = !result;
    else if (parent.type === "LogicalExpression") {
      if (parent.operator !== (result ? "||" : "&&")) return null;
    } else if (!/^(?:AwaitExpression|ParenthesizedExpression|TS\w+Expression|ChainExpression)$/.test(parent.type)) return null;
  }
  return result;
};

const leaves = (branch: AstNode): boolean => {
  const last = branch.type === "BlockStatement" ? (branch.body as AstNode[]).at(-1) : branch;
  return last?.type === "ReturnStatement" || last?.type === "ThrowStatement";
};

/** Does a wrong code get its answer without anything being written down? */
const wrongCodeIsForgotten = (comparison: AstNode, fn: AstNode, ctx: DiagnosticContext): boolean => {
  const isMismatch = comparison.type === "BinaryExpression" && comparison.operator.startsWith("!");
  // `const valid = await compare(otp, row.otpHash); if (!valid) …`
  const holder = comparison.parent?.type === "AwaitExpression" ? comparison.parent : comparison;
  const binding = holder.parent?.type === "VariableDeclarator" && holder.parent.id?.type === "Identifier" ? ctx.scope.resolveIdentifier(holder.parent.id) : null;
  const uses = binding ? collectDescendants(fn, (n) => n.type === "Identifier" && n !== holder.parent!.id && n.name === binding.name && ctx.scope.resolveIdentifier(n) === binding) : [comparison];

  const inCatch = (n: AstNode): boolean => {
    for (let at = n.parent; at && at !== fn; at = at.parent) if (at.type === "CatchClause") return true;
    return false;
  };
  const workAfter = (end: number): boolean => findDescendant(fn, (n) => n.start >= end && isWork(n) && !inCatch(n)) !== null;

  for (const use of uses) {
    const branch = use.parent ? enclosingTest(use, fn) : null;
    if (!branch) continue;
    const taken = onWrongCode(use, branch.test, isMismatch);
    if (taken === null) return false;
    const path = (taken ? branch.consequent : branch.alternate) as AstNode | null;
    if (hasWork(path)) return false;
    // A thrown refusal may be counted where it is caught.
    if (path && findDescendant(path, (n) => n.type === "ThrowStatement") && findDescendant(fn, (n) => n.type === "CatchClause" && hasWork(n))) return false;
    return (path && leaves(path)) || !workAfter(branch.end);
  }
  return !workAfter(holder.end);
};

const enclosingTest = (n: AstNode, fn: AstNode): AstNode | null => {
  for (let at: AstNode = n; at.parent && at !== fn; at = at.parent) if (at.parent.type === "IfStatement") return at.parent.test === at ? at.parent : null;
  return null;
};

const counts = (fn: AstNode): boolean =>
  findDescendant(fn, (n) => n.type === "Identifier" && words(n.name).some((w) => COUNTS_RE.test(w))) !== null;

/** `app.post("/verify", otpGuard, handler)`: what `otpGuard` does is not known. */
const hasUnknownMiddleware = (fn: AstNode): boolean => {
  const call = fn.parent;
  if (call?.type !== "CallExpression" || !(call.arguments as AstNode[]).includes(fn)) return false;
  return (call.arguments as AstNode[]).some((a) => a !== fn && a.type !== "Literal" && !KNOWN_MIDDLEWARE_RE.test(getMethodName(a) ?? ""));
};

export const noUnlimitedOtpAttempts = defineDiagnostic({
  id: "no-unlimited-otp-attempts",
  title: "One-time code can be guessed without a limit",
  severity: "warn",
  category: "Security",
  scope: "file",
  tags: ["auth"],
  confidence: "medium",
  recommendation:
    "Count wrong answers on the stored record and refuse after about five, even if the next one is right. Count in the same statement that checks the limit, so that parallel requests cannot share one try: `findOneAndUpdate({ phone, tries: { $lt: 5 } }, { $inc: { tries: 1 } })`. Carry the count over when a new code is sent. A limit per IP address alone does not help, because guesses can come from many addresses.",
  create: (ctx): Visitors => {
    if (isTestFile(ctx.program, ctx.normalizedFilePath)) return {};
    let limited: boolean | null = null;
    const fileHasLimiter = (): boolean =>
      (limited ??=
        findDescendant(
          ctx.program,
          (n) => (n.type === "Identifier" && LIMITER_RE.test(n.name)) || (n.type === "ImportDeclaration" && LIMITER_RE.test(String(n.source?.value))),
        ) !== null);

    const check = (comparison: AstNode, sides: AstNode[]): void => {
      const fn = findEnclosingFunction(comparison);
      if (!fn || sides.length < 2) return;
      const [a, b] = sides.map((s) => core(s, ctx)) as [AstNode | null, AstNode | null];
      const found = readBehind(a, fn, ctx) ?? readBehind(b, fn, ctx);
      if (!found || !(isGivenCode(a, found.record, ctx) || isGivenCode(b, found.record, ctx))) return;

      const before = collectDescendants(fn, (n) => isWork(n) && n.end <= comparison.start && n !== found.read, isFunctionLike);
      const harmless = (n: AstNode): boolean => n.type === "AwaitExpression" && chainOf(n.argument).some((m) => READS.has(m) || INPUT_RE.test(m)) && !chainOf(n.argument).some((m) => WRITE_RE.test(m));
      if (!before.every(harmless) || !wrongCodeIsForgotten(comparison, fn, ctx)) return;
      if (counts(fn) || hasUnknownMiddleware(fn) || fileHasLimiter()) return;
      const callers = collectDescendants(ctx.program, (n) => n.type === "CallExpression" && functionInFile(n, ctx) === fn).map(findEnclosingFunction);
      if (callers.some((caller) => caller && counts(caller))) return;

      ctx.report(
        comparison,
        "A wrong one-time code is refused here, but nothing in this code counts it: the stored code stays valid, so a script can keep guessing until it hits the right one.",
      );
    };

    return {
      BinaryExpression: (node) => {
        if (EQUALITY.has(node.operator)) check(node, [node.left, node.right]);
      },
      CallExpression: (node) => {
        if (HASH_COMPARE.has(getMethodName(node) ?? "")) check(node, (node.arguments as AstNode[]).slice(0, 2));
      },
    };
  },
});
