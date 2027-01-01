import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode } from "../../core/types.ts";
import { findAncestor, getCalleeName, isFunctionLike, unwrapChain } from "../../core/ast.ts";
import { collectDescendants } from "../../core/walk.ts";
import { isTestFile } from "../../core/test-file.ts";
import { constInitializer, type Binding } from "../../core/scope.ts";

/**
 * A month added by mutating the month field alone, with nothing bounding the
 * day-of-month.
 *
 *   ❌ const end = new Date(start);
 *      end.setMonth(end.getMonth() + durationMonths);   // Jan 31 + 1 → Mar 2
 *   ✅ const day = d.getDate();
 *      d.setDate(1);
 *      d.setMonth(d.getMonth() + n);
 *      d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
 *
 * `setMonth` writes the month field and leaves the day where it was. When the
 * target month is shorter than that day, the surplus spills into the month AFTER
 * the one intended. MEASURED, running each case:
 *
 *   new Date(2024, 0, 31).setMonth(m + 1)   → Sat Mar 02 2024   (skips February)
 *   new Date(2024, 2, 31).setMonth(m - 1)   → Sat Mar 02 2024   (moves FORWARD)
 *   new Date(2024, 4, 31).setMonth(m + 1)   → Mon Jul 01 2024   (June has 30)
 *
 * Note the second line: subtracting a month from March 31 lands two days LATER
 * than where it started. There is no direction in which this is safe, and it is
 * not only a February problem.
 *
 * The cost is not cosmetic. The true positives found in the corpus are dates
 * written to a database that then govern money: `credit_payment_service.ts`
 * computes a service-period end and a credit expiry this way (five sites),
 * `renewal_activation_service.ts` computes the new subscription expiry and
 * returns it as `toISOString().split("T")[0]`, and `AutoPayController` computes
 * the next charge date of a MONTHLY mandate — so a mandate taken out on the 31st
 * charges on the 2nd of the following month. Nothing throws, the value is a
 * well-formed date, and it is correct for 27 days of every month, which is
 * exactly why it survives review and then misbills in production.
 *
 * PRECISION MODEL. The corpus contains this defect AND two hand-written correct
 * implementations of the fix, in production code by the same organization. Both
 * correct ones must stay silent, and every silencer below is taken from a site
 * that was read rather than imagined:
 *
 *   - **Pre-normalized day.** `d.setDate(1)` before the shift makes the overflow
 *     impossible. `ReconciliationService.addMonths` does exactly this, with a
 *     comment naming the trap, then clamps back with
 *     `setDate(Math.min(day, lastDayOfMonth))`. Any `setDate`/`setUTCDate` with a
 *     literal day of 1–28 earlier in the same function silences the call.
 *   - **Post-clamped day.** `RazorpayWebhookService.addMonths` shifts first and
 *     repairs after — `if (date.getDate() !== d) date.setDate(0)`, which rolls
 *     back to the last day of the intended month (verified: Jan 31 plus one
 *     month, then `setDate(0)`, is Feb 29). Any day write on the same binding
 *     AFTER the shift, whatever its argument, is a deliberate day fixup.
 *   - **Two-argument form.** `setMonth(m, 1)` sets month and day atomically, so
 *     there is no intermediate day to overflow.
 *   - **A day that provably cannot overflow.** `new Date(y, m, <1–28>)`, or
 *     `new Date("2026-03-01")` / `` new Date(`${month}-01`) `` whose literal text
 *     carries the day — the `${month}-01` form appears four times in one
 *     controller. Followed one hop through a copy, because the month-boundary
 *     idiom is written `monthStart.setDate(1); const monthEnd = new
 *     Date(monthStart); monthEnd.setMonth(monthEnd.getMonth() + 1)`.
 *   - **React state that only ever holds a first of the month.** A calendar keeps
 *     `useState(() => new Date(y, m, 1))` and every `setCurrentMonth(…)` in the file
 *     passes another first, or the same date shifted. All of them are read: one
 *     `setCurrentMonth(new Date())` and the shift is reported again.
 *   - **Test and fixture paths**, where a date two days off misreports nothing.
 *   - **The start of a window that ends now.** "The last three months" for a list or a
 *     report begins two days later than it could, and nobody can tell. Silent only when the
 *     months are taken off a fresh `new Date()` and every use of the result says "from here
 *     on": `{ gte: d }`, `>= '${d}'`, `row.at >= d`, `{ from: d, to: today }`, or a parameter
 *     before the one that holds today. Anything else may be a stored date, a due date or the
 *     name of a month, which a shift on the 31st skips, and is reported.
 *
 * The same overflow without a variable to shift is reported too:
 * `new Date(today).setMonth(today.getMonth() + n)`, and the constructor form
 * `new Date(d.getFullYear(), d.getMonth() + n, d.getDate())`.
 *
 * Deliberately NOT covered, each measured rather than assumed:
 *
 *   - **A receiver that is not a plain identifier** (`this.date.setMonth(...)`),
 *     because the clamp checks are keyed by BINDING identity rather than by name
 *     — the same choice, for the same reason, as the taint pass. Name-keyed
 *     matching would let a `d` in one function silence a `d` in another.
 *   - **`setFullYear`**, which has the identical defect on Feb 29 (verified:
 *     `new Date(2024, 1, 29)` shifted a year forward is Mar 1 2025) and the
 *     identical fix. It was implemented, measured across the corpus, and cut: 23
 *     production sites, of which 16 were year-over-year reporting windows in a
 *     single controller where a one-day drift once every four years governs
 *     nothing, against 5 that mattered. The month case triggers on three days of
 *     most months; the year case on one day in 1,461. Three of the five valuable
 *     year sites sit within four lines of a month site this rule already
 *     reports, so the file surfaces anyway.
 *
 * Complements `no-local-date-as-iso-datestring`, which deliberately removed its
 * `setMonth`/`setFullYear` branch: that rule is about rendering a local-midnight
 * instant in UTC, this one is about the shift itself being wrong in any zone.
 */

const MONTH_SET = new Set(["setMonth", "setUTCMonth"]);
const MONTH_GET = new Set(["getMonth", "getUTCMonth"]);
const DAY_SET = new Set(["setDate", "setUTCDate"]);

const DAY_GET = new Set(["getDate", "getUTCDate"]);

const OVERFLOWS =
  "`setMonth` writes the month and leaves the day where it was, so a date on the 29th–31st overflows into the month AFTER the one intended — Jan 31 plus one month is Mar 2, and March 31 minus one month is also Mar 2. Nothing here bounds the day, so the shift goes wrong on the last days of a month whenever the target month is shorter.";

/** Paths where an off-by-two calendar date misreports nothing. */
const TEST_OR_FIXTURE =
  /(^|[/\\])(__tests__|tests?|spec|fixtures?|mocks?|seed|seeds|testing)[/\\]|[.-](test|spec|fixture|mock|seed)\.[cm]?[jt]sx?$/i;

/** A day-of-month that exists in every month, so it can never overflow. */
const isSafeDay = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 28;

const literalNumber = (node: AstNode | null | undefined): number | null =>
  node?.type === "Literal" && typeof node.value === "number" ? node.value : null;

/** The non-computed method name of a member call, or null. */
const memberMethod = (callee: AstNode | null | undefined): string | null => {
  if (!callee || callee.type !== "MemberExpression" || callee.computed) return null;
  const property = callee.property as AstNode | undefined;
  return property?.type === "Identifier" ? String(property.name) : null;
};

/**
 * The day-of-month carried by a date STRING, or null.
 *
 * `new Date("2026-03-01")` and `` new Date(`${month}-01`) `` both pin the day in
 * their literal text. Only the static quasis are read, and they are joined with a
 * separator so a day can never be forged across an interpolation — `` `${y}-${m}-` ``
 * followed by `01` must not read as "-01".
 */
const stringLiteralDay = (node: AstNode | null | undefined): number | null => {
  let text: string | null = null;
  if (node?.type === "Literal" && typeof node.value === "string") text = node.value;
  else if (node?.type === "TemplateLiteral") {
    const quasis = (node.quasis as AstNode[] | undefined) ?? [];
    text = quasis.map((q) => String(q.value?.cooked ?? q.value?.raw ?? "")).join(" ");
  }
  if (text === null) return null;
  const match = text.match(/-(\d{1,2})(?:[T\s]|$)/);
  return match ? Number.parseInt(match[1]!, 10) : null;
};

/** `useState(…)` or `React.useState(…)`. */
const isUseState = (node: AstNode | null | undefined): boolean =>
  node?.type === "CallExpression" && (node.callee?.name === "useState" || memberMethod(node.callee as AstNode) === "useState");

/** `{ gte: d }`, `{ $gt: d }`. */
const LOWER_BOUND = /^\$?gte?$/;
const START_NAME = /^(?:(?:from|start|since)(?:_?(?:date|time|day|at))?|date_?(?:from|start))$/i;
const END_NAME = /^(?:(?:to|till?|until|end)(?:_?(?:date|time|day|at))?|date_?(?:to|end))$/i;
/** Text right before the value: `created_at >= '`, `BETWEEN '`, `&from=`. */
const BEFORE_LOWER_BOUND = /(?:>=?\s*(?:\w+\(\s*)?|\bBETWEEN\s+)['"]?$|[?&](?:from|start|since)\w*=$/i;
/** The same moment written another way. */
const SAME_MOMENT = /^(?:toISOString|toJSON|getTime|valueOf|toString|split|slice|substring|replace|format)$/;
const DATE_PARTS = /^get(?:UTC)?(?:FullYear|Month|Date)$/;
const CLOCK_SET = /^set(?:UTC)?(?:Hours|Minutes|Seconds|Milliseconds)$/;
/** `formatDate(d)`, `iso(d)`, `toYmd(d)`, `dayjs(d)`. */
const WRITES_DATE = /(?:^|\.)(?:\w*(?:iso|ymd|date|day|format)\w*|String|moment)$/i;

interface DayWrite {
  call: AstNode;
  argument: AstNode | undefined;
}

export const noUnclampedMonthShift = defineDiagnostic({
  id: "no-unclamped-month-shift",
  title: "Month shifted without bounding the day, so end-of-month dates overflow into the next month",
  severity: "warn",
  category: "Bugs",
  confidence: "high",
  tags: ["correctness", "date", "billing"],
  recommendation:
    "Bound the day around the shift. Set it to 1 first so the overflow cannot happen, then restore it clamped to the target month's length: `const day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n); d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()))`. The shorter repair-after form works too: `d.setMonth(d.getMonth() + n); if (d.getDate() !== day) d.setDate(0)`. `new Date(y, m + n, d)` is NOT a fix — it overflows identically.",
  create: (ctx) => {
    let inert: boolean | null = null;
    /** Every `setDate`/`setUTCDate` in the file, keyed by the binding it targets. */
    const dayWrites = new Map<Binding, DayWrite[]>();

    const ownerOf = (node: AstNode): AstNode => findAncestor(node, isFunctionLike) ?? ctx.program;

    /**
     * Does this binding's initializer prove a day that cannot overflow?
     *
     * `depth` bounds the copy chain — `new Date(monthStart)` where `monthStart`
     * is itself normalized is the month-boundary idiom, and one hop covers it
     * without turning this into an unbounded alias analysis.
     */
    const provesSafeDay = (binding: Binding | null, depth: number): boolean => {
      if (!binding || depth > 2) return false;
      const init = binding.initNode;
      if (isUseState(init)) return stateIsFirstOfMonth(binding);
      if (!init || init.type !== "NewExpression") return false;
      const callee = init.callee as AstNode | undefined;
      if (callee?.type !== "Identifier" || callee.name !== "Date") return false;

      const args = (init.arguments as AstNode[] | undefined) ?? [];
      if (args.length >= 3) return isSafeDay(literalNumber(args[2]));
      if (args.length === 1) {
        const day = stringLiteralDay(args[0]);
        if (day !== null) return isSafeDay(day);
        if (args[0]?.type === "Identifier") {
          const source = ctx.scope.resolveIdentifier(args[0]);
          if (!source) return false;
          // A copy of a binding that was itself normalized before the copy.
          for (const write of dayWrites.get(source) ?? []) {
            if (write.call.start < init.start && isSafeDay(literalNumber(write.argument))) return true;
          }
          return provesSafeDay(source, depth + 1);
        }
      }
      return false;
    };

    /** `new Date(y, m, 1)`, or an arrow that returns one: `useState(() => { …; return new Date(y, m, 1); })`. */
    const buildsSafeDay = (value: AstNode | null | undefined): boolean => {
      if (isFunctionLike(value)) {
        const body = value!.body as AstNode;
        if (body.type !== "BlockStatement") return buildsSafeDay(body);
        const returns = collectDescendants(body, (n) => n.type === "ReturnStatement", isFunctionLike);
        return returns.length > 0 && returns.every((r) => !!r.argument && !isFunctionLike(r.argument) && buildsSafeDay(r.argument as AstNode));
      }
      const args = value?.type === "NewExpression" && value.callee?.name === "Date" ? (value.arguments as AstNode[]) : [];
      return args.length >= 3 && isSafeDay(literalNumber(args[2]));
    };

    const stateIsFirstOfMonth = (state: Binding): boolean => {
      const pattern = state.declNode.parent;
      if (pattern?.type !== "ArrayPattern" || pattern.elements[0] !== state.declNode) return false;
      if (!buildsSafeDay((state.initNode!.arguments as AstNode[])[0])) return false;
      if (dayWrites.has(state)) return false;
      const setter = pattern.elements[1] as AstNode | null;
      if (!setter) return true;
      if (setter.type !== "Identifier") return false;
      const setterBinding = ctx.scope.resolveIdentifier(setter);
      /** `new Date(month.setMonth(month.getMonth() + 1))`: the same day, moved by months. */
      const shiftsItself = (value: AstNode | undefined): boolean => {
        const only = value?.type === "NewExpression" && value.callee?.name === "Date" && value.arguments.length === 1 ? (value.arguments[0] as AstNode) : null;
        if (only?.type !== "CallExpression" || !MONTH_SET.has(memberMethod(only.callee as AstNode) ?? "") || only.arguments.length !== 1) return false;
        const from = only.callee.object as AstNode;
        return from.type === "Identifier" && ctx.scope.resolveIdentifier(from) === state;
      };
      // Handed to a child component, or called with anything else, it may hold any day.
      return collectDescendants(ctx.program, (n) => n.type === "Identifier" && n.name === setter.name && n !== setter).every((use) => {
        if (ctx.scope.resolveIdentifier(use) !== setterBinding) return true;
        const call = use.parent as AstNode;
        // `month.setMonth(…)` is the method of a date, not a setter of the same name.
        if (call.type === "MemberExpression" && call.property === use && !call.computed) return true;
        if (call.type !== "CallExpression" || call.callee !== use) return false;
        const value = (call.arguments as AstNode[])[0];
        return !isFunctionLike(value) && (buildsSafeDay(value) || shiftsItself(value));
      });
    };

    /** The variable whose own month or day this reads: `d` in `d.getMonth()`. */
    const readFrom = (node: AstNode | null | undefined, getters: Set<string>): Binding | null => {
      if (node?.type !== "CallExpression" || !getters.has(memberMethod(node.callee as AstNode) ?? "")) return null;
      const from = (node.callee as AstNode).object as AstNode | undefined;
      return from?.type === "Identifier" ? ctx.scope.resolveIdentifier(from) : null;
    };

    /** The variable whose month `x.getMonth() + n` starts from. */
    const shiftedFrom = (shift: AstNode | undefined): Binding | null =>
      shift?.type === "BinaryExpression" && (shift.operator === "+" || shift.operator === "-")
        ? (readFrom(shift.left as AstNode, MONTH_GET) ?? readFrom(shift.right as AstNode, MONTH_GET))
        : null;

    /** Is the variable that ends up holding this expression given a day afterwards? */
    const isRepairedLater = (node: AstNode): boolean => {
      const holder = findAncestor(node, (n) => n.type === "VariableDeclarator" || n.type === "AssignmentExpression" || isFunctionLike(n));
      const target = (holder?.type === "VariableDeclarator" ? holder.id : holder?.type === "AssignmentExpression" ? holder.left : null) as AstNode | null;
      const binding = target?.type === "Identifier" ? ctx.scope.resolveIdentifier(target) : null;
      return binding !== null && (dayWrites.get(binding) ?? []).some((w) => w.call.start > node.start);
    };

    /** Was the day of the date these parts come from pinned before they were read? */
    const startsOnSafeDay = (source: Binding, node: AstNode): boolean =>
      provesSafeDay(source, 0) ||
      (dayWrites.get(source) ?? []).some((w) => w.call.start < node.start && ownerOf(w.call) === ownerOf(node) && isSafeDay(literalNumber(w.argument)));

    /** Made from the clock alone: `new Date()`, `new Date(now)`, `partsOf(new Date())`. */
    const isNow = (raw: AstNode | null | undefined, hops = 10): boolean => {
      const n = unwrapChain(raw);
      if (!n || hops === 0) return false;
      const all = (parts: AstNode[]): boolean => {
        const open = parts.filter((p) => p.type !== "Literal");
        return open.length > 0 && open.every((p) => isNow(p, hops - 1));
      };
      switch (n.type) {
        case "Identifier": {
          const binding = ctx.scope.resolveIdentifier(n);
          const given = binding?.declNode.parent;
          // `(now = new Date()) =>`
          if (binding?.kind === "param") return given?.type === "AssignmentPattern" && given.left === binding.declNode && isNow(given.right as AstNode, hops - 1);
          return isNow(constInitializer(binding), hops - 1);
        }
        case "MemberExpression":
          return !n.computed && isNow(n.object as AstNode, hops);
        case "BinaryExpression":
          return all([n.left as AstNode, n.right as AstNode]);
        case "NewExpression":
          return n.callee?.name === "Date" && ((n.arguments as AstNode[]).length === 0 || all(n.arguments as AstNode[]));
        case "CallExpression": {
          if (getCalleeName(n) === "Date.now") return true;
          const on = unwrapChain(n.callee as AstNode)!;
          return all(n.arguments as AstNode[]) || (on.type === "MemberExpression" && (n.arguments as AstNode[]).every((a) => a.type === "Literal") && isNow(on.object as AstNode, hops));
        }
        default:
          return false;
      }
    };

    /** Is every read of this variable, after the shift, the start of a window? */
    const onlyStartsWindow = (binding: Binding, shift: AstNode, hops: number): boolean => {
      const reads = collectDescendants(ctx.program, (n) => n.type === "Identifier" && n.name === binding.name && n !== binding.declNode && ctx.scope.resolveIdentifier(n) === binding).filter((n) => {
        if (n.start >= shift.start && n.end <= shift.end) return false;
        const p = n.parent!;
        // `previous = …` writes, `d.setHours(0, 0, 0, 0)` adjusts.
        return !(p.type === "AssignmentExpression" && p.left === n) && !(p.type === "MemberExpression" && p.object === n && CLOCK_SET.test(memberMethod(p) ?? ""));
      });
      return reads.length > 0 && reads.every((n) => startsWindow(n, hops));
    };

    /** Does this value say only "from here on"? */
    const startsWindow = (value: AstNode, hops = 4): boolean => {
      const p = value.parent as AstNode | null | undefined;
      if (!p || hops === 0) return false;
      switch (p.type) {
        case "ChainExpression":
        case "ParenthesizedExpression":
        case "TSAsExpression":
        case "TSNonNullExpression":
        case "LogicalExpression":
          return startsWindow(p, hops);
        case "ConditionalExpression":
          return p.test !== value && startsWindow(p, hops);
        case "MemberExpression": {
          if (p.object !== value) return false;
          if (p.computed) return startsWindow(p, hops); // `.split("T")[0]`
          const call = p.parent as AstNode;
          const method = memberMethod(p) ?? "";
          if (call.type !== "CallExpression" || call.callee !== p) return false;
          // `slice(0, 7)` keeps the month, and a month can be the wrong one.
          if (SAME_MOMENT.test(method)) return !(call.arguments as AstNode[]).some((a) => literalNumber(a) === 7 || literalNumber(a) === 4) && startsWindow(call, hops);
          if (!DATE_PARTS.test(method)) return false;
          // `ymd(d.getFullYear(), d.getMonth() + 1, d.getDate())`: the three together are the date.
          const isWhole = (n: AstNode): boolean => n.type === "CallExpression" && WRITES_DATE.test(getCalleeName(n) ?? "") && hasDayOf(n, value);
          let written = call.parent as AstNode | null | undefined;
          while (written && /^(?:Call|Binary|Member)Expression$/.test(written.type) && !isWhole(written)) written = written.parent as AstNode | null | undefined;
          return !!written && isWhole(written) && startsWindow(written, hops);
        }
        case "NewExpression":
          return p.callee?.name === "Date" && p.arguments.length === 1 && startsWindow(p, hops);
        case "CallExpression": {
          const args = p.arguments as AstNode[];
          const at = args.indexOf(value);
          const name = getCalleeName(p) ?? "";
          const method = memberMethod(p.callee as AstNode);
          if (at > 0 && /^>=?$/.test(String(args[at - 1]!.value))) return true; // `.where("at", ">=", d)`
          if (at === 1 && /(?:^|\.)gte?$/.test(name)) return true;
          // `params.push(from, until)`, or beside the text that has `>= ?` in it.
          if (method === "push") return endsNow(args[at + 1]) || followsLowerBound(p);
          return args.length === 1 && WRITES_DATE.test(name) && startsWindow(p, hops);
        }
        case "ArrayExpression": {
          const next = (p.elements as (AstNode | null)[])[(p.elements as (AstNode | null)[]).indexOf(value) + 1];
          return endsNow(next);
        }
        case "Property": {
          const key = String(p.key?.name ?? p.key?.value ?? "");
          if (p.value !== value || p.computed) return false;
          if (LOWER_BOUND.test(key)) return true;
          const names = (p.parent!.properties as AstNode[]).map((q) => String(q.key?.name ?? q.key?.value ?? ""));
          const user = p.parent!.parent;
          const isStored = user?.type === "CallExpression" && /^(?:create|insert|save|update|upsert|set)/i.test(memberMethod(user.callee as AstNode) ?? "");
          return START_NAME.test(key) && names.some((n) => END_NAME.test(n)) && !isStored;
        }
        case "BinaryExpression":
          if (/^>=?$/.test(p.operator)) return p.right === value;
          if (/^<=?$/.test(p.operator)) return p.left === value;
          return p.operator === "+" && p.right === value && BEFORE_LOWER_BOUND.test(lastText(p.left as AstNode));
        case "TemplateLiteral": {
          const before = String((p.quasis as AstNode[])[(p.expressions as AstNode[]).indexOf(value)]?.value?.cooked ?? "");
          return BEFORE_LOWER_BOUND.test(before);
        }
        case "VariableDeclarator":
        case "AssignmentExpression": {
          const name = (p.type === "VariableDeclarator" ? p.id : p.operator === "=" ? p.left : null) as AstNode | null;
          if (name?.type === "MemberExpression" && !name.computed) return LOWER_BOUND.test(String(name.property?.name));
          const binding = name?.type === "Identifier" ? ctx.scope.resolveIdentifier(name) : null;
          return !!binding && (p.type === "AssignmentExpression" || p.init === value) && onlyStartsWindow(binding, p, hops - 1);
        }
        default:
          return false;
      }
    };

    /** Is the day of the same date read in here too? */
    const hasDayOf = (within: AstNode, date: AstNode): boolean =>
      collectDescendants(within, (n) => DAY_GET.has(memberMethod(n) ?? "") && n.object?.type === "Identifier" && n.object.name === date.name).length > 0;

    /** `today`, also where the caller may replace it: `let until = new Date().toISOString();`. */
    const endsNow = (next: AstNode | null | undefined): boolean => isNow(next) || (next?.type === "Identifier" && isNow(ctx.scope.resolveIdentifier(next)?.initNode));

    /** The last literal text of a concatenation. */
    const lastText = (n: AstNode): string => {
      if (n.type === "BinaryExpression") return lastText(n.right as AstNode);
      if (n.type === "TemplateLiteral") return String((n.quasis as AstNode[]).at(-1)?.value?.cooked ?? "");
      return typeof n.value === "string" ? n.value : "";
    };

    /** ``where.push("created_at >= ?"); params.push(from);`` */
    const followsLowerBound = (push: AstNode): boolean => {
      const statement = push.parent as AstNode;
      const block = statement.parent as AstNode;
      const before = block?.type === "BlockStatement" ? (block.body as AstNode[])[(block.body as AstNode[]).indexOf(statement) - 1] : null;
      const added = before?.type === "ExpressionStatement" ? unwrapChain(before.expression as AstNode) : null;
      const text = added?.type === "CallExpression" && memberMethod(added.callee as AstNode) === "push" ? lastText((added.arguments as AstNode[]).at(-1)!) : "";
      return />=?\s*\?\s*$/.test(text);
    };

    return {
      Program: (root) => {
        // Every form this judges reads a month.
        inert = !ctx.sourceText.includes("Month") || isTestFile(ctx.program, ctx.normalizedFilePath) || TEST_OR_FIXTURE.test(ctx.normalizedFilePath);
        if (inert) return;
        for (const call of collectDescendants(
          root,
          (n) => n.type === "CallExpression" && DAY_SET.has(memberMethod(n.callee as AstNode) ?? ""),
        )) {
          const receiver = (call.callee as AstNode).object as AstNode | undefined;
          if (receiver?.type !== "Identifier") continue;
          const binding = ctx.scope.resolveIdentifier(receiver);
          if (!binding) continue;
          const entry: DayWrite = { call, argument: ((call.arguments as AstNode[] | undefined) ?? [])[0] };
          const list = dayWrites.get(binding);
          if (list) list.push(entry);
          else dayWrites.set(binding, [entry]);
        }
      },

      CallExpression: (node) => {
        if (inert !== false) return;
        const callee = node.callee as AstNode | undefined;
        const method = memberMethod(callee);
        if (method === null || !MONTH_SET.has(method)) return;

        const args = (node.arguments as AstNode[] | undefined) ?? [];
        // `setMonth(m, 1)` writes month and day together — nothing overflows.
        if (args.length >= 2) return;

        const shift = args[0];
        if (!shift || shift.type !== "BinaryExpression") return;
        if (shift.operator !== "+" && shift.operator !== "-") return;

        const receiver = (callee as AstNode).object as AstNode | undefined;
        // `new Date(today).setMonth(today.getMonth() + n)`: a copy, shifted where it is made.
        if (receiver?.type === "NewExpression" && receiver.callee?.name === "Date" && receiver.arguments.length === 1) {
          const copied = receiver.arguments[0] as AstNode;
          const source = copied.type === "Identifier" ? ctx.scope.resolveIdentifier(copied) : null;
          if (!source || shiftedFrom(shift) !== source || startsOnSafeDay(source, node) || isRepairedLater(node)) return;
          if (shift.operator === "-" && isNow(copied) && startsWindow(node)) return;
          ctx.report(node, OVERFLOWS);
          return;
        }
        if (receiver?.type !== "Identifier") return;
        const binding = ctx.scope.resolveIdentifier(receiver);
        if (!binding) return;

        // One side must read the SAME binding's own month: this is a shift
        // relative to itself, not an assignment of an independently computed month.
        const readsOwnMonth = (side: AstNode | null | undefined): boolean => {
          if (!side || side.type !== "CallExpression") return false;
          if (!MONTH_GET.has(memberMethod(side.callee as AstNode) ?? "")) return false;
          const from = (side.callee as AstNode).object as AstNode | undefined;
          return from?.type === "Identifier" && ctx.scope.resolveIdentifier(from) === binding;
        };
        if (!readsOwnMonth(shift.left as AstNode) && !readsOwnMonth(shift.right as AstNode)) return;

        // A day write on the same binding in the same function: a literal 1–28
        // BEFORE makes the overflow impossible, and anything AFTER is a repair.
        const owner = ownerOf(node);
        for (const write of dayWrites.get(binding) ?? []) {
          if (ownerOf(write.call) !== owner) continue;
          if (write.call.start > node.start) return;
          if (isSafeDay(literalNumber(write.argument))) return;
        }

        if (provesSafeDay(binding, 0)) return;
        if (shift.operator === "-" && isNow(receiver) && onlyStartsWindow(binding, node, 4)) return;

        ctx.report(node, OVERFLOWS);
      },

      // `new Date(d.getFullYear(), d.getMonth() + n, d.getDate())` asks for the same missing day.
      NewExpression: (node) => {
        if (inert !== false || node.callee?.type !== "Identifier" || node.callee.name !== "Date") return;
        const args = node.arguments as AstNode[];
        if (args.length < 3) return;
        const source = shiftedFrom(args[1]);
        if (!source || readFrom(args[2], DAY_GET) !== source) return;
        if (startsOnSafeDay(source, node) || isRepairedLater(node)) return;
        if (args[1]!.operator === "-" && isNow(constInitializer(source)) && startsWindow(node)) return;
        ctx.report(
          node,
          "This asks for the same day number in another month, and `Date` rolls a day that does not exist into the month AFTER: from Jan 31, one month on is Mar 2 or 3, not the end of February. Bound the day to the length of the target month.",
        );
      },
    };
  },
});
