import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import {
  getCalleeName,
  getMethodName,
  getPropertyValue,
  isLiteralTrue,
  isFunctionLike,
} from "../../core/ast.ts";
import type { ProjectGraph } from "../../core/graph.ts";
import { findDescendant } from "../../core/walk.ts";
import { constInitializer } from "../../core/scope.ts";
import type { ScopeResolver } from "../../core/scope.ts";

/**
 * CORS configured to reflect any origin while also sending credentials.
 * `origin: true` reflects whatever `Origin` header the caller sent; with
 * `credentials: true` the browser attaches the victim's cookies to a cross-site
 * request from *any* attacker page and lets it read the response.
 *
 * ❌ app.use(cors({ origin: true, credentials: true }));
 * ❌ defineConfig({ origin: true, credentials: true });   // @adonisjs/cors
 * ✅ app.use(cors({ origin: ["https://app.example.com"], credentials: true }));
 * ✅ the AdonisJS form in an app whose cookies are all `sameSite: "lax"` or `"strict"`
 */

const SAME_SITE_RE = /\bsameSite\s*:\s*([^\s,;})]+)/gi;
const ADONIS_COOKIE_CONFIG_RE = /(?:^|\/)config\/(?:app|session)\.[cm]?[jt]s$/;

/**
 * AdonisJS writes the cookie setting down, in `config/app.ts` and `config/session.ts`, and
 * every cookie it sets uses it. With `lax` or `strict` everywhere, the browser leaves the
 * cookies out of a request another site makes, so there is nothing for `credentials` to
 * send. One `none`, or one value that is not a literal, keeps the finding.
 */
const sendsNoCookieAcrossSites = (graph: ProjectGraph): boolean => {
  let configured = false;
  for (const module of graph.modules.values()) {
    for (const [, value] of module.sourceText.matchAll(SAME_SITE_RE)) {
      if (!/^["'](?:lax|strict)["']$/i.test(value!)) return false;
      configured ||= ADONIS_COOKIE_CONFIG_RE.test(module.normalizedFilePath);
    }
  }
  return configured;
};

/** Does an origin *function* unconditionally allow (no validation branch)? */
const originFnAlwaysAllows = (fn: AstNode): boolean => {
  // A validating function has a branch or a membership check.
  const hasValidation =
    findDescendant(fn, (n) => {
      if (n.type === "IfStatement" || n.type === "ConditionalExpression") return true;
      if (n.type === "CallExpression") {
        const m = getMethodName(n);
        if (m && ["includes", "indexOf", "some", "test", "has", "match", "startsWith", "endsWith"].includes(m)) {
          return true;
        }
      }
      if (n.type === "BinaryExpression" && ["===", "==", "!==", "!="].includes(n.operator)) return true;
      return false;
    }) !== null;
  if (hasValidation) return false;

  // And it calls back with a literal `true` (allow).
  return (
    findDescendant(fn, (n) => {
      if (n.type !== "CallExpression") return false;
      const args = n.arguments as AstNode[];
      return args.some((a) => isLiteralTrue(a));
    }) !== null
  );
};

const isLiteralFalse = (node: AstNode | null | undefined): boolean =>
  node?.type === "Literal" && node.value === false;

/** Is `name` a named import of `source` in this file? */
const importsFrom = (program: AstNode, name: string, source: string): boolean =>
  ((program.body as AstNode[]) ?? []).some(
    (stmt) =>
      stmt.type === "ImportDeclaration" &&
      stmt.source?.value === source &&
      ((stmt.specifiers as AstNode[]) ?? []).some((s) => s.local?.name === name),
  );

/** The options literal, written in place or held in a `const`. */
const resolveOptions = (node: AstNode | null | undefined, scope: ScopeResolver): AstNode | null => {
  const value =
    node?.type === "Identifier" ? constInitializer(scope.getBinding(String(node.name), node)) : node;
  return value?.type === "ObjectExpression" ? value : null;
};

export const corsCredentialsReflect = defineDiagnostic({
  id: "cors-credentials-reflect",
  title: "CORS reflects any origin with credentials enabled",
  severity: "error",
  category: "Security",
  tags: ["cors", "auth"],
  recommendation:
    "Do not combine `credentials: true` with a reflected origin. Use an explicit allowlist (`origin: ['https://app.example.com']`) or a validating function that only calls back `true` for known origins.",
  refute: (call, { module, graph }) =>
    call.type === "CallExpression" && getCalleeName(call) === "defineConfig" && importsFrom(module.program, "defineConfig", "@adonisjs/cors") && sendsNoCookieAcrossSites(graph),
  create: (ctx) => {
    const adonisDefineConfig = importsFrom(ctx.program, "defineConfig", "@adonisjs/cors");

    const check = (anchor: AstNode, raw: AstNode | null | undefined, adonis: boolean): void => {
      const opts = resolveOptions(raw, ctx.scope);
      if (!opts) return;
      if (!isLiteralTrue(getPropertyValue(opts, "credentials"))) return;
      if (adonis && isLiteralFalse(getPropertyValue(opts, "enabled"))) return;

      const origin = getPropertyValue(opts, "origin");
      if (!origin) return;

      // AdonisJS turns `*` into the caller's origin when credentials are on. The
      // `cors` package sends a literal `*`, which browsers refuse.
      if (origin.type === "Literal" && origin.value === "*" && !adonis) {
        ctx.report(
          anchor,
          "CORS allows `*` with `credentials: true`. Browsers refuse that pair, so signed-in requests fail, and the usual quick fix (`origin: true`) opens the API to every site. List the origins you trust.",
        );
        return;
      }
      const reflects =
        isLiteralTrue(origin) ||
        (origin.type === "Literal" && origin.value === "*") ||
        (isFunctionLike(origin) && originFnAlwaysAllows(origin));
      if (!reflects) return;
      ctx.report(
        anchor,
        "CORS reflects the caller's origin (`origin: true`/`*`/always-allow) while `credentials: true` — any site can send the victim's cookies and read the response.",
      );
    };

    return {
      CallExpression: (node) => {
        const args = (node.arguments as AstNode[]) ?? [];
        const callee = getCalleeName(node);
        const method = getMethodName(node);
        if (callee === "cors" || method === "cors" || method === "enableCors") return check(node, args[0], false);
        if (callee === "defineConfig" && adonisDefineConfig) return check(node, args[0], true);
        // Fastify: `app.register(cors, { … })`.
        if (method === "register" && args[0]?.type === "Identifier" && /^(fastify)?cors$/i.test(String(args[0].name))) {
          check(node, args[1], false);
        }
      },
      // Socket.IO: `new Server(http, { cors: { … } })`.
      NewExpression: (node) => {
        const callee = getCalleeName(node);
        if (callee !== "Server" && callee !== "SocketIOServer") return;
        for (const arg of (node.arguments as AstNode[]) ?? []) {
          if (arg.type === "ObjectExpression") check(node, getPropertyValue(arg, "cors"), false);
        }
      },
    };
  },
});
