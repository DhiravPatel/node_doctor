import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getMethodName, getObjectProperty, rootObjectName, staticMemberPath, looksCallerControlled, findEnclosingFunction } from "../../core/ast.ts";
import { findDescendant } from "../../core/walk.ts";
import { constInitializer } from "../../core/scope.ts";

/**
 * A filesystem path built from caller input without a containment check.
 * `path.join(UPLOAD_DIR, req.params.name)` looks scoped, but `join` happily
 * resolves `../../../etc/passwd` — it normalizes, it does not confine.
 *
 * ❌ const full = path.join("./uploads", req.params.name); res.sendFile(full);
 * ❌ fs.createReadStream("/data/" + req.query.name);
 * ❌ const file = `/srv/reports/${req.params.name}`; res.sendFile(file);
 * ✅ res.sendFile(req.params.name, { root: "/srv/public" });   // Express confines it
 * ✅ const full = path.resolve(root, req.params.name);
 *    if (!full.startsWith(root + path.sep)) return res.status(400).end();
 * ✅ const full = path.join("./uploads", path.basename(req.params.name));
 */

const GUARD_METHODS = new Set(["startsWith", "relative", "realpath", "realpathSync", "basename", "isAbsolute"]);

const hasContainmentGuard = (scope: AstNode): boolean =>
  findDescendant(scope, (n) => {
    if (n.type !== "CallExpression") return false;
    const m = getMethodName(n);
    return !!m && GUARD_METHODS.has(m);
  }) !== null;

/**
 * A directory the SERVER chose, whatever object carries it: a job runner's
 * `ctx.workDir`, or `config.backup_folder` read from the app's own settings.
 * A request's own data never matches, because it hangs off `params`/`query`/`body`.
 */
const SERVER_CHOSEN_PATH = /^(?:ctx|context)\.\w*(?:Dir|Directory|Folder|Root)$|(?:^|\.)(?:config|settings|env)\.\w+$/;

const isServerChosen = (arg: AstNode): boolean => {
  const path = staticMemberPath(arg);
  return path !== null && SERVER_CHOSEN_PATH.test(path) && !/\b(?:req|request|params|query|body)\b/.test(path);
};

/** Calls that open, write or remove the path in their first argument. */
const FS_SINKS =
  /^(?:readFile|writeFile|appendFile|unlink|rm|rmdir|readdir|truncate|copyFile|rename)(?:Sync)?$|^create(?:Read|Write)Stream$/;
const FS_RECEIVERS = /^(?:fs|fsp|fsPromises|fsExtra|fse)$/;
const RESPONSE_RECEIVERS = new Set(["res", "response", "reply"]);

/** The path argument of a filesystem call or of `res.sendFile`, or null. */
const pathArgument = (node: AstNode): AstNode | null => {
  const method = getMethodName(node);
  const root = rootObjectName(node.callee);
  const args = (node.arguments as AstNode[]) ?? [];
  if (!method || !root) return null;
  if (FS_RECEIVERS.test(root) && FS_SINKS.test(method)) return args[0] ?? null;
  // `{ root }` makes Express resolve the name under it and refuse `..`.
  const confined = args[1]?.type === "ObjectExpression" && getObjectProperty(args[1], "root") !== null;
  return RESPONSE_RECEIVERS.has(root) && (method === "sendFile" || method === "download") && !confined ? (args[0] ?? null) : null;
};

/** The pieces a template or `+` chain inserts, or null when the path is not assembled from any. */
const insertedPieces = (n: AstNode): AstNode[] | null => {
  if (n.type === "TemplateLiteral") return n.expressions as AstNode[];
  if (n.type === "BinaryExpression" && n.operator === "+") {
    return [n.left, n.right].flatMap((side: AstNode) => insertedPieces(side) ?? (side.type === "Literal" ? [] : [side]));
  }
  return null;
};

const REQUEST_FIELD = /^(?:req|request|ctx\.req|ctx\.request)\.(?:params|query|body|headers|cookies)\.\w+/;

/**
 * Is this piece text the caller typed? Stricter than the taint set, which also
 * marks whatever a lookup RETURNED for the caller's id: read straight off the
 * request, destructured from it, or a `const` holding either.
 */
const isRequestText = (raw: AstNode, ctx: DiagnosticContext, hops = 3): boolean => {
  const n = raw.type === "TSAsExpression" || raw.type === "TSNonNullExpression" ? (raw.expression as AstNode) : raw;
  if (n.type === "MemberExpression") return REQUEST_FIELD.test(staticMemberPath(n) ?? "");
  if (n.type !== "Identifier" || hops === 0) return false;
  const binding = ctx.scope.resolveIdentifier(n);
  const init = binding?.kind === "const" ? binding.initNode : null;
  if (!init) return false;
  if (constInitializer(binding)) return isRequestText(init, ctx, hops - 1);
  return /^(?:req|request|ctx\.req|ctx\.request)\.(?:params|query|body)$/.test(staticMemberPath(init) ?? "");
};

export const noPathTraversal = defineDiagnostic({
  id: "no-path-traversal",
  title: "Filesystem path built from caller input without containment",
  severity: "error",
  category: "Security",
  tags: ["fs", "injection"],
  recommendation:
    "Resolve against a root and enforce containment: `const full = path.resolve(root, name); if (!full.startsWith(root + path.sep)) reject;` — or strip traversal with `path.basename(name)`. `join`/`resolve` normalize but do not confine.",
  create: (ctx) => ({
    CallExpression: (node) => {
      const passed = pathArgument(node);
      if (passed) {
        const built = passed.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(passed)) : null;
        const pieces = insertedPieces(built ?? passed);
        if (!pieces?.some((p) => isRequestText(p, ctx))) return;
        if (hasContainmentGuard(findEnclosingFunction(node) ?? ctx.program)) return;
        ctx.report(
          passed,
          "This path has caller-controlled text pasted into it with no containment check — `../` escapes the intended directory (path traversal).",
        );
        return;
      }
      const method = getMethodName(node);
      if (method !== "join" && method !== "resolve") return;
      const root = rootObjectName(node.callee);
      if (!root || !/path/i.test(root)) return;

      const callerControlled = (node.arguments as AstNode[]).some(
        (a) => !isServerChosen(a) && looksCallerControlled(a, ctx.taintedBindings),
      );
      if (!callerControlled) return;

      const scope = findEnclosingFunction(node) ?? ctx.program;
      if (hasContainmentGuard(scope)) return;

      ctx.report(
        node,
        "A filesystem path is built from caller-controlled input with no containment check — `../` escapes the intended directory (path traversal).",
      );
    },
  }),
});
