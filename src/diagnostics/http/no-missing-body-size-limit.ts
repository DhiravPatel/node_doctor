import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getMethodName, rootObjectName, getObjectProperty } from "../../core/ast.ts";

/**
 * A body parser mounted without an explicit `limit`. `express.json()` /
 * `express.urlencoded()` and `body-parser` then use their own default of 100kb and
 * answer 413 above it, measured on body-parser 1.20 and 2.2. So this is not a
 * memory risk. It is a preference for writing the cap down where a reviewer sees
 * it, which is why the rule is opt-in.
 *
 * Only the `express.` / `bodyParser.` receiver forms are matched, so `res.json()`
 * and unrelated `.json()` calls are never touched.
 *
 * ❌ app.use(express.json());
 * ❌ app.use(express.urlencoded({ extended: true }));
 * ❌ app.use(bodyParser.json({ strict: true }));
 * ✅ app.use(express.json({ limit: "1mb" }));
 * ✅ app.use(express.urlencoded({ extended: true, limit: "1mb" }));
 */

const PARSER_METHODS = new Set(["json", "urlencoded"]);
const PARSER_RECEIVERS = new Set(["express", "bodyParser"]);

/** True if we cannot be sure `limit` is absent (spread could carry it). */
const hasSpread = (obj: AstNode): boolean =>
  Array.isArray(obj.properties) &&
  (obj.properties as AstNode[]).some((p) => p.type === "SpreadElement" || p.type === "ExperimentalSpreadProperty");

export const noMissingBodySizeLimit = defineDiagnostic({
  id: "no-missing-body-size-limit",
  title: "Body parser without an explicit size limit",
  severity: "warn",
  defaultEnabled: false,
  category: "Reliability",
  requires: ["express"],
  tags: ["express", "lifecycle"],
  recommendation:
    "Pass an explicit cap: `express.json({ limit: '1mb' })` (or the size your API actually needs). Without one the default of 100kb applies and larger requests get a 413.",
  create: (ctx) => ({
    CallExpression: (node) => {
      const method = getMethodName(node);
      if (!method || !PARSER_METHODS.has(method)) return;

      const receiver = rootObjectName(node.callee);
      if (!receiver || !PARSER_RECEIVERS.has(receiver)) return;

      const opts = (node.arguments as AstNode[])[0];

      // No options object at all → definitely no limit.
      if (!opts) {
        ctx.report(node, `\`${receiver}.${method}()\` relies on the default 100kb limit. Set \`limit\` so the cap is a visible decision.`);
        return;
      }

      // Only reason about a literal options object; anything else (an identifier,
      // a call) is opaque, so stay silent rather than risk a false positive.
      if (opts.type !== "ObjectExpression") return;
      if (hasSpread(opts)) return; // a spread could carry `limit`
      if (getObjectProperty(opts, "limit")) return; // limit present → silent

      ctx.report(
        node,
        `\`${receiver}.${method}(...)\` relies on the default 100kb limit. Set \`limit\` so the cap is a visible decision.`,
      );
    },
  }),
});
