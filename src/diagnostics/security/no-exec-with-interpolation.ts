import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import {
  findEnclosingFunction,
  hasInterpolation,
  isStringConcatWithVariable,
  looksCallerControlled,
} from "../../core/ast.ts";
import { cannotCarryInput } from "../../core/fixed-text.ts";
import { calleeImport } from "../../core/import-source.ts";
import { ALWAYS_SHELL } from "../../core/shell.ts";
import { isShellExecCall } from "../../core/signals.ts";
import { interpolatedParts, isInert, MAX_HOPS, writesTo } from "../../core/sql-text.ts";
import { collectDescendants } from "../../core/walk.ts";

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
 * called as `has("docker")`. Any other parameter proves nothing and still fires, in a
 * build script too: a branch name reaches those from whoever opened the pull request.
 */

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
      if (cannotCarryInput(arg0, ctx) || interpolatedParts(arg0).every((p) => cannotCarryInput(p, ctx) || isFixedByCallers(p, ctx))) return;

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
