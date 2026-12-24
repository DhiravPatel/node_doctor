/** Which calls hand a string to a shell. `no-shell-command-from-input` documents the measurements. */

import type { AstNode } from "./types.ts";
import { rootObjectName } from "./ast.ts";

/** Always spawns a shell; the whole first argument is shell source. */
export const ALWAYS_SHELL = new Set(["exec", "execSync"]);

/** Spawns a shell only when the `shell` option says so. */
export const OPTIONAL_SHELL = new Set(["execFile", "execFileSync", "spawn", "spawnSync"]);

const CHILD_PROCESS_RECEIVERS = new Set(["child_process", "childProcess", "cp", "cproc"]);

/** Is this call one of `child_process`'s process-spawning functions? */
export const isChildProcessCall = (node: AstNode): boolean => {
  const callee = node.callee as AstNode | undefined;
  // Bare `exec(...)` from a destructured import.
  if (callee?.type === "Identifier") return true;
  const root = rootObjectName(callee);
  return root !== null && (CHILD_PROCESS_RECEIVERS.has(root) || root === "require");
};

/**
 * Does this options object enable a shell? Measured: `true` and any non-empty
 * string path do; `false` and `""` do not. Anything unreadable resolves to no.
 */
export const enablesShell = (options: AstNode): boolean => {
  if (options.type !== "ObjectExpression") return false;
  for (const property of ((options.properties as AstNode[] | undefined) ?? [])) {
    if (property.type !== "Property" || property.computed) continue;
    const key = property.key as AstNode | undefined;
    const name = key?.type === "Identifier" ? String(key.name) : key?.type === "Literal" ? String(key.value) : null;
    if (name !== "shell") continue;
    const value = property.value as AstNode | undefined;
    if (value?.type !== "Literal") return false;
    if (value.value === true) return true;
    return typeof value.value === "string" && value.value.length > 0;
  }
  return false;
};
