import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { getMethodName, staticMemberPath, findEnclosingFunction } from "../../core/ast.ts";
import { comesFromCaller, isInert, PROJECT_HOPS } from "../../core/sql-text.ts";
import { findDescendant } from "../../core/walk.ts";
import { constInitializer } from "../../core/scope.ts";
import { isPathBuilder, PATH_GUARDS, pathArgument, pathPart } from "../../core/path-sinks.ts";

/**
 * A filesystem path built from caller input without a containment check.
 * `path.join(UPLOAD_DIR, req.params.name)` looks scoped, but `join` happily
 * resolves `../../../etc/passwd` — it normalizes, it does not confine.
 *
 * ❌ const full = path.join("./uploads", req.params.name); res.sendFile(full);
 * ❌ fs.createReadStream("/data/" + req.query.name);
 * ❌ fs.readFile(req.query.path);                     // the whole path is theirs
 * ❌ const file = `/srv/reports/${req.params.name}`; res.sendFile(file);
 * ✅ res.sendFile(req.params.name, { root: "/srv/public" });   // Express confines it
 * ✅ const full = path.resolve(root, req.params.name);
 *    if (!full.startsWith(root + path.sep)) return res.status(400).end();
 * ✅ const full = path.join("./uploads", path.basename(req.params.name));
 * ✅ const report = await Reports.findById(req.params.id);
 *    const full = path.join("./reports", report.fileName);     // stored, not sent
 * ✅ dialog.showSaveDialog({ defaultPath: path.join(docs, req.name) });   // the user chooses
 *
 * Silent as well when all that was inserted is a number or text of the program's own, also
 * where a function of the same file made it so: `const { id } = await validate(req)`.
 */

const hasContainmentGuard = (scope: AstNode): boolean =>
  findDescendant(scope, (n) => {
    if (n.type !== "CallExpression") return false;
    const m = getMethodName(n);
    return !!m && PATH_GUARDS.has(m);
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

/** The pieces a template or `+` chain inserts, or null when the path is not assembled from any. */
const insertedPieces = (n: AstNode): AstNode[] | null => {
  if (n.type === "TemplateLiteral") return n.expressions as AstNode[];
  if (n.type === "BinaryExpression" && n.operator === "+") {
    return [n.left, n.right].flatMap((side: AstNode) => insertedPieces(side) ?? (side.type === "Literal" ? [] : [side]));
  }
  return null;
};

/** `showSaveDialog({ defaultPath: path.join(…) })`: a proposal. The path that counts is the one that comes back. */
const isProposal = (n: AstNode): boolean => n.parent?.type === "Property" && n.parent.value === n && n.parent.key?.name === "defaultPath";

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

/** Is a piece of this text the caller's, and not a number or a date by the time it gets here? */
const carriesInput = (n: AstNode, ctx: DiagnosticContext, hops = 3): boolean => {
  if (!comesFromCaller(n, ctx)) return false;
  const held = n.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(n)) : n;
  const pieces = held && hops > 0 ? insertedPieces(held) : null;
  if (pieces) return pieces.some((p) => carriesInput(p, ctx, hops - 1));
  return !isInert(n, { ...ctx, isNotSql: true }, PROJECT_HOPS);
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
      const passed = pathArgument(node, ctx);
      if (passed) {
        const built = passed.type === "Identifier" ? constInitializer(ctx.scope.resolveIdentifier(passed)) : null;
        const pieces = insertedPieces(built ?? passed);
        if (!pieces?.some((p) => isRequestText(p, ctx)) && !pathPart(node, ctx, false)) return;
        if (hasContainmentGuard(findEnclosingFunction(node) ?? ctx.program)) return;
        ctx.report(
          passed,
          "This path has caller-controlled text pasted into it with no containment check — `../` escapes the intended directory (path traversal).",
        );
        return;
      }
      if (!isPathBuilder(node, ctx) || getMethodName(node) === "normalize") return;

      const callerControlled = (node.arguments as AstNode[]).some(
        (a) => !isServerChosen(a) && carriesInput(a, ctx),
      );
      if (!callerControlled || isProposal(node)) return;

      const scope = findEnclosingFunction(node) ?? ctx.program;
      if (hasContainmentGuard(scope)) return;

      ctx.report(
        node,
        "A filesystem path is built from caller-controlled input with no containment check — `../` escapes the intended directory (path traversal).",
      );
    },
  }),
});
