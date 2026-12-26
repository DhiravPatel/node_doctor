import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import {
  getCalleeName,
  getMethodName,
  getPropertyValue,
  getReceiverName,
  findEnclosingFunction,
  looksCallerControlled,
} from "../../core/ast.ts";
import type { Binding } from "../../core/scope.ts";
import { constInitializer } from "../../core/scope.ts";
import { writesTo } from "../../core/sql-text.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";
import { isSteerable } from "./no-open-redirect.ts";

/**
 * OPT-IN (defaultEnabled: false). An outbound request whose destination is
 * caller-controlled, with no host allowlist in the enclosing function. SSRF lets
 * an attacker point your server at `http://169.254.169.254/` (cloud metadata),
 * internal admin panels, or `file://` — using your network position as a proxy.
 *
 * Higher false-positive risk than the core set (a request URL is often legitimately
 * dynamic), so it ships disabled and is enabled deliberately.
 *
 * ❌ app.get("/fetch", (req, res) => fetch(req.query.url).then(...));
 * ✅ if (ALLOW_HOSTS.has(new URL(target).host)) await fetch(target); // host allowlist
 * ✅ await fetch("https://api.internal/health"); // static destination
 * ✅ await axios.get(`${API_URL}/users/${req.params.id}`); // the caller picks a path, not the host
 * ✅ if (!isAuthorizedServer(server)) return res.status(400).end(); await fetch(`${server}/token`);
 *
 * Measured on the corpus with the rule switched on: 117 findings, and in about three
 * quarters of them the host was settled before the caller's text began.
 */

// Outbound-request receivers for `.get`/`.request`.
const REQUEST_RECEIVERS = new Set(["http", "https", "axios"]);
const REQUEST_METHODS = new Set(["get", "request", "post", "put", "patch", "delete", "head"]);

const GUARD_METHODS = new Set([
  "startsWith",
  "includes",
  "some",
  "every",
  "has",
  "indexOf",
  "test",
  "match",
]);

/** `isAuthorizedServer(url)`, `validateUrlForSSRF(url)`: a function that vouches for what it is given. */
const VOUCHES_RE = /safe|saniti[sz]|validat|allow(?:ed|list)|authori[sz]ed|whitelist|trusted/i;

/** Every variable and property path an address is made from, through the variables that hold parts of it. */
const sourcesOf = (url: AstNode, ctx: DiagnosticContext, found = new Set<Binding | string>()): Set<Binding | string> => {
  for (const n of [url, ...collectDescendants(url, (x) => x.type === "Identifier" || x.type === "MemberExpression")]) {
    if (n.type === "MemberExpression") found.add(ctx.sourceText.slice(n.start, n.end));
    const binding = n.type === "Identifier" ? ctx.scope.resolveIdentifier(n) : null;
    if (!binding || found.has(binding)) continue;
    found.add(binding);
    for (const value of writesTo(binding, ctx)) sourcesOf(value, ctx, found);
  }
  return found;
};

/** Is what a check was given part of this address? Sharing `req` alone does not count. */
const isPartOf = (arg: AstNode, url: AstNode, ctx: DiagnosticContext): boolean => {
  const key = arg.type === "Identifier" ? ctx.scope.resolveIdentifier(arg) : arg.type === "MemberExpression" ? ctx.sourceText.slice(arg.start, arg.end) : null;
  return key !== null && sourcesOf(url, ctx).has(key);
};

/** Does the enclosing function validate the destination host/URL? */
const hasValidationGuard = (fn: AstNode, url: AstNode, ctx: DiagnosticContext): boolean =>
  findDescendant(fn, (n) => {
    if (n.type === "NewExpression" && getCalleeName(n) === "URL") return true;
    if (n.type === "CallExpression") {
      const m = getMethodName(n);
      if (m && GUARD_METHODS.has(m)) return true;
      const name = (m ?? getCalleeName(n))?.split(".").pop() ?? "";
      if (VOUCHES_RE.test(name) && (n.arguments as AstNode[]).some((a) => isPartOf(a, url, ctx))) return true;
    }
    return false;
  }) !== null;

/** The URL argument of a recognized outbound-request call, or null if not one. */
const outboundUrlArg = (node: AstNode): AstNode | null => {
  const callee = getCalleeName(node);
  const args = (node.arguments as AstNode[]) ?? [];
  // Bare `fetch(url)` / `axios(url)`.
  if (callee === "fetch" || callee === "axios") return args[0] ?? null;
  // `http.get(url)`, `https.request(url)`, `axios.post(url, ...)`.
  const receiver = getReceiverName(node);
  const method = getMethodName(node);
  if (receiver && REQUEST_RECEIVERS.has(receiver) && method && REQUEST_METHODS.has(method)) {
    return args[0] ?? null;
  }
  return null;
};

export const noSsrfUnvalidatedUrl = defineDiagnostic({
  id: "no-ssrf-unvalidated-url",
  title: "Outbound request to a caller-controlled URL (SSRF)",
  severity: "error",
  category: "Security",
  tags: ["injection", "network"],
  defaultEnabled: false,
  recommendation:
    "Validate the destination before the request: parse it with `new URL(target)` and assert its host is in an explicit allowlist, rejecting internal/link-local ranges and non-http(s) schemes.",
  create: (ctx) => ({
    CallExpression: (node) => {
      const passed = outboundUrlArg(node);
      const options = passed?.type === "Identifier" ? (constInitializer(ctx.scope.resolveIdentifier(passed)) ?? passed) : passed;
      // `axios({ url, data: req.body })`: only the address is a destination.
      const addresses = options?.type === "ObjectExpression" ? [getPropertyValue(options, "url"), getPropertyValue(options, "baseURL")].filter((a) => a !== null) : [];
      const url = (addresses.length > 0 ? addresses : [passed]).find((a) => looksCallerControlled(a, ctx.taintedBindings) && isSteerable(a, ctx, 3));
      if (!url) return;

      const fn = findEnclosingFunction(node);
      if (fn && hasValidationGuard(fn, url, ctx)) return; // host/URL check present — back off

      ctx.report(
        url,
        "Outbound request to a caller-controlled URL with no host allowlist — this is SSRF (cloud metadata, internal services, or file:// access).",
      );
    },
  }),
});
