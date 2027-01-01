import { defineDiagnostic } from "../../core/types.ts";

/**
 * Caller-controlled data reaching an injection sink **inside a helper**, having
 * been passed there from a request handler — possibly several modules away.
 *
 * This is the cross-file counterpart of the intra-file injection diagnostics, and
 * it is the shape real code actually takes: the handler looks clean because it
 * only forwards `req.query.name`; the repository looks clean because it just
 * interpolates "a string". Neither file is wrong on its own. The project call
 * graph carries taint across the boundary by argument position, so the sink is
 * reported with the hop trail that fed it.
 *
 * ❌ routes.js: app.get("/u", (req,res) => res.json(lookup(req.query.name)))
 *    repo.js:   export const findUser = (n) => db.query(`SELECT … = ${n}`)
 * ✅ repo.js:   export const findUser = (n) => db.query("SELECT … = $1", [n])
 *
 * The trail printed is the one the blamed value took, and one text that feeds several
 * queries of a helper is reported once.
 *
 * Calls are followed through `import`, `require`, static methods, `new Service()`
 * singletons, `this.helper()` and services injected by class (see `value-resolver.ts`).
 */

const MESSAGE = {
  eval: "is compiled as code here — this is arbitrary code execution",
  shell: "is parsed by a shell here — this is command injection",
  sql: "is joined into this SQL — this is SQL injection",
  path: "chooses the file used here — `../` escapes the intended folder (path traversal)",
  url: "chooses the host this request goes to — it can reach internal services and cloud metadata (SSRF)",
} as const;

const HALF_ESCAPED =
  "is joined into SQL that runs on ClickHouse with only its quotes doubled. ClickHouse also reads `\\'` as a quote, so `\\' OR 1=1 --` gets out of the string — this is SQL injection";

export const noTaintedSinkViaHelper = defineDiagnostic({
  id: "no-tainted-sink-via-helper",
  title: "Caller-controlled data reaches an injection sink in a helper",
  severity: "error",
  category: "Security",
  scope: "project",
  confidence: "high",
  tags: ["injection", "taint"],
  recommendation:
    "Parameterize the sink where it lives: bind SQL parameters (`db.query('… = $1', [value])`), use `execFile`/`spawn` with an argument array instead of a shell string, never pass request data to `eval`/`Function`, confine a path with `path.resolve(root, name)` plus a `startsWith(root + path.sep)` check, and compare a URL's host with an allowlist. Validating in the handler is not enough — the helper is the sink.",
  create: (ctx) => ({
    Program: () => {
      if (!ctx.graph) return;
      // Sites are computed on the graph's AST; Phase B re-parses each file, so we
      // filter to this file and report the node by offset (same source text).
      const sites = ctx.graph.taintedSinkSites().filter((s) => s.filePath === ctx.filePath);
      for (const site of sites) {
        const via = site.via.length > 1 ? ` (${site.via.join(" → ")})` : "";
        const value = site.value.length > 60 ? `${site.value.slice(0, 57)}…` : site.value;
        ctx.report(site.node, `\`${value}\` is request text passed in by a caller, and ${site.halfEscaped ? HALF_ESCAPED : MESSAGE[site.kind]}${via}.`);
      }
    },
  }),
});
