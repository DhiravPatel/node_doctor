import { defineDiagnostic } from "../../core/types.ts";
import type { AstNode, DiagnosticContext } from "../../core/types.ts";
import { findEnclosingFunction, getMethodName, isFunctionLike } from "../../core/ast.ts";
import { collectDescendants } from "../../core/walk.ts";
import { isTestFile } from "../../core/test-file.ts";
import { constInitializer } from "../../core/scope.ts";
import type { Binding } from "../../core/scope.ts";

/**
 * A local-midnight `Date` serialized as a UTC calendar date.
 *
 *   ❌ const from = new Date(y, m, 1).toISOString().split("T")[0];
 *   ❌ const to   = new Date(y, m + 1, 0).toISOString().slice(0, 10);
 *   ✅ new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
 *   ✅ format the local date locally: `${y}-${pad(m + 1)}-${pad(d)}`
 *
 * The multi-argument `Date` constructor builds an instant from LOCAL wall-clock
 * components, so `new Date(2026, 7, 1)` is midnight local time. `toISOString()`
 * renders in UTC. On any host east of Greenwich, local midnight is still the
 * previous day in UTC — so truncating to `YYYY-MM-DD` yields yesterday.
 *
 * MEASURED, running the month-range idiom under five timezones:
 *
 *   UTC                  2026-08-01 .. 2026-08-31   ← intended
 *   America/Los_Angeles  2026-08-01 .. 2026-08-31
 *   Asia/Kolkata         2026-07-31 .. 2026-08-30   ← wrong
 *   Europe/Berlin        2026-07-31 .. 2026-08-30   ← wrong
 *   Australia/Sydney     2026-07-31 .. 2026-08-30   ← wrong
 *
 * That upper bound is the expensive half. `new Date(y, m + 1, 0)` is the standard
 * idiom for "last day of this month", and the emitted bound silently EXCLUDES the
 * last day — a month-to-date report that quietly drops its final day, every
 * month, on every host with a positive offset. Nothing throws. The string is
 * well-formed and plausible, and it is correct on a UTC or US-hosted CI box,
 * which is exactly why it survives review and then misreports in production.
 *
 * PRECISION MODEL. The author's intent is unambiguous because they threw the time
 * away: a value truncated to ten characters is being used as a calendar date, and
 * a calendar date derived from local components must not be rendered in UTC.
 *
 * Both halves are required:
 *
 *   - The receiver is `new Date(a, b)` or `new Date(a, b, c)` — 2 or 3 arguments,
 *     which pins it to 00:00 local. Reached inline, or through a binding whose
 *     every initializer and assignment in the file is such a constructor.
 *   - The result is truncated to exactly the date part: `slice(0, 10)`,
 *     `substring(0, 10)`, `substr(0, 10)`, `split("T")[0]`, `split("T").shift()`,
 *     array-destructuring of that split, or `replace(/T.*​/, "")`.
 *
 * Three more ways to the same wrong day, each found in the corpus:
 *
 *   - `day.setHours(0, 0, 0, 0)` moves any date to local midnight, so it is the
 *     same instant the constructor would have built.
 *   - `const ymd = (d: Date) => d.toISOString().slice(0, 10)` called as
 *     `ymd(new Date(y, m, 1))`. Reported once per formatter, at the first such call.
 *   - `d.toISOString().slice(0, 10) + " " + d.getHours() + …` joins a UTC date to a
 *     local clock. At 02:00 in India it stamps today's time on yesterday's date.
 *
 * Silent, each tied to a case found in the corpus rather than imagined:
 *
 *   - **Four or more arguments.** `new Date(y, m, d, 23, 59, 59, 999)` is the
 *     end-of-day bound and is CORRECT under a positive offset. The arity gate
 *     excludes it.
 *   - **Relative shifts.** `const end = new Date(start); end.setDate(start.getDate() + n)`
 *     preserves whatever UTC-date offset the base already had, so it is not a
 *     defect. Twenty-five such sites were flagged by an earlier pass, read, and
 *     the whole `setDate`/`setMonth`/`setFullYear`/`setTime` branch removed. Any
 *     such mutation on the binding silences it.
 *   - **`Date.UTC(...)`** — 414 uses in the corpus, and the correct idiom sits
 *     next door to a defect in the same codebase. Never fires.
 *   - **`new Date()` and `new Date(someString)`** — deliberate UTC-today, left
 *     alone. This is why one line of a file can fire while the line below it,
 *     using `today.toISOString().split("T")[0]`, stays silent.
 *   - **An untruncated `toISOString()`** is a full UTC instant used as a query
 *     bound, which is correct.
 *   - A shadowed `Date`, and test files.
 *
 * **AND the project must not DECLARE a UTC deployment** (`disabledWhen: ["tz:utc"]`).
 * An adversarial review refuted an earlier version of this rule with a
 * counter-example rather than an argument: two of its findings sat in a project
 * whose own `.env` line 1 is `TZ=UTC`, where the emitted string is correct and
 * flagging it reports working code. Capability detection now reads `TZ=` from a
 * root `.env`/`Dockerfile`/compose file, and a declared UTC deployment turns the
 * rule off entirely. Conflicting declarations prove nothing and are treated as
 * undeclared — both corpus projects that pin `ENV TZ=Asia/Kolkata` in a
 * Dockerfile also ship a `.env` saying `TZ=UTC`, and which wins at runtime
 * depends on whether the dotenv loader runs before the first `Date`.
 *
 * On a project that declares nothing, this still fires, and that is deliberate:
 * unlike a value that is simply correct, this code is CONTINGENTLY correct. It
 * produces the right string on today's host and the wrong one the moment the
 * service moves east — the defect is latent rather than absent. Severity is
 * `warn`, not `error`, to say exactly that.
 */

/** Mutators that re-base the instant, preserving whatever offset it had. */
const REBASING_MUTATORS = new Set([
  "setDate",
  "setMonth",
  "setFullYear",
  "setTime",
  "setUTCDate",
  "setUTCMonth",
  "setUTCFullYear",
]);

/** Setters that change the time of day, so the date is no longer at local midnight. */
const CLOCK_SETTERS = new Set([
  "setHours",
  "setMinutes",
  "setSeconds",
  "setMilliseconds",
  "setTime",
  "setUTCHours",
  "setUTCMinutes",
  "setUTCSeconds",
  "setUTCMilliseconds",
]);

/** Serializers that render in UTC. */
const UTC_SERIALIZERS = new Set(["toISOString", "toJSON"]);

/**
 * Test and fixture paths, alongside `isTestFile`.
 *
 * That helper demands proof — a runner import, or a test path AND real test
 * declarations — so a `.test.ts` holding only date helpers is correctly not
 * "provably a test". Here the path alone is enough: an off-by-one calendar date
 * in a fixture misreports nothing.
 */
const TEST_OR_FIXTURE =
  /(^|[/\\])(__tests__|tests?|spec|fixtures?|mocks?|seed|seeds)[/\\]|[.-](test|spec|fixture|mock|seed)\.[cm]?[jt]sx?$/i;

const literalNumber = (node: AstNode | null | undefined): number | null =>
  node?.type === "Literal" && typeof node.value === "number" ? node.value : null;

/** `.slice(0, 10)` keeps the date, `.slice(0, 7)` the month. */
const cutsTo = (call: AstNode, length: number): boolean => {
  const args = (call.arguments as AstNode[] | undefined) ?? [];
  return /^(?:slice|substring|substr)$/.test(getMethodName(call) ?? "") && args.length === 2 && literalNumber(args[0]) === 0 && literalNumber(args[1]) === length;
};

/** `new Date(y, m, 1)`, `new Date(y, m)`: one day earlier is another month. Any other day is still the same one. */
const isFirstOfMonth = (raw: AstNode | null | undefined, scope: DiagnosticContext["scope"]): boolean => {
  const made = raw?.type === "Identifier" ? constInitializer(scope.resolveIdentifier(raw)) : raw;
  const args = made?.type === "NewExpression" ? (made.arguments as AstNode[]) : [];
  return args.length === 2 || (args.length === 3 && literalNumber(args[2]) === 1);
};

/** `new Date(a, b)` / `new Date(a, b, c)` — local wall-clock midnight. */
const isLocalMidnightConstruction = (node: AstNode | null | undefined): boolean => {
  if (!node || node.type !== "NewExpression") return false;
  const callee = node.callee as AstNode | undefined;
  if (callee?.type !== "Identifier" || callee.name !== "Date") return false;
  const count = ((node.arguments as AstNode[] | undefined) ?? []).length;
  // `new Date(now.setHours(0, 0, 0, 0))`
  if (count === 1) {
    const only = (node.arguments as AstNode[])[0]!;
    return only.type === "CallExpression" && zeroesLocalClock(only);
  }
  // 0/1 args is a UTC-today or parsed instant; 4+ pins a wall-clock time on
  // purpose and is correct under a positive offset.
  return count === 2 || count === 3;
};

/** `d.setHours(0, 0, 0, 0)`: local midnight, whatever `d` was. */
const zeroesLocalClock = (call: AstNode): boolean => {
  const args = (call.arguments as AstNode[] | undefined) ?? [];
  return getMethodName(call) === "setHours" && args.length > 0 && args.every((a) => literalNumber(a) === 0);
};

/** The identifier a method is called on, as in `day.setHours(…)`. */
const receiverIdentifier = (call: AstNode): AstNode | null => {
  const callee = call.callee as AstNode | undefined;
  const object = callee?.type === "MemberExpression" ? (callee.object as AstNode) : null;
  return object?.type === "Identifier" ? object : null;
};

/**
 * Is this `toISOString()` call truncated to exactly the `YYYY-MM-DD` part?
 * That truncation is the proof the value is being used as a calendar date.
 */
const truncatesToDatePart = (isoCall: AstNode, scope: DiagnosticContext["scope"]): boolean => {
  const end = isoCall.parent?.parent as AstNode | undefined;
  if (end?.type === "CallExpression" && cutsTo(end, 7)) return isFirstOfMonth(isoCall.callee.object as AstNode | undefined, scope);
  const member = isoCall.parent as AstNode | undefined;
  if (member?.type !== "MemberExpression" || member.object !== isoCall) return false;
  const property = member.property as AstNode | undefined;
  if (property?.type !== "Identifier") return false;
  const outerCall = member.parent as AstNode | undefined;
  if (outerCall?.type !== "CallExpression" || outerCall.callee !== member) return false;
  const args = (outerCall.arguments as AstNode[] | undefined) ?? [];
  const method = String(property.name);

  if (method === "slice" || method === "substring" || method === "substr") {
    return cutsTo(outerCall, 10);
  }

  if (method === "replace") {
    const pattern = args[0];
    // `replace(/T.*/, "")` — strip everything from the time separator on.
    return pattern?.type === "Literal" && typeof pattern.regex?.pattern === "string" && /^T\./.test(pattern.regex.pattern);
  }

  if (method === "split") {
    const separator = args[0];
    if (separator?.type !== "Literal" || separator.value !== "T") return false;
    const after = outerCall.parent as AstNode | undefined;
    // `.split("T")[0]`
    if (
      after?.type === "MemberExpression" &&
      after.object === outerCall &&
      after.computed === true &&
      literalNumber(after.property as AstNode) === 0
    ) {
      return true;
    }
    // `.split("T").shift()`
    if (
      after?.type === "MemberExpression" &&
      after.object === outerCall &&
      after.computed !== true &&
      (after.property as AstNode | undefined)?.type === "Identifier" &&
      String((after.property as AstNode).name) === "shift"
    ) {
      return true;
    }
    // `const [datePart] = …split("T")`
    if (after?.type === "VariableDeclarator" && after.init === outerCall) {
      return (after.id as AstNode | undefined)?.type === "ArrayPattern";
    }
    return false;
  }

  return false;
};

const DAY_MS = 86_400_000;

/** `7 * 86400000`, `weeks * 7 * DAY_MS`: a whole number of days, whatever the names in it hold. */
const isWholeDays = (node: AstNode, scope: DiagnosticContext["scope"]): boolean => {
  let fixed = 1;
  const read = (n: AstNode): void => {
    const held = n.type === "Identifier" ? constInitializer(scope.resolveIdentifier(n)) : n;
    if (held?.type === "BinaryExpression" && held.operator === "*") {
      read(held.left);
      read(held.right);
    } else fixed *= held ? (literalNumber(held) ?? 1) : 1;
  };
  read(node);
  return fixed !== 0 && fixed % DAY_MS === 0;
};

export const noLocalDateAsIsoDatestring = defineDiagnostic({
  id: "no-local-date-as-iso-datestring",
  title: "Local-midnight Date rendered as a UTC calendar date, giving the previous day",
  severity: "warn",
  category: "Bugs",
  confidence: "high",
  tags: ["correctness", "timezone", "date"],
  // Silent on any project that DECLARES a UTC deployment, where this code is
  // exactly right. See the `tz:utc` note in the precision model.
  disabledWhen: ["tz:utc"],
  recommendation:
    "Build the instant in UTC — `new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10)` — or format the local date locally without going through UTC. `new Date(y, m, d)` is midnight LOCAL, and `toISOString()` renders UTC, so east of Greenwich the truncated date is the previous day. The `new Date(y, m + 1, 0)` \"last day of the month\" idiom is the costly one: the bound it produces silently excludes the last day.",
  create: (ctx) => {
    let inert: boolean | null = null;
    /** Every write to a variable: `true` puts it at local midnight, `false` does anything else. */
    let writes: Map<Binding, Array<{ node: AstNode; midnight: boolean }>> | null = null;

    const collectWrites = (): Map<Binding, Array<{ node: AstNode; midnight: boolean }>> => {
      const found = new Map<Binding, Array<{ node: AstNode; midnight: boolean }>>();
      const add = (target: AstNode | null | undefined, node: AstNode, midnight: boolean): void => {
        const binding = target?.type === "Identifier" ? ctx.scope.resolveIdentifier(target) : null;
        if (!binding) return;
        const list = found.get(binding);
        if (list) list.push({ node, midnight });
        else found.set(binding, [{ node, midnight }]);
      };
      for (const node of collectDescendants(ctx.program, () => true)) {
        if (node.type === "VariableDeclarator") {
          const init = node.init as AstNode | null | undefined;
          const loop = node.parent?.parent;
          // `let from;` holds nothing yet. `for (const day of days)` holds anything.
          const isLoopVariable = (loop?.type === "ForOfStatement" || loop?.type === "ForInStatement") && loop.left === node.parent;
          if (init || isLoopVariable) add(node.id as AstNode, node, isLocalMidnightConstruction(init));
        } else if (node.type === "AssignmentExpression") {
          add(node.left as AstNode, node, node.operator === "=" && isLocalMidnightConstruction(node.right as AstNode));
        } else if (node.type === "CallExpression") {
          const method = getMethodName(node);
          // A re-basing mutation preserves the existing offset, so it proves nothing.
          if (method !== null && (REBASING_MUTATORS.has(method) || CLOCK_SETTERS.has(method))) {
            add(receiverIdentifier(node), node, zeroesLocalClock(node));
          }
        }
      }
      return found;
    };

    /**
     * Was the clock set to local midnight on the way to this read, with nothing setting
     * it again? Moving the DAY afterwards keeps it at midnight. The reset has to sit in
     * a block around the read, or it may not have run.
     */
    const zeroedBefore = (binding: Binding, read: AstNode, hops: number): boolean => {
      const all = writes!.get(binding) ?? [];
      const fn = findEnclosingFunction(read);
      const reset = all.findLast((w) => {
        if (w.node.start > read.start || findEnclosingFunction(w.node) !== fn) return false;
        // `const monday = new Date(today)` starts where `today` stands.
        const isCopy = w.node.type === "VariableDeclarator" && w.node.init && !w.midnight && isLocalMidnight(w.node.init as AstNode, hops);
        if (!isCopy && (!w.midnight || w.node.type !== "CallExpression" || w.node.parent?.type !== "ExpressionStatement")) return false;
        const block = w.node.parent!.parent as AstNode;
        for (let n: AstNode | null | undefined = read; n; n = n.parent) if (n === block) return true;
        return false;
      });
      if (!reset) return false;
      return !all.some((w) => {
        if (w === reset || w.midnight || w.node.start < reset.node.start) return false;
        return !/^set(?:UTC)?(?:Date|Month|FullYear)$/.test(getMethodName(w.node) ?? "");
      });
    };

    /** The date that `new Date(…)` copies: `today`, `today.getTime()`, or either moved by whole days. */
    const midnightCopied = (raw: AstNode): AstNode | null => {
      if (raw.type === "BinaryExpression" && (raw.operator === "+" || raw.operator === "-")) {
        return isWholeDays(raw.right, ctx.scope) && raw.left.type === "CallExpression" ? midnightCopied(raw.left) : null;
      }
      if (raw.type === "CallExpression") return getMethodName(raw) === "getTime" ? receiverIdentifier(raw) : null;
      return raw.type === "Identifier" ? raw : null;
    };

    /** Is this expression provably a date at local midnight? */
    const isLocalMidnight = (node: AstNode | null | undefined, hops = 4): boolean => {
      // A shadowed `Date` is not the built-in.
      if (!node || hops === 0 || ctx.scope.getBinding("Date", node)) return false;
      if (isLocalMidnightConstruction(node)) return true;
      if (node.type === "NewExpression" && node.callee?.name === "Date" && node.arguments.length === 1) {
        const from = midnightCopied(node.arguments[0] as AstNode);
        return from !== null && isLocalMidnight(from, hops - 1);
      }
      if (node.type !== "Identifier") return false;
      const binding = ctx.scope.resolveIdentifier(node);
      if (!binding) return false;
      writes ??= collectWrites();
      if (zeroedBefore(binding, node, hops - 1)) return true;
      // A parameter, or one name of a destructuring, is whatever the caller passed.
      if (binding.declNode.parent?.type !== "VariableDeclarator" || binding.declNode.parent.id !== binding.declNode) return false;
      const all = writes.get(binding) ?? [];
      return all.some((w) => w.node.type !== "CallExpression") && all.every((w) => w.midnight);
    };

    /** The parameter position a one-date formatter serializes, when `date` is one it never changes. */
    const formattedParameter = (date: AstNode, fn: AstNode): number => {
      if (date.type !== "Identifier") return -1;
      const binding = ctx.scope.resolveIdentifier(date);
      if (!binding) return -1;
      writes ??= collectWrites();
      if (writes.has(binding)) return -1;
      return ((fn.params as AstNode[]) ?? []).findIndex((p) => (p.type === "AssignmentPattern" ? p.left : p) === binding.declNode);
    };

    /** Every call in this file that runs `fn` by its name, or by `this.name` in its class. */
    const callsOf = (fn: AstNode): AstNode[] => {
      const holder = fn.parent as AstNode | undefined;
      const member = holder?.type === "MethodDefinition" || holder?.type === "PropertyDefinition" ? holder : null;
      if (member) {
        const cls = member.parent?.parent as AstNode | undefined;
        if (!cls || member.computed) return [];
        return collectDescendants(cls, (n) => {
          const callee = n.type === "CallExpression" ? (n.callee as AstNode) : null;
          if (callee?.type !== "MemberExpression" || callee.computed || callee.property?.name !== member.key?.name) return false;
          return member.static
            ? callee.object?.type === "Identifier" && callee.object.name === cls.id?.name
            : callee.object?.type === "ThisExpression";
        });
      }
      const id = (fn.type === "FunctionDeclaration" ? fn.id : holder?.type === "VariableDeclarator" ? holder.id : null) as AstNode | null;
      const binding = id?.type === "Identifier" ? ctx.scope.getBinding(String(id.name), holder ?? fn) : null;
      if (!binding || binding.initNode !== fn) return [];
      return collectDescendants(
        ctx.program,
        (n) => n.type === "CallExpression" && n.callee?.type === "Identifier" && n.callee.name === id!.name && ctx.scope.resolveIdentifier(n.callee) === binding,
      );
    };

    /** `date.getHours()` on the same date, in the function that also cut its UTC day off. */
    const readsLocalClock = (date: AstNode, fn: AstNode): boolean => {
      const binding = date.type === "Identifier" ? ctx.scope.resolveIdentifier(date) : null;
      if (!binding) return false;
      writes ??= collectWrites();
      // Shifted by hand first (`d.setMinutes(d.getMinutes() - offset)`): no longer one plain instant.
      if ((writes.get(binding) ?? []).some((w) => w.node.type !== "VariableDeclarator")) return false;
      return collectDescendants(fn, (n) => n.type === "CallExpression", isFunctionLike).some((n) => {
        if (getMethodName(n) !== "getHours") return false;
        const from = receiverIdentifier(n);
        return from !== null && ctx.scope.resolveIdentifier(from) === binding;
      });
    };

    const reported = new Set<AstNode>();
    /** One wrong date put in five filters is one mistake: report where it is first read. */
    const alreadyReported = (date: AstNode): boolean => {
      let origin = date;
      const binding = date.type === "Identifier" ? ctx.scope.resolveIdentifier(date) : null;
      if (binding) origin = (writes?.get(binding) ?? []).findLast((w) => w.node.start < date.start)?.node ?? date;
      if (reported.has(origin)) return true;
      reported.add(origin);
      return false;
    };

    const reportMidnight = (node: AstNode, date: AstNode, method: string, what: string): void => {
      if (alreadyReported(date)) return;
      if (cutsTo(node.parent?.parent as AstNode, 7)) {
        ctx.report(
          node,
          `${what} is midnight **local** time on the first of a month, and \`.${method}()\` renders **UTC**, so east of Greenwich this is the PREVIOUS month: in India \`new Date(2026, 7, 1)\` gives \`2026-07\`. Everything keyed by it is one month off. It looks right on a UTC machine. Use \`Date.UTC(…)\`, or build the key from \`getFullYear()\` and \`getMonth() + 1\`.`,
        );
        return;
      }
      ctx.report(
        node,
        `${what} is midnight **local** time, and \`.${method}()\` renders **UTC** — so east of Greenwich this truncates to the PREVIOUS day. Measured on the month-range idiom: \`Asia/Kolkata\`, \`Europe/Berlin\` and \`Australia/Sydney\` all produced \`2026-07-31 .. 2026-08-30\` where \`2026-08-01 .. 2026-08-31\` was meant. The \`new Date(y, m + 1, 0)\` form is the costly one — the bound silently excludes the last day of the month. Nothing throws, and it is correct on a UTC or US-hosted CI box, which is why it survives review. Use \`Date.UTC(…)\`, or format the local date without going through UTC.`,
      );
    };

    return {
      Program: () => {
        inert =
          !/\.to(?:ISOString|JSON)\b/.test(ctx.sourceText) ||
          isTestFile(ctx.program, ctx.normalizedFilePath) ||
          TEST_OR_FIXTURE.test(ctx.normalizedFilePath);
      },

      CallExpression: (node) => {
        if (inert !== false) return;
        const method = getMethodName(node);
        if (method === null || !UTC_SERIALIZERS.has(method)) return;
        if (!truncatesToDatePart(node, ctx.scope)) return;

        const callee = node.callee as AstNode | undefined;
        if (callee?.type !== "MemberExpression") return;
        const receiver = callee.object as AstNode | undefined;
        if (!receiver) return;

        if (isLocalMidnight(receiver)) {
          reportMidnight(
            node,
            receiver,
            method,
            receiver.type === "Identifier"
              ? `\`${receiver.name}\``
              : receiver.type === "NewExpression" && (receiver.arguments as AstNode[]).length < 2
                ? "This date, copied from one at local midnight,"
                : "`new Date(…)` with 2–3 arguments",
          );
          return;
        }

        const fn = findEnclosingFunction(node);
        if (!fn) return;

        if (readsLocalClock(receiver, fn)) {
          ctx.report(
            node,
            `The date here comes from \`.${method}()\`, which is UTC, and the hours come from \`.getHours()\`, which is local. East of Greenwich they disagree after midnight: at 02:00 in India the result is today's time on yesterday's date, for five and a half hours every day. It looks right on a UTC machine. Read both from the same clock: \`getFullYear()\`, \`getMonth() + 1\` and \`getDate()\` with \`getHours()\`, or the full ISO string.`,
          );
          return;
        }

        const index = formattedParameter(receiver, fn);
        if (index === -1) return;
        const given = callsOf(fn)
          .map((call) => ({ call, date: ((call.arguments as AstNode[] | undefined) ?? [])[index] }))
          .filter(({ date }) => isLocalMidnight(date));
        const [first] = given;
        if (!first) return;
        // One formatter is one place to fix, however many dates go through it.
        const line = ctx.sourceText.slice(0, node.start).split("\n").length;
        const more = given.length > 1 ? `, like ${given.length - 1} more given to it in this file,` : "";
        reportMidnight(first.call, first.date!, method, `The date given to this formatter (it calls \`.${method}()\` on line ${line})${more}`);
      },
    };
  },
});
