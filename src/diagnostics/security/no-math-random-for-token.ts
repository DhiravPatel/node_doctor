import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import type { Binding, ScopeResolver } from "../../core/scope.ts";
import { enclosingFunctionName, findEnclosingFunction, getCalleeName, getMethodName, isFunctionLike, isSecurityShaped, rootObjectName, securityValueName, unwrapChain } from "../../core/ast.ts";
import { walk } from "../../core/walk.ts";

/**
 * `Math.random()` used to produce a security value. `Math.random()` is a fast,
 * seedable, non-cryptographic PRNG: its output is predictable, so a token, OTP,
 * session id, or nonce built from it can be guessed or reproduced by an attacker.
 * Security material must come from a CSPRNG.
 *
 * ❌ const token = Math.random().toString(36).slice(2);
 * ❌ function generateOtp() { return Math.floor(Math.random() * 1e6); }
 * ✅ const token = crypto.randomBytes(32).toString("hex");
 * ✅ const jitter = Math.random() * 100;   // non-security randomness — silent
 *
 * Fires when: `Math.random()` flows into a security-shaped binding or sits inside
 * a security-shaped function. Stays silent for jitter/sampling/animation.
 *
 * The "is this security material?" question lives in `securityValueName`, shared
 * with `no-predictable-security-token` — a value one rule treats as a token must
 * not be invisible to the next.
 *
 * A name that says only `session` gets a second look, because it also labels things
 * that are not logins: Meta wants a caller-chosen `session_id` beside `batch_seq` to
 * group the parts of one upload, and a chat trigger wants one beside `chatInput`.
 * It goes silent only when EVERY use is of that kind (`isGroupingLabel`). A store, a
 * cookie, a header, a reply, a bare `return` or a function named after a session keeps
 * it reported, and so does a use that cannot be followed.
 */

const SESSION_RE = /session/gi;
/** A key beside the label that says it numbers the parts of an upload, or belongs to a chat message. */
const GROUPING_KEY_RE =
  /^(?:batch_?(?:seq|sequence|index|number|no)|(?:is_?)?last_?batch|total_?batches|chunk_?(?:seq|index|number|no)|seq(?:uence)?(?:_?(?:number|no|index))?|chat_?input)$/i;
/** Calls that keep a value or hand it to the caller, where a session id is a credential. */
const KEEPS_OR_REPLIES_RE = /^(?:set|setex|hset|put|insert|save|upsert|create|update|replace|cookie|header|setHeader)(?:$|[A-Z_])/;
const RESPONSE_RE = /^(?:res|response|reply|ctx)$/i;
const LOG_RE = /^(?:console|logger|log)$/i;
const MAX_FORWARDS = 3;

const keyName = (p: AstNode): string => String(p.key?.name ?? p.key?.value ?? "");

/** Every place each name is read, listed once per file and only when a rule asks. */
const readsByFile = new WeakMap<AstNode, Map<Binding, AstNode[]>>();

const readsOf = (binding: Binding, program: AstNode, scope: ScopeResolver): AstNode[] => {
  let reads = readsByFile.get(program);
  if (!reads) {
    readsByFile.set(program, (reads = new Map()));
    walk(program, {
      enter: (n, parent) => {
        if (n.type !== "Identifier" || !parent) return;
        if (parent.type === "MemberExpression" && parent.property === n && !parent.computed) return;
        if (parent.type === "Property" && parent.value !== n && !parent.computed) return;
        const found = scope.resolveIdentifier(n);
        if (found && found.declNode !== n) reads!.set(found, [...(reads!.get(found) ?? []), n]);
      },
    });
  }
  return reads.get(binding) ?? [];
};

/** The calls this expression is an argument of, from the inside out, up to its statement. */
const callsAround = (node: AstNode): AstNode[] => {
  const calls: AstNode[] = [];
  for (let from = node, at = node.parent; at && !isFunctionLike(at) && !/Statement$|^Program$/.test(at.type); from = at, at = at.parent) {
    if (at.type === "CallExpression" && at.callee !== from) calls.push(at);
  }
  return calls;
};

const isKeptOrReplied = (node: AstNode): boolean =>
  callsAround(node).some((call) => KEEPS_OR_REPLIES_RE.test(getMethodName(call) ?? "") || RESPONSE_RE.test(rootObjectName(call.callee) ?? ""));

type FileContext = Pick<DiagnosticContext, "program" | "scope">;

/** `{ session_id: value, batch_seq: 3 }`, as long as nobody stores it or sends it back. */
const isBesideGroupingKey = (property: AstNode): boolean => {
  const object = property.parent;
  return object?.type === "ObjectExpression" && (object.properties as AstNode[]).some((p) => p !== property && p.type === "Property" && GROUPING_KEY_RE.test(keyName(p))) && !isKeptOrReplied(object);
};

/** The reads of a name a pattern binds for `key`: none when it does not take that key, null when it may be in a rest. */
const readsInPattern = (pattern: AstNode, key: string, ctx: FileContext): AstNode[] | null => {
  const parts = pattern.properties as AstNode[];
  const taken = parts.find((p) => p.type === "Property" && keyName(p) === key);
  if (!taken) return parts.some((p) => p.type === "RestElement") ? null : [];
  const binding = taken.value?.type === "Identifier" ? ctx.scope.resolveIdentifier(taken.value) : null;
  return binding && readsOf(binding, ctx.program, ctx.scope);
};

/** Where `params.sessionId` is read, however the function takes its options object apart. Null when that cannot be told. */
const readsOfField = (param: AstNode, key: string, ctx: FileContext): AstNode[] | null => {
  if (param.type === "ObjectPattern") return readsInPattern(param, key, ctx);
  const binding = param.type === "Identifier" ? ctx.scope.resolveIdentifier(param) : null;
  if (!binding) return null;
  const found: AstNode[] = [];
  for (const read of readsOf(binding, ctx.program, ctx.scope)) {
    const at = read.parent!;
    if (at.type === "MemberExpression" && at.object === read && !at.computed) {
      if (at.property?.name === key) found.push(at);
      continue;
    }
    const reads = at.type === "VariableDeclarator" && at.id?.type === "ObjectPattern" ? readsInPattern(at.id, key, ctx) : null;
    if (reads === null) return null;
    found.push(...reads);
  }
  return found;
};

/** What a function in this file does with a value it is passed, whole or as a field of an options object. */
const usesInCallee = (value: AstNode, ctx: FileContext): AstNode[] | null => {
  const field = value.parent?.type === "Property" ? value.parent : null;
  const argument = field ? field.parent! : value;
  const call = argument.parent;
  if (call?.type !== "CallExpression") return null;
  const callee = unwrapChain(call.callee as AstNode);
  const fn = callee?.type === "Identifier" ? ctx.scope.resolveIdentifier(callee)?.initNode : null;
  const param = fn?.params?.[(call.arguments as AstNode[]).indexOf(argument)] as AstNode | undefined;
  if (!isFunctionLike(fn) || !param || /session/i.test(callee!.name)) return null;
  if (field) return readsOfField(param, keyName(field), ctx);
  const binding = param.type === "Identifier" ? ctx.scope.resolveIdentifier(param) : null;
  return binding && readsOf(binding, ctx.program, ctx.scope);
};

const isGroupingUse = (use: AstNode, ctx: FileContext, forwards: number): boolean => {
  if (use.parent?.type === "Property" && use.parent.value === use && isBesideGroupingKey(use.parent)) return true;
  const calls = callsAround(use);
  if (calls.length > 0 && calls.every((call) => LOG_RE.test(rootObjectName(call.callee) ?? ""))) return true;
  const uses = forwards > 0 ? usesInCallee(use, ctx) : null;
  return !!uses && uses.length > 0 && uses.every((u) => isGroupingUse(u, ctx, forwards - 1));
};

/** Is a value named only `session…` used as nothing but a label for a batch or a chat? */
export const isGroupingLabel = (node: AstNode, name: string, ctx: FileContext): boolean => {
  if (!/session/i.test(name) || isSecurityShaped(name.replace(SESSION_RE, ""))) return false;
  for (let fn = findEnclosingFunction(node); fn; fn = findEnclosingFunction(fn.parent)) if (/session/i.test(enclosingFunctionName(fn) ?? "")) return false;
  let at: AstNode | null | undefined = node;
  while (at && at.type !== "Property" && at.type !== "VariableDeclarator" && !/Statement$/.test(at.type)) at = at.parent;
  if (at?.type === "Property") return isBesideGroupingKey(at);
  if (at?.type !== "VariableDeclarator" || at.id?.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(at.id);
  // At module level it may be exported, and then not every use is here.
  const uses = binding?.kind === "const" && binding.scopeKind === "function" ? readsOf(binding, ctx.program, ctx.scope) : [];
  return uses.length > 0 && uses.every((use) => isGroupingUse(use, ctx, MAX_FORWARDS));
};

/** Where the variable this value goes into is declared: `let password`, for each `password += …`. */
const declaredAt = (node: AstNode, name: string, ctx: FileContext): AstNode | null => {
  for (let at = node.parent as AstNode | null | undefined; at; at = at.parent) {
    const target = at.type === "VariableDeclarator" ? at.id : at.type === "AssignmentExpression" ? at.left : null;
    if (target?.type === "Identifier" && target.name === name) return ctx.scope.resolveIdentifier(target)?.declNode ?? null;
  }
  return null;
};

export const noMathRandomForToken = defineDiagnostic({
  id: "no-math-random-for-token",
  title: "Math.random() used for a security token",
  severity: "error",
  category: "Security",
  tags: ["crypto", "secrets"],
  recommendation:
    "Use a CSPRNG: `crypto.randomBytes(n)` / `crypto.randomUUID()` / `crypto.randomInt()`. `Math.random()` is predictable, so any token, OTP, or session id derived from it can be guessed.",
  create: (ctx) => {
    /** A password picked letter by letter calls `Math.random()` several times, and is one mistake. */
    const reported = new Set<AstNode>();
    return {
      CallExpression: (node) => {
        if (getCalleeName(node) !== "Math.random") return;

        const security = securityValueName(node);
        if (security === null) return;
        if (security.via === "binding" && isGroupingLabel(node, security.name, ctx)) return;
        const variable = security.via === "binding" ? declaredAt(node, security.name, ctx) : null;
        if (variable && reported.has(variable)) return;
        if (variable) reported.add(variable);
        ctx.report(
          node,
          security.via === "binding"
            ? `\`Math.random()\` feeds the security value \`${security.name}\` — its output is predictable and can be guessed.`
            : `\`Math.random()\` is used inside \`${security.name}\` to build security material — use a CSPRNG instead.`,
        );
      },
    };
  },
});
