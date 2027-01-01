import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import type { Binding } from "../../core/scope.ts";
import {
  findEnclosingFunction,
  hasInterpolation,
  isStringConcatWithVariable,
  looksCallerControlled,
} from "../../core/ast.ts";
import { cannotCarryInput } from "../../core/fixed-text.ts";
import { calleeImport } from "../../core/import-source.ts";
import { isSettledHere, isValidator } from "../../core/request-data.ts";
import { constInitializer } from "../../core/scope.ts";
import { ALWAYS_SHELL } from "../../core/shell.ts";
import { isShellExecCall } from "../../core/signals.ts";
import { givenByCallers, interpolatedParts, isInert, MAX_HOPS, writesTo } from "../../core/sql-text.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * A shell command built by string interpolation or concatenation. `exec` spawns
 * a *shell*, so any interpolated value can carry `;`, `&&`, backticks, or
 * `$(...)` and become a second command. `execFile("git", ["clone", url])` has no
 * shell to re-parse the arguments — that is the entire fix.
 *
 * ❌ exec(`tar -czf backup.tgz ${req.body.dir}`);
 * ❌ const run = promisify(exec); await run(`git clone ${req.body.url}`);
 * ❌ import { execSync as sh } from "node:child_process"; sh(`rm -rf ${dir}`);
 * ✅ execFile("tar", ["-czf", "backup.tgz", dir]);
 * ✅ exec(`taskkill /PID ${child.pid} /T`);          // a number the OS assigned
 *
 * Silent when every inserted value is proven to be the program's own: a literal
 * constant, an element of a literal list, a path built from `__dirname`, a process
 * id or a commit hash. So is a parameter of a function private to the file, when each
 * of its callers passes such a value: `const has = (cmd) => exec(`${cmd} --version`)`
 * called as `has("docker")`. The same goes for an option with a default that no caller
 * sets, and for an address that `net.isIP` has accepted. Any other parameter proves nothing and still fires, in a
 * build script too: a branch name reaches those from whoever opened the pull request.
 */

/** `{ name = "app", port = 80 } = options`, and no caller sets that option: the default is what it holds. */
const unsetOption = (binding: Binding, ctx: DiagnosticContext): AstNode | null => {
  const given = binding.declNode.parent as AstNode | undefined;
  const property = given?.type === "AssignmentPattern" && given.left === binding.declNode ? (given.parent as AstNode | undefined) : null;
  const pattern = property?.type === "Property" && !property.computed ? (property.parent as AstNode) : null;
  if (!pattern || binding.kind !== "const") return null;
  const declarator = pattern.parent as AstNode;
  const options = declarator.type === "VariableDeclarator" && declarator.init?.type === "Identifier" ? ctx.scope.resolveIdentifier(declarator.init) : null;
  const objects = options?.kind === "param" && writesTo(options, ctx).length === 0 ? givenByCallers(options, ctx) : null;
  const name = String(property!.key?.name ?? property!.key?.value);
  const isUnset = (o: AstNode): boolean => o.type === "ObjectExpression" && (o.properties as AstNode[]).every((p) => p.type === "Property" && !p.computed && String(p.key?.name ?? p.key?.value) !== name);
  return objects?.every((o) => isUnset(o.node)) ? (given!.right as AstNode) : null;
};

/** The program's own text, also when it comes by way of a private function or an option nobody sets. */
const isOwnText = (part: AstNode, ctx: DiagnosticContext, hops = 6): boolean => {
  if (cannotCarryInput(part, ctx)) return true;
  if (hops === 0) return false;
  const next = (n: AstNode): boolean => isOwnText(n, ctx, hops - 1);
  if (part.type === "TemplateLiteral" || part.type === "BinaryExpression") return interpolatedParts(part).every((p) => p !== part && next(p));
  if (part.type === "ArrayExpression") return (part.elements as (AstNode | null)[]).every((e) => !!e && next(e));
  const binding = part.type === "Identifier" ? ctx.scope.resolveIdentifier(part) : null;
  if (!binding) return false;
  const init = constInitializer(binding) ?? unsetOption(binding, ctx);
  const writes = writesTo(binding, ctx);
  // `names.push(process.argv[2])` after `const names = ["a"]`.
  if (init) return writes.length === 1 && next(init);
  // `for (const port of ports)`
  if (binding.kind === "const") return writes.length === 1 && writes[0]!.type === "ForOfStatement" && writes[0]!.left.declarations?.[0]?.id === binding.declNode && next(writes[0]!.right);
  const given = binding.kind === "param" && writes.length === 0 ? givenByCallers(binding, ctx) : null;
  return !!given && given.every((v) => next(v.node));
};

/** `if (!net.isIP(host)) return;`. A check of our own may let through what a shell reads, so it proves nothing. */
const isNumberOrAddress = (part: AstNode, ctx: DiagnosticContext): boolean => {
  const fn = findEnclosingFunction(part);
  return !!fn && isSettledHere(part, ctx, writesTo) && findDescendant(fn, isValidator) === null;
};

/** Is this a private function's parameter that every caller fills with the program's own text? */
const isFixedByCallers = (part: AstNode, ctx: DiagnosticContext): boolean => {
  if (part.type !== "Identifier") return false;
  const binding = ctx.scope.resolveIdentifier(part);
  // `isInert` establishes that no caller is out of sight. It also accepts text escaped
  // for SQL, which a shell still reads, so the arguments are judged again below.
  if (binding?.kind !== "param" || writesTo(binding, ctx).length > 0 || !isInert(part, ctx, MAX_HOPS)) return false;
  const fn = findEnclosingFunction(binding.declNode);
  const at = ((fn?.params as AstNode[]) ?? []).indexOf(binding.declNode);
  const id = fn?.id ?? (fn?.parent?.type === "VariableDeclarator" ? fn.parent.id : null);
  const name = id ? ctx.scope.resolveIdentifier(id) : null;
  if (at === -1 || !name) return false;
  return collectDescendants(ctx.program, (n) => n.type === "CallExpression" && n.callee?.type === "Identifier" && ctx.scope.resolveIdentifier(n.callee) === name).every((call) =>
    cannotCarryInput(call.arguments[at], ctx),
  );
};

export const noExecWithInterpolation = defineDiagnostic({
  id: "no-exec-with-interpolation",
  title: "Shell command built by string interpolation",
  severity: "error",
  category: "Security",
  tags: ["injection"],
  recommendation:
    "Use `execFile`/`spawn` with an argument array: `execFile('git', ['clone', url])`. There is no shell to re-parse the arguments, so an interpolated value cannot become a second command.",
  create: (ctx) => ({
    CallExpression: (node) => {
      const named = isShellExecCall(node);
      const from = named ? null : calleeImport(node, ctx);
      if (!named && (from?.module !== "child_process" || !ALWAYS_SHELL.has(from.name))) return;
      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0) return;
      if (!hasInterpolation(arg0) && !isStringConcatWithVariable(arg0)) return;
      if (cannotCarryInput(arg0, ctx) || interpolatedParts(arg0).every((p) => cannotCarryInput(p, ctx) || isOwnText(p, ctx) || isNumberOrAddress(p, ctx) || isFixedByCallers(p, ctx))) return;

      const tainted = looksCallerControlled(arg0, ctx.taintedBindings);
      // `const run = promisify(exec)` is mostly build and tooling code: there, only the caller's own input counts.
      if (from?.promisified && !tainted) return;
      ctx.report(
        arg0,
        tainted
          ? "Shell command built from caller-controlled input via interpolation — this is command injection."
          : "Shell command built by string interpolation/concatenation — an interpolated value can inject a second command through the shell.",
      );
    },
  }),
});
