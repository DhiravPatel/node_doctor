import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getCalleeName, getMethodName, getStaticStringValue, looksCallerControlled } from "../../core/ast.ts";
import { collectDescendants, findDescendant } from "../../core/walk.ts";

/**
 * `eval(x)` of anything that is not a plain static string. `eval` compiles and
 * runs its argument as source in the current scope. If the argument is dynamic —
 * and especially if it is caller-controlled — an attacker who influences that
 * value achieves arbitrary code execution inside your process.
 *
 * Even a "computed but internal" string is out of the safe zone: the boundary is
 * only clear when the source is a literal you can read at review time.
 *
 * ❌ app.post("/run", (req, res) => { const r = eval(req.body.expr); res.json({ r }); });
 * ❌ const result = eval("(" + payload + ")");
 * ✅ const result = eval("1 + 1"); // static literal — discouraged, but out of scope
 * ✅ if (/^[\],:{}\s]*$/.test(text.replace(…))) return eval("(" + text + ")");   // JSON, as json2.js reads it
 */

/** A statically-known primitive literal (string/number/bool) or a no-substitution template. */
const isStaticLiteral = (node: AstNode | null | undefined): boolean =>
  !!node && (node.type === "Literal" || getStaticStringValue(node) !== null);

/**
 * `if (/^[\],:{}\s]*$/.test(text.replace(…)))` around it, which is how JSON was read before
 * `JSON.parse`: with the strings and numbers taken out, only the brackets of data may be left.
 */
const isCheckedAsJson = (call: AstNode, text: AstNode): boolean => {
  const names = new Set(collectDescendants(text, (n) => n.type === "Identifier", undefined, true).map((n) => n.name));
  for (let n = call, by = call.parent; by; n = by, by = by.parent) {
    if (by.type !== "IfStatement" || n !== by.consequent) continue;
    const isBrackets = (c: AstNode): boolean => c.type === "CallExpression" && getMethodName(c) === "test" && /^\^\[(?:\\s|[\],:{}\\[])+\]\*\$$/.test(String(c.callee.object?.regex?.pattern));
    const test = isBrackets(by.test) ? by.test : findDescendant(by.test, isBrackets);
    if (test && findDescendant(test, (x) => x.type === "Identifier" && names.has(x.name)) !== null) return true;
  }
  return false;
};

export const noEvalWithInput = defineDiagnostic({
  id: "no-eval-with-input",
  title: "eval() of caller-controlled input",
  severity: "error",
  category: "Security",
  tags: ["injection"],
  recommendation:
    "Never eval() dynamic input. Parse structured data with JSON.parse, and replace dynamic dispatch with an explicit lookup table keyed on a validated string.",
  create: (ctx) => ({
    CallExpression: (node) => {
      if (getCalleeName(node) !== "eval") return; // bare `eval`, not `foo.eval`
      const arg0 = (node.arguments as AstNode[])[0];
      if (!arg0) return;
      if (isCheckedAsJson(node, arg0)) return;
      if (isStaticLiteral(arg0)) return; // static string — discouraged but out of scope

      const tainted = looksCallerControlled(arg0, ctx.taintedBindings);
      ctx.report(
        arg0,
        tainted
          ? "eval() is running caller-controlled input as source code — this is arbitrary code execution."
          : "eval() is running a dynamically-built string as source code — the data/code boundary is lost.",
      );
    },
  }),
});
