import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { getMethodName, getStaticStringValue, unwrapChain } from "../../core/ast.ts";
import { isTestFile } from "../../core/test-file.ts";
import { findDescendant } from "../../core/walk.ts";

/**
 * A branch whose test can never vary: the condition is a literal or a
 * structurally-constant expression, so the guard is dead — the branch always
 * runs, or never does. In practice this is a leftover debug edit (`if (true)`)
 * or a typo'd comparison (`if (x = 1)`).
 *
 * WHAT COUNTS AS CONSTANT
 *   - a `Literal` (`true`, `false`, `0`, `1`, `"str"`, `null`, `/re/`, `0n`),
 *   - an object / array / function / arrow literal (always truthy by construction),
 *   - `!` or `void` applied to any of the above,
 *   - a plain `=` assignment of one of the above (`if (x = 1)`) — the classic
 *     `=` vs `===` typo, which also pins the test to a constant.
 *
 * COMPARISONS THAT DECIDE THEMSELVES, wherever they are written
 *   - `x !== "A" || x !== "B"` is always true and `x == 5 && x == 6` always false: one
 *     value cannot equal two different ones. With `==` the two must also not be equal to
 *     each other after conversion: `x == 0 && x == ""` is true for `false`.
 *   - `typeof x == "Number"`: `typeof` has eight answers, all lower-case text. `"unknown"`
 *     is left alone: old Internet Explorer really gave it. `typeof x !== undefined`,
 *     without the quotes, is one finding per file (one file had it 68 times). Not where
 *     the test beside it does the work: `typeof x == "object" || typeof x == "array"`,
 *     `typeof o.x !== undefined && o.x == 1`.
 *   - `a.id === a.id`. Not `a !== a`, the usual test for NaN, and not in a test file,
 *     where comparing a getter with itself is the point.
 *   - `if (!list.indexOf(x)) list.push(x)`: `indexOf` gives -1 for a missing item, which
 *     is truthy. Only with that `push`, because `!url.indexOf("#")` is an old and correct
 *     way to write "starts with" (three times in jQuery alone).
 *   - `if (id == 3) … else if (id == 3)`: the second branch can never run. Only where
 *     nothing in the tests between them has an effect.
 *   - `state.db == undefined;` as a whole statement: the answer is thrown away, and an
 *     assignment was meant.
 *
 * Measured: 31 findings in 73 projects, none of them right as written.
 *
 * DELIBERATE SILENCE — each of these is idiomatic, not a defect:
 *   - `while (true)`, `while (1)`, `for (;;)`, `for (; true;)`, `do … while (true)`.
 *     A *truthy* constant loop test is how you spell an infinite loop; firing on
 *     it would be this rule's single most annoying false positive. `while (1)` is
 *     the same idiom in a C-influenced codebase, so it is exempt too. Only a
 *     *falsy* loop test (`while (0)`, `for (; false;)`) is reported, because the
 *     body then provably never runs.
 *   - `do { … break; … } while (false)` — the "breakable block" / goto-emulation
 *     idiom. A `do`/`while (false)` loop is reported only when its body contains
 *     no early exit at all (`break`/`continue`/`return`/`throw`), i.e. when the
 *     wrapper genuinely does nothing.
 *   - `while (m = re.exec(s))`, `while (r = stack.pop())`, `do … while (s = s.parent)`,
 *     `if (_ = accept(x))` — an assignment of a *runtime* value. A sweep of real
 *     code (babel, terser, tslib, xmlbuilder, source-map-support …) found this
 *     shape in the hundreds and every single one was deliberate, so an assignment
 *     is reported only when what it assigns is a constant (`if (x = 1)`).
 *   - `while ((m = 1))` — an assignment wrapped in *extra* parentheses is the
 *     conventional "yes, I meant to assign" marker (the escape hatch ESLint's
 *     `no-cond-assign` uses), and so is anything the paren scan does not
 *     recognise, e.g. a comment sitting between the parens.
 *   - destructuring conditions (`while ([a, b] = pop())`) — never a `===` typo.
 *   - compound assignments (`if (x += 1)`) — they cannot be a `==` typo.
 *   - anything whose value is not statically known: identifiers, member
 *     expressions, calls, any other comparison (`process.env.NODE_ENV === "production"`),
 *     and template literals — including zero-interpolation ones, where the literal
 *     source is more likely a placeholder than a bug.
 *   - `x != {}`: always true, but at both places it was found nothing depended on it.
 */

/** Node types that evaluate to a fresh object/function — always truthy. */
const ALWAYS_TRUTHY_TYPES = new Set([
  "ObjectExpression",
  "ArrayExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/**
 * The statically-known truthiness of `node`, or null when it is not a constant
 * this rule recognises. Never throws on odd input.
 */
const staticTruthiness = (node: AstNode | null | undefined, depth = 0): boolean | null => {
  if (!node || depth > 32) return null; // a `!!!!…` chain must never blow the stack
  switch (node.type) {
    case "Literal": {
      // A regex literal is an object → always truthy.
      if (node.regex) return true;
      // BigInt literals surface as `value: null, bigint: "<digits>"` in some parsers.
      if (node.value === null && typeof node.bigint === "string") {
        try {
          return BigInt(node.bigint) !== BigInt(0);
        } catch {
          return null;
        }
      }
      return Boolean(node.value);
    }
    case "UnaryExpression": {
      if (node.operator === "!") {
        const inner = staticTruthiness(node.argument, depth + 1);
        return inner === null ? null : !inner;
      }
      // `void <constant>` is always `undefined` → falsy. `void call()` is left
      // alone: the operand may exist for its side effect.
      if (node.operator === "void") {
        return staticTruthiness(node.argument, depth + 1) === null ? null : false;
      }
      return null;
    }
    default:
      return ALWAYS_TRUTHY_TYPES.has(node.type) ? true : null;
  }
};

/** Reading this twice gives the same value twice: names, members, `this`, literals, `typeof`. */
const isPlainRead = (raw: AstNode | null | undefined, depth = 0): boolean => {
  const n = unwrapChain(raw);
  if (!n || depth > 32) return false;
  switch (n.type) {
    case "Identifier":
    case "ThisExpression":
    case "Literal":
      return true;
    case "MemberExpression":
      return isPlainRead(n.object, depth + 1) && (!n.computed || isPlainRead(n.property, depth + 1));
    case "UnaryExpression":
      return n.operator === "typeof" && isPlainRead(n.argument, depth + 1);
    case "TSNonNullExpression":
    case "TSAsExpression":
    case "ParenthesizedExpression":
      return isPlainRead(n.expression, depth + 1);
    default:
      return false;
  }
};

type Fixed = { value: string | number | boolean | null | undefined };

/** The primitive an expression always is: a literal, `-1`, `undefined`, `void 0`. */
const fixedValue = (n: AstNode | null | undefined): Fixed | null => {
  if (!n) return null;
  const text = getStaticStringValue(n);
  if (text !== null) return { value: text };
  if (n.type === "Identifier") return n.name === "undefined" ? { value: undefined } : null;
  if (n.type === "UnaryExpression" && n.argument?.type === "Literal") {
    if (n.operator === "void") return { value: undefined };
    return n.operator === "-" && typeof n.argument.value === "number" ? { value: -n.argument.value } : null;
  }
  if (n.type !== "Literal" || n.regex || typeof n.bigint === "string") return null;
  return n.value === null || typeof n.value === "number" || typeof n.value === "boolean" ? { value: n.value } : null;
};

const shown = (value: Fixed["value"]): string => (value === undefined ? "undefined" : JSON.stringify(value));

/** Can one value equal both? With `==` a value is converted first, so `5` equals `"5"` and `"5.0"`. */
const canEqualBoth = (a: Fixed["value"], b: Fixed["value"], loose: boolean): boolean => {
  if (a === b) return true;
  if (!loose) return false;
  // `null` and `undefined` equal each other and nothing else.
  if (a == null || b == null) return a == null && b == null;
  return Number(a) === Number(b);
};

/** `x !== "A"` → what is compared, with which fixed value. */
interface FixedComparison {
  operand: AstNode;
  key: string;
  value: Fixed["value"];
  loose: boolean;
}

/** The operands of `a || b || c`, left to right. */
const chainOperands = (top: AstNode): AstNode[] => {
  const operands: AstNode[] = [];
  const stack = [top];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === "LogicalExpression" && n.operator === top.operator) stack.push(n.right, n.left);
    else operands.push(n);
  }
  return operands;
};

/** Could running this change what a later operand reads? */
const mayChangeValues = (n: AstNode): boolean => {
  const changes = (x: AstNode): boolean => /^(?:Assignment|Update|Call|New|Await|Yield|TaggedTemplate|Import)Expression$/.test(x.type);
  return changes(n) || findDescendant(n, changes) !== null;
};

const TYPEOF_RESULTS = new Set([
  "undefined", "object", "boolean", "number", "string", "function", "symbol", "bigint",
  "unknown", // Internet Explorer, for host objects
]);

const TYPEOF_FIX =
  "Compare with one of the names `typeof` returns, in quotes. For an array use `Array.isArray(x)`, for null `x === null`, for a whole number `Number.isInteger(x)`.";

const EQUALITY = new Set(["==", "===", "!=", "!=="]);

/**
 * The left-hand sides that a mistyped `===` could ever have produced. A
 * destructuring target (`while ([a, b] = pop())`, `while (({ a } = next()))`)
 * cannot be a comparison typo — it is always a deliberate idiom — so it is not
 * this rule's business.
 */
const TYPO_CAPABLE_TARGETS = new Set(["Identifier", "MemberExpression"]);

/** Is `node` a plain `=` assignment to a plain target (not `+=`, `&&=`, `[a] = …`)? */
const isPlainAssignment = (node: AstNode | null | undefined): boolean =>
  !!node &&
  node.type === "AssignmentExpression" &&
  node.operator === "=" &&
  !!node.left &&
  TYPO_CAPABLE_TARGETS.has(node.left.type);

const WHITESPACE = new Set([" ", "\t", "\n", "\r", "\f", "\v"]);

const IDENT_CHAR = /[A-Za-z0-9_$]/;

/**
 * Is `node` written as the *bare* condition of its construct — preceded by
 * exactly the parentheses the grammar mandates (`baseParens`: 1 for `if (…)`,
 * `while (…)`, `do … while (…)`; 0 for a `for` test) and then immediately by
 * that construct's own boundary token (`boundary`: the keyword, or `;` for a
 * `for` test)?
 *
 * This is deliberately a *positive* test rather than "are there extra parens":
 * anything the backward scan does not recognise — an extra `(` (the
 * conventional "I meant to assign" marker), an intervening comment between the
 * parentheses, any shape we did not anticipate — fails the check and the rule
 * stays silent. Silence on the unrecognised is the only safe default here.
 */
const isBareCondition = (
  node: AstNode,
  source: string,
  baseParens: number,
  boundary: string,
): boolean => {
  let index = node.start - 1;
  let opens = 0;
  while (index >= 0) {
    const ch = source[index]!;
    if (WHITESPACE.has(ch)) {
      index--;
      continue;
    }
    if (ch === "(") {
      opens++;
      index--;
      continue;
    }
    break;
  }
  if (opens !== baseParens) return false;
  if (boundary === ";") return source[index] === ";";
  const start = index - boundary.length + 1;
  if (start < 0) return false;
  if (source.slice(start, index + 1) !== boundary) return false;
  // Guard against a keyword that is really the tail of an identifier.
  const before = source[start - 1];
  return before === undefined || !IDENT_CHAR.test(before);
};

/**
 * Statements that make a `do … while (false)` wrapper meaningful: the body is
 * being used as an early-exit block (`break`/`continue` — the goto-emulation
 * idiom — or `return`/`throw`). Only a wrapper with no exit at all is reported.
 */
const EARLY_EXIT_TYPES = new Set([
  "BreakStatement",
  "ContinueStatement",
  "ReturnStatement",
  "ThrowStatement",
]);

/** Does this `do … while` body contain an early exit (the block idiom)? */
const hasEarlyExit = (body: AstNode | null | undefined): boolean => {
  if (!body) return false;
  const isExit = (n: AstNode): boolean => EARLY_EXIT_TYPES.has(n.type);
  // findDescendant does not test the root, and `do break; while (false)` has a
  // bare statement body — so test the body node itself as well.
  return isExit(body) || findDescendant(body, isExit) !== null;
};

export const noConstantCondition = defineDiagnostic({
  id: "no-constant-condition",
  title: "Condition can never vary",
  severity: "warn",
  category: "Bugs",
  scope: "file",
  tags: ["control-flow"],
  defaultEnabled: true,
  confidence: "high",
  recommendation:
    "Make the test depend on runtime state, or delete the dead branch. If you meant to compare, use `===` instead of `=`; if assigning a constant in the condition is deliberate, wrap it in extra parentheses: `while ((x = 0))`.",
  create: (ctx) => {
    const source = ctx.sourceText;

    /** The condition's source, whitespace-collapsed and length-capped. */
    const snip = (node: AstNode): string => {
      const raw = source.slice(node.start, node.end).replace(/\s+/g, " ").trim();
      return raw.length > 40 ? `${raw.slice(0, 39)}…` : raw;
    };

    /**
     * Report `cond = value` used as a test. Returns true if it reported.
     * `boundary` is the token the bare condition must sit directly behind
     * (`"if"` / `"while"` / `";"`); `null` means "never report here".
     */
    const reportAssignment = (
      test: AstNode,
      baseParens: number,
      boundary: string | null,
    ): boolean => {
      if (boundary === null) return false;
      if (!isPlainAssignment(test)) return false;
      // THE precision gate. `while (m = re.exec(s))`, `while (r = stack.pop())`,
      // `do … while (scope = scope.parent)`, `if (_ = assertCallable(f))` are
      // everywhere in real code and are always deliberate — a condition whose
      // assigned value is computed at runtime is an idiom, not a typo. Only an
      // assignment of a *constant* is reported: it makes the test unable to
      // vary (which is this rule's whole subject) and no idiom ever does it.
      const assigned = staticTruthiness(test.right);
      if (assigned === null) return false;
      if (!isBareCondition(test, source, baseParens, boundary)) return false;
      ctx.report(
        test,
        `\`=\` in a condition assigns instead of comparing — \`${snip(test)}\` assigns a constant, so the test is always ${assigned ? "truthy" : "falsy"}. Did you mean \`===\`?`,
      );
      return true;
    };

    /**
     * `if` / ternary: any constant test is dead code, truthy or falsy.
     * `outcomes` are the [always-truthy, always-falsy] consequences to report.
     */
    const checkBranch = (
      test: AstNode | null | undefined,
      baseParens: number,
      boundary: string | null,
      outcomes: [string, string],
    ): void => {
      if (!test) return;
      if (reportAssignment(test, baseParens, boundary)) return;
      const truthy = staticTruthiness(test);
      if (truthy === null) return;
      ctx.report(
        test,
        `\`${snip(test)}\` is always ${truthy ? "truthy" : "falsy"} — ${truthy ? outcomes[0] : outcomes[1]}`,
      );
    };

    /**
     * `while` / `for`: a truthy constant is the infinite-loop idiom and stays
     * silent; only a falsy constant (a body that provably never runs) reports.
     */
    const checkLoop = (
      test: AstNode | null | undefined,
      baseParens: number,
      boundary: string,
      keyword: string,
    ): void => {
      if (!test) return; // `for (;;)` — the idiomatic infinite loop.
      if (reportAssignment(test, baseParens, boundary)) return;
      if (staticTruthiness(test) === false) {
        ctx.report(test, `\`${keyword}\` condition \`${snip(test)}\` is always falsy — the loop body never runs.`);
      }
    };

    /** An expression as written, whatever the line breaks. A space inside quotes stays. */
    const textOf = (n: AstNode): string => {
      const raw = source.slice(n.start, n.end);
      return /["'`]/.test(raw) ? raw : raw.replace(/\s+/g, "");
    };

    /** `operand <operator> <fixed value>`, whichever side the value is on. */
    const fixedComparison = (n: AstNode, operators: string): FixedComparison | null => {
      if (n.type !== "BinaryExpression" || (n.operator !== operators && n.operator !== `${operators}=`)) return null;
      const right = fixedValue(n.right);
      const fixed = right ?? fixedValue(n.left);
      const operand = (right ? n.left : n.right) as AstNode;
      if (!fixed || fixedValue(operand) || !isPlainRead(operand)) return null;
      return { operand, key: textOf(operand), value: fixed.value, loose: n.operator === operators };
    };

    /** `x !== "A" || x !== "B"`, `x == 5 && x == 6`: no value makes this go the other way. */
    const checkChain = (node: AstNode): void => {
      const isOr = node.operator === "||";
      if (!isOr && node.operator !== "&&") return;
      // The whole chain is read once, from its top.
      if (node.parent?.type === "LogicalExpression" && node.parent.operator === node.operator) return;
      const seen = new Map<string, FixedComparison[]>();
      for (const operand of chainOperands(node)) {
        const found = fixedComparison(operand, isOr ? "!=" : "==");
        if (!found) {
          if (seen.size > 0 && mayChangeValues(operand)) seen.clear();
          continue;
        }
        const before = seen.get(found.key) ?? [];
        const other = before.find((b) => !canEqualBoth(b.value, found.value, b.loose || found.loose));
        if (other) {
          const what = snip(found.operand);
          ctx.report(
            node,
            isOr
              ? `This is always true: \`${what}\` cannot be both ${shown(other.value)} and ${shown(found.value)}, so it differs from at least one of them. To leave both values out, join the two checks with \`&&\`.`
              : `This is always false: \`${what}\` cannot be both ${shown(other.value)} and ${shown(found.value)} at once. To accept either value, join the two checks with \`||\`.`,
            { recommendation: isOr ? "Join the checks with `&&`: the value must differ from the first and from the second." : "Join the checks with `||`: the value may be either one." },
          );
          return;
        }
        seen.set(found.key, [...before, found]);
      }
    };

    /** `typeof x === undefined`, without the quotes. */
    const unquotedTypeofs: AstNode[] = [];

    /** Does another operand of the same `||` or `&&` give the answer this one cannot? */
    const isCoveredBeside = (node: AstNode, subject: AstNode, typeName: unknown): boolean => {
      let top = node.parent;
      if (top?.type !== "LogicalExpression" || !isPlainRead(subject)) return false;
      const operator = top.operator;
      while (top!.parent?.type === "LogicalExpression" && top!.parent.operator === operator) top = top!.parent;
      const key = textOf(subject);
      const beside = chainOperands(top!).filter((n) => n !== node);
      // An array is an "object", so asking for both lets arrays in as intended.
      if (typeof typeName === "string") {
        return typeName === "array" && operator === "||" && node.operator.startsWith("=") && beside.some((n) => n.type === "BinaryExpression" && n.operator.startsWith("=") && n.left.type === "UnaryExpression" && n.left.operator === "typeof" && textOf(n.left.argument) === key && fixedValue(n.right)?.value === "object");
      }
      // A name that may not exist at all would throw in the next test.
      if (operator !== "&&" || !node.operator.startsWith("!") || (subject.type === "Identifier" && !ctx.scope.resolveIdentifier(subject))) return false;
      return beside.some((n) => {
        if (n.start < node.end) return false;
        const compared = fixedComparison(n, "==");
        return compared ? compared.key === key && compared.value != null : isPlainRead(n) && textOf(n) === key;
      });
    };

    /** `state.db == undefined;`: compared, and the answer dropped. */
    const checkStatement = (node: AstNode): void => {
      const test = node.expression as AstNode;
      if (test?.type !== "BinaryExpression" || !EQUALITY.has(test.operator)) return;
      const isTarget = TYPO_CAPABLE_TARGETS.has(test.left.type) && !test.operator.startsWith("!");
      ctx.report(
        test,
        `\`${snip(test)}\` compares and throws the answer away, so this line does nothing.${isTarget ? ` \`${snip(test.left)}\` keeps its old value: \`=\` was probably meant.` : ""}`,
        { recommendation: isTarget ? "Write `=` if the value should be set, or remove the line." : "Use the result of the comparison, or remove the line." },
      );
    };

    /** `if (a) … else if (b) … else if (a) …`: the last one is never reached. */
    const checkRepeatedBranch = (node: AstNode): void => {
      // The chain is read once, from its first `if`.
      if (node.parent?.type === "IfStatement" && node.parent.alternate === node) return;
      const seen = new Map<string, AstNode>();
      for (let at: AstNode | null | undefined = node; at?.type === "IfStatement"; at = at.alternate) {
        const test = at.test as AstNode;
        // A call may answer differently the second time, and may change what is read next.
        if (mayChangeValues(test)) return;
        const key = textOf(test);
        const before = seen.get(key);
        if (before && staticTruthiness(test) === null) {
          const line = source.slice(0, before.start).split("\n").length;
          ctx.report(
            test,
            `This branch never runs: \`${snip(test)}\` is the same test as on line ${line}, and that branch takes every such case.`,
            { recommendation: "Correct the value one of the two tests compares with, or merge the two branches." },
          );
        } else seen.set(key, test);
      }
    };

    /** `typeof x == "Number"` and `a.id === a.id`. */
    const checkComparison = (node: AstNode): void => {
      if (!EQUALITY.has(node.operator)) return;
      const { left, right } = node as { left: AstNode; right: AstNode } & AstNode;
      const typeOf = [left, right].find((n) => n.type === "UnaryExpression" && n.operator === "typeof");
      if (typeOf) {
        const other = fixedValue(typeOf === left ? right : left);
        if (!other || (typeof other.value === "string" && TYPEOF_RESULTS.has(other.value))) return;
        if (isCoveredBeside(node, typeOf.argument as AstNode, other.value)) return;
        if (typeof other.value !== "string") {
          unquotedTypeofs.push(node);
          return;
        }
        ctx.report(
          node,
          `\`typeof\` never gives ${JSON.stringify(other.value)}, so this is always ${node.operator.startsWith("=") ? "false" : "true"}. It answers only "undefined", "object", "boolean", "number", "string", "function", "symbol" or "bigint", as lower-case text.`,
          { recommendation: TYPEOF_FIX },
        );
        return;
      }
      if (!node.operator.startsWith("=")) return;
      if (unwrapChain(left)?.type !== "MemberExpression" || unwrapChain(right)?.type !== "MemberExpression") return;
      if (textOf(left) !== textOf(right) || !isPlainRead(left)) return;
      if (isTestFile(ctx.program, ctx.normalizedFilePath)) return;
      ctx.report(
        node,
        `\`${snip(left)}\` is compared with itself, so this is true for every value except NaN. One side was probably meant to read another object.`,
        { recommendation: "Read one side from the object you meant to compare with. To test for NaN, use `Number.isNaN(x)`." },
      );
    };

    /** `if (!list.indexOf(x)) list.push(x)`: a missing item is never added. */
    const checkMembership = (node: AstNode): void => {
      if (node.operator !== "!") return;
      const call = unwrapChain(node.argument);
      if (call?.type !== "CallExpression" || call.callee?.type !== "MemberExpression" || getMethodName(call) !== "indexOf") return;
      const args = call.arguments as AstNode[];
      if (args.length !== 1) return;
      // What runs when the test holds: the `if` around it, or the right side of `&&`.
      let guarded: AstNode | null = null;
      for (let at = node, parent = node.parent; parent && !guarded; at = parent, parent = parent.parent) {
        if (parent.type === "IfStatement" && parent.test === at) guarded = parent.consequent as AstNode;
        else if (parent.type !== "LogicalExpression" || parent.operator !== "&&") return;
        else if (parent.left === at && parent.parent?.type === "ExpressionStatement") guarded = parent.right as AstNode;
      }
      if (!guarded) return;
      const [list, item] = [textOf(call.callee.object as AstNode), textOf(args[0]!)];
      const adds = (n: AstNode): boolean =>
        n.type === "CallExpression" &&
        n.callee?.type === "MemberExpression" &&
        ["push", "unshift"].includes(getMethodName(n) ?? "") &&
        textOf(n.callee.object as AstNode) === list &&
        (n.arguments as AstNode[]).length === 1 &&
        textOf((n.arguments as AstNode[])[0]!) === item;
      if (!adds(guarded) && !findDescendant(guarded, adds)) return;
      ctx.report(
        node,
        `This test is backwards. \`indexOf\` gives -1 for a missing item and 0 for the first one, so \`${snip(node)}\` is true only when the item is already first in the list: a missing item is never added.`,
        { recommendation: "Use `!list.includes(x)`, or `list.indexOf(x) === -1`." },
      );
    };

    return {
      // One habit, one finding: a file that forgets the quotes does so everywhere.
      "Program:exit": () => {
        const [first, ...more] = unquotedTypeofs;
        if (!first) return;
        const count = more.length === 0 ? "" : ` ${more.length} more ${more.length === 1 ? "test in this file has" : "tests in this file have"} the same mistake.`;
        ctx.report(
          first,
          `\`${snip(first)}\` is always ${first.operator.startsWith("=") ? "false" : "true"}: \`typeof\` gives text, such as "undefined" in quotes, so the test guards nothing.${count}`,
          { recommendation: TYPEOF_FIX },
        );
      },
      LogicalExpression: checkChain,
      BinaryExpression: checkComparison,
      UnaryExpression: checkMembership,
      ExpressionStatement: checkStatement,
      IfStatement: (node) => {
        checkRepeatedBranch(node);
        checkBranch(node.test, 1, "if", [
          "the guard is dead and the branch always runs.",
          "the branch never runs.",
        ]);
      },
      // A ternary test can only *be* an assignment when it is already
      // parenthesized (`(x = f()) ? a : b`), i.e. always deliberate — so the
      // assignment check is off here (`null`) and only constants are reported.
      ConditionalExpression: (node) =>
        checkBranch(node.test, 0, null, [
          "this ternary always yields its first arm.",
          "this ternary always yields its second arm.",
        ]),
      WhileStatement: (node) => checkLoop(node.test, 1, "while", "while"),
      ForStatement: (node) => checkLoop(node.test, 0, ";", "for"),
      DoWhileStatement: (node) => {
        const test = node.test as AstNode | null | undefined;
        if (!test) return;
        if (reportAssignment(test, 1, "while")) return;
        // `do … while (true)` is an infinite loop; `do … while (false)` guarding a
        // `break`/`continue` is the breakable-block idiom. Report only the
        // do-nothing wrapper.
        if (staticTruthiness(test) === false && !hasEarlyExit(node.body)) {
          ctx.report(
            test,
            `\`do … while\` condition \`${snip(test)}\` is always falsy — the body runs exactly once, so the loop does nothing.`,
          );
        }
      },
    };
  },
});
