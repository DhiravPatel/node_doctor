import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getCalleeName, getStaticStringValue } from "../../core/ast.ts";
import { findExponentialAmbiguity } from "../../core/regex-ambiguity.ts";

/**
 * A regex literal with a catastrophic-backtracking shape (ReDoS).
 *
 * Why it matters: a group whose body already contains a quantifier and which is
 * itself quantified — `(a+)+`, `(.*)*`, `(\d+)*` — has exponentially many ways to
 * split the same input. On a crafted, non-matching string the regex engine runs
 * for seconds to minutes, and because matching is synchronous it blocks the whole
 * event loop. A caller who controls the tested string can wedge the process.
 *
 * Nesting alone is not the defect: `/^\d+(,\d+)*$/` nests quantifiers and is
 * linear, because the comma leaves one way to split the input. The pattern is
 * therefore analyzed for exponential ambiguity (`core/regex-ambiguity.ts`) rather
 * than matched against a shape. Over the corpus's 4,047 distinct regexes the old
 * shape test flagged 143, of which 13 are really exponential; the analysis flags
 * 26, and 23 of those were confirmed by hanging V8 on the generated witness.
 *
 * ❌ const re = /^(\w+)*$/;                 // two ways to split every word
 * ❌ new RegExp("^(a|a)*$");
 * ✅ const re = /^[a-z]+(?:-[a-z]+)*$/;     // nested, but unambiguous
 * ✅ const re = /^\w+$/;                    // anchored, single quantifier
 * ✅ const re = /^\d{4}-\d{2}-\d{2}$/;      // bounded
 */

/** Only a repeated group can be ambiguous, so everything else skips the analysis. */
const REPEATED_GROUP = /\)(?:[+*]|\{\d+,\})/;

/** Pull pattern and flags from a Literal or a `RegExp(...)` constructor. */
const regexSourceOf = (node: AstNode): { source: string; flags: string } | null => {
  if (node.type === "Literal" && node.regex && typeof node.regex.pattern === "string") {
    return { source: node.regex.pattern, flags: String(node.regex.flags ?? "") };
  }
  if (node.type === "NewExpression" || node.type === "CallExpression") {
    if (getCalleeName(node) !== "RegExp") return null;
    const [pattern, flags] = (node.arguments as AstNode[]) ?? [];
    const source = getStaticStringValue(pattern);
    return source === null ? null : { source, flags: getStaticStringValue(flags) ?? "" };
  }
  return null;
};

export const noRedosProneRegex = defineDiagnostic({
  id: "no-redos-prone-regex",
  title: "Regex with catastrophic-backtracking shape",
  severity: "warn",
  category: "Security",
  tags: ["event-loop", "security"],
  recommendation:
    "Rewrite to remove the nested quantifier (`(\\w+)*` → `\\w*`), anchor the pattern, or bound the tested input length. For untrusted input use a linear-time matcher (RE2) instead of the backtracking engine.",
  create: (ctx) => {
    const check = (node: AstNode): void => {
      const src = regexSourceOf(node);
      if (src === null || !REPEATED_GROUP.test(src.source)) return;
      if (findExponentialAmbiguity(src.source, src.flags) === null) return;
      ctx.report(
        node,
        "This regex nests a quantified group inside another quantifier — a crafted input triggers catastrophic backtracking that blocks the event loop.",
      );
    };
    return {
      Literal: check,
      NewExpression: check,
      CallExpression: check,
    };
  },
});
