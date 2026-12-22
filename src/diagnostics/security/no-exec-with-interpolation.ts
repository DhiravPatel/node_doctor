import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import {
  hasInterpolation,
  isStringConcatWithVariable,
  looksCallerControlled,
} from "../../core/ast.ts";
import { cannotCarryInput } from "../../core/fixed-text.ts";
import { isShellExecCall } from "../../core/signals.ts";

/**
 * A shell command built by string interpolation or concatenation. `exec` spawns
 * a *shell*, so any interpolated value can carry `;`, `&&`, backticks, or
 * `$(...)` and become a second command. `execFile("git", ["clone", url])` has no
 * shell to re-parse the arguments — that is the entire fix.
 *
 * ❌ exec(`tar -czf backup.tgz ${req.body.dir}`);
 * ✅ execFile("tar", ["-czf", "backup.tgz", dir]);
 * ✅ exec(`taskkill /PID ${child.pid} /T`);          // a number the OS assigned
 *
 * Silent when every inserted value is proven to be the program's own: a literal
 * constant, an element of a literal list, a path built from `__dirname`, a process
 * id or a commit hash. A parameter proves nothing and still fires, in a build
 * script too: a branch name reaches those from whoever opened the pull request.
 */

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
      if (!isShellExecCall(node)) return;
      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0) return;
      if (!hasInterpolation(arg0) && !isStringConcatWithVariable(arg0)) return;
      if (cannotCarryInput(arg0, ctx)) return;

      const tainted = looksCallerControlled(arg0, ctx.taintedBindings);
      ctx.report(
        arg0,
        tainted
          ? "Shell command built from caller-controlled input via interpolation — this is command injection."
          : "Shell command built by string interpolation/concatenation — an interpolated value can inject a second command through the shell.",
      );
    },
  }),
});
