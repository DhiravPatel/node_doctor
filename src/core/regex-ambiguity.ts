/**
 * Exponential-backtracking detection for JavaScript regular expressions.
 *
 * "A quantifier inside a quantified group" is the folklore ReDoS test, and it is
 * wrong in both directions. `/^\d+(,\d+)*$/` has that shape and is linear — the
 * comma leaves exactly one way to split any input. `/^(a|a)*$/` does not have it
 * and is exponential. What makes a backtracking engine explode is AMBIGUITY: a
 * loop that can consume the same text in two different ways, so every repetition
 * doubles the number of paths to retry once the match fails.
 *
 * That property is decidable. The pattern is compiled to an NFA whose states are
 * its character positions. It is exponentially ambiguous exactly when some
 * position can return to itself, reading one word, along two different paths
 * (Weber & Seidl, 1991) — found here as a cycle in the product of the automaton
 * with itself that leaves the diagonal.
 *
 * Ambiguity only costs anything if the match can then FAIL, so a loop after
 * which the pattern unconditionally accepts (`/(a+)+/`) is not reported.
 *
 * Everything not modelled — lookarounds, backreferences and boundaries inside a
 * loop, `\p{…}`, inline modifiers, oversized patterns — yields null: a missed
 * finding rather than a guess. Polynomial backtracking (`/\s+$/`) is out of scope.
 */

type Range = readonly [number, number];
type CharSet = readonly Range[];

type Node =
  | { t: "set"; set: CharSet }
  | { t: "seq"; items: Node[] }
  | { t: "alt"; items: Node[] }
  | { t: "rep"; item: Node; min: number; max: number }
  /** A zero-width condition: anchor, boundary, lookaround, backreference. */
  | { t: "cond" };

export interface AmbiguityWitness {
  /** Text that drives the engine to the start of the ambiguous loop. */
  prefix: string;
  /** Text the loop can consume in two ways; repeating it doubles the work. */
  pump: string;
}

const MAX_CHAR = 0x10ffff;
/** Counted repetitions are unrolled up to this many copies, then clamped. */
const MAX_UNROLL = 12;
const MAX_POSITIONS = 400;
const MAX_STEPS = 1_000_000;

/** Thrown for anything outside the model; never escapes this module. */
class Unsupported extends Error {}

// ── character sets ──────────────────────────────────────────────────────────

const normalize = (ranges: Range[]): CharSet => {
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Array<[number, number]> = [];
  for (const [lo, hi] of sorted) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
};

const negate = (set: CharSet): CharSet => {
  const out: Range[] = [];
  let next = 0;
  for (const [lo, hi] of set) {
    if (lo > next) out.push([next, lo - 1]);
    next = hi + 1;
  }
  if (next <= MAX_CHAR) out.push([next, MAX_CHAR]);
  return out;
};

/** The first shared character, preferring a printable one for the witness. */
const intersect = (a: CharSet, b: CharSet): number | null => {
  let found: number | null = null;
  for (const [al, ah] of a) {
    for (const [bl, bh] of b) {
      const lo = Math.max(al, bl);
      const hi = Math.min(ah, bh);
      if (lo > hi) continue;
      if (hi >= 0x21 && lo <= 0x7e) return Math.max(lo, 0x21);
      found ??= lo;
    }
  }
  return found;
};

const DIGIT: CharSet = [[0x30, 0x39]];
const WORD: CharSet = [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
const SPACE: CharSet = [
  [0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a],
  [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff],
];
const LINE_END: CharSet = [[0x0a, 0x0a], [0x0d, 0x0d], [0x2028, 0x2029]];
const ANY: CharSet = [[0, MAX_CHAR]];

const CLASS_ESCAPES: Record<string, CharSet> = {
  d: DIGIT, D: negate(DIGIT), w: WORD, W: negate(WORD), s: SPACE, S: negate(SPACE),
};
const CONTROL_ESCAPES: Record<string, number> = { n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, f: 0x0c, 0: 0 };

/** Add the other ASCII case of every letter, for the `i` flag. */
const foldCase = (set: CharSet): CharSet => {
  const out: Range[] = [...set];
  for (const [lo, hi] of set) {
    const upper: Range = [Math.max(lo, 0x41), Math.min(hi, 0x5a)];
    if (upper[0] <= upper[1]) out.push([upper[0] + 32, upper[1] + 32]);
    const lower: Range = [Math.max(lo, 0x61), Math.min(hi, 0x7a)];
    if (lower[0] <= lower[1]) out.push([lower[0] - 32, lower[1] - 32]);
  }
  return normalize(out);
};

// ── parser ──────────────────────────────────────────────────────────────────

const parse = (source: string, flags: string): Node => {
  if (flags.includes("v")) throw new Unsupported();
  const unicode = flags.includes("u");
  const ignoreCase = flags.includes("i");
  const chars = unicode ? [...source] : source.split("");
  let i = 0;

  const makeSet = (set: CharSet): Node => ({ t: "set", set: ignoreCase ? foldCase(set) : set });

  const hex = (length: number): number | null => {
    const text = chars.slice(i, i + length).join("");
    if (text.length !== length || !/^[0-9a-f]+$/i.test(text)) return null;
    i += length;
    return Number.parseInt(text, 16);
  };

  /** After a backslash: a class, or one literal character. */
  const escapeSet = (): CharSet => {
    const c = chars[i++];
    if (c === undefined) throw new Unsupported();
    const cls = CLASS_ESCAPES[c];
    if (cls) return cls;
    if ((c === "p" || c === "P") && unicode) throw new Unsupported();
    let code: number | null = CONTROL_ESCAPES[c] ?? null;
    if (c === "x") code = hex(2);
    if (c === "u") {
      if (unicode && chars[i] === "{") throw new Unsupported();
      code = hex(4);
    }
    if (c === "c") throw new Unsupported();
    code ??= c.codePointAt(0)!;
    return [[code, code]];
  };

  const parseClass = (): CharSet => {
    const negated = chars[i] === "^";
    if (negated) i++;
    const ranges: Range[] = [];
    const member = (): CharSet => {
      const c = chars[i++];
      if (c === undefined) throw new Unsupported();
      if (c === "\\") {
        if (chars[i] === "b") {
          i++;
          return [[0x08, 0x08]];
        }
        return escapeSet();
      }
      const code = c.codePointAt(0)!;
      return [[code, code]];
    };
    while (chars[i] !== "]") {
      const from = member();
      if (chars[i] === "-" && chars[i + 1] !== undefined && chars[i + 1] !== "]") {
        const isSingle = from.length === 1 && from[0]![0] === from[0]![1];
        const dash = i++;
        const to = member();
        if (isSingle && to.length === 1 && to[0]![0] === to[0]![1]) {
          ranges.push([from[0]![0], to[0]![0]]);
          continue;
        }
        // `[\w-.]`: the dash is a literal member.
        i = dash + 1;
        ranges.push(...from, [0x2d, 0x2d]);
        continue;
      }
      ranges.push(...from);
    }
    i++; // the closing bracket
    const set = normalize(ranges);
    if (!negated) return set;
    // Fold before negating: `[^a]` with `i` excludes `A` too.
    return negate(ignoreCase ? foldCase(set) : set);
  };

  const parseGroup = (): Node => {
    if (chars[i] !== "?") return parseAlternatives();
    const rest = chars.slice(i, i + 3).join("");
    if (rest.startsWith("?:")) {
      i += 2;
      return parseAlternatives();
    }
    const isLook = rest.startsWith("?=") || rest.startsWith("?!") || rest === "?<=" || rest === "?<!";
    if (isLook) {
      i += rest[1] === "<" ? 3 : 2;
      parseAlternatives();
      return { t: "cond" };
    }
    if (rest.startsWith("?<")) {
      while (chars[i] !== undefined && chars[i] !== ">") i++;
      i++;
      return parseAlternatives();
    }
    throw new Unsupported(); // inline modifiers
  };

  const parseAtom = (): Node => {
    const c = chars[i++]!;
    if (c === "(") {
      const body = parseGroup();
      if (chars[i++] !== ")") throw new Unsupported();
      return body;
    }
    if (c === "[") return { t: "set", set: ignoreCase ? foldCase(parseClass()) : parseClass() };
    if (c === ".") return { t: "set", set: flags.includes("s") ? ANY : negate(LINE_END) };
    if (c === "^" || c === "$") return { t: "cond" };
    if (c === "\\") {
      const next = chars[i];
      if (next === "b" || next === "B") {
        i++;
        return { t: "cond" };
      }
      if (next !== undefined && /[1-9]/.test(next)) {
        while (/[0-9]/.test(chars[i] ?? "")) i++;
        return { t: "cond" };
      }
      if (next === "k") throw new Unsupported();
      return makeSet(escapeSet());
    }
    const code = c.codePointAt(0)!;
    return makeSet([[code, code]]);
  };

  const parseQuantifier = (item: Node): Node => {
    let min: number;
    let max: number;
    const c = chars[i];
    if (c === "*") [min, max] = [0, Infinity];
    else if (c === "+") [min, max] = [1, Infinity];
    else if (c === "?") [min, max] = [0, 1];
    else if (c === "{") {
      const counted = /^\{(\d+)(,(\d*))?\}/.exec(chars.slice(i, i + 24).join(""));
      if (!counted) return item; // a literal brace, read as the next atom
      min = Number(counted[1]);
      max = counted[2] === undefined ? min : counted[3] ? Number(counted[3]) : Infinity;
      i += counted[0].length - 1;
    } else return item;
    i++;
    if (chars[i] === "?") i++; // laziness changes the order of paths, not their number
    return { t: "rep", item, min, max };
  };

  const parseAlternatives = (): Node => {
    const branches: Node[] = [];
    let items: Node[] = [];
    while (i < chars.length && chars[i] !== ")") {
      if (chars[i] === "|") {
        i++;
        branches.push({ t: "seq", items });
        items = [];
        continue;
      }
      items.push(parseQuantifier(parseAtom()));
    }
    branches.push({ t: "seq", items });
    return branches.length === 1 ? branches[0]! : { t: "alt", items: branches };
  };

  const root = parseAlternatives();
  if (i !== chars.length) throw new Unsupported();
  return root;
};

const hasCondition = (node: Node): boolean => {
  if (node.t === "cond") return true;
  if (node.t === "seq" || node.t === "alt") return node.items.some(hasCondition);
  return node.t === "rep" && hasCondition(node.item);
};

// ── automaton ───────────────────────────────────────────────────────────────

interface Edge {
  to: number;
  /** A zero-width condition guards this edge, so taking it can fail. */
  conditional: boolean;
}
interface Position {
  set: CharSet;
  /** The state entered after consuming one character here. */
  after: number;
}
interface Automaton {
  epsilon: Edge[][];
  /** The character position, if any, that each state reads. */
  reads: Array<number | undefined>;
  positions: Position[];
  start: number;
  accept: number;
}

const build = (root: Node): Automaton => {
  const epsilon: Edge[][] = [];
  const reads: Array<number | undefined> = [];
  const positions: Position[] = [];
  const state = (): number => {
    epsilon.push([]);
    reads.push(undefined);
    return epsilon.length - 1;
  };
  const link = (from: number, to: number, conditional = false): void => {
    epsilon[from]!.push({ to, conditional });
  };

  /** Compile `node` starting at `from`; returns the state it ends in. */
  const emit = (node: Node, from: number): number => {
    if (node.t === "set") {
      if (positions.length >= MAX_POSITIONS) throw new Unsupported();
      const read = state();
      const after = state();
      link(from, read);
      reads[read] = positions.length;
      positions.push({ set: node.set, after });
      return after;
    }
    if (node.t === "cond") {
      const to = state();
      link(from, to, true);
      return to;
    }
    if (node.t === "seq") return node.items.reduce((at, item) => emit(item, at), from);
    if (node.t === "alt") {
      const end = state();
      for (const item of node.items) {
        const branch = state();
        link(from, branch);
        link(emit(item, branch), end);
      }
      return end;
    }
    const { item, max } = node;
    const min = Math.min(node.min, MAX_UNROLL);
    let at = from;
    if (max === Infinity) {
      if (hasCondition(item)) throw new Unsupported();
      // `x{n,}` is n-1 copies followed by a loop whose body runs at least once,
      // so `x+` keeps one position and stays unambiguous.
      for (let k = 1; k < min; k++) at = emit(item, at);
      // Entering the loop and going round again are separate states: a nested
      // loop may legitimately be left and re-entered between two characters,
      // which is the second route that makes `(a*)*` explode.
      const again = state();
      const body = state();
      const end = state();
      link(again, body);
      link(again, end);
      link(at, body);
      if (min === 0) link(at, end);
      link(emit(item, body), again);
      return end;
    }
    for (let k = 0; k < min; k++) at = emit(item, at);
    const end = state();
    for (let k = 0; k < Math.min(max - node.min, MAX_UNROLL); k++) {
      link(at, end);
      const next = state();
      link(at, next);
      at = emit(item, next);
    }
    link(at, end);
    return end;
  };

  const start = state();
  const accept = emit(root, start);
  return { epsilon, reads, positions, start, accept };
};

// ── analysis ────────────────────────────────────────────────────────────────

const analyze = (automaton: Automaton): AmbiguityWitness | null => {
  const { epsilon, reads, positions, accept } = automaton;
  let steps = 0;
  const tick = (): void => {
    if (++steps > MAX_STEPS) throw new Unsupported();
  };

  /**
   * Positions readable from a state, with the number of distinct zero-width
   * routes to each (capped at 2). Two routes between the same two characters is
   * itself an ambiguity: it is what makes `(a*)*` explode. A route never revisits
   * a state, matching the engine's rule that a loop may not iterate on nothing.
   */
  const reachable = (from: number): { next: Map<number, number>; accepts: boolean } => {
    const next = new Map<number, number>();
    let accepts = false;
    const onPath = new Set<number>();
    const visit = (at: number, conditional: boolean): void => {
      tick();
      if (onPath.has(at)) return;
      if (at === accept && !conditional) accepts = true;
      const read = reads[at];
      if (read !== undefined) next.set(read, Math.min(2, (next.get(read) ?? 0) + 1));
      onPath.add(at);
      for (const edge of epsilon[at]!) visit(edge.to, conditional || edge.conditional);
      onPath.delete(at);
    };
    visit(from, false);
    return { next, accepts };
  };

  const n = positions.length;
  const follow = positions.map((p) => reachable(p.after));

  /** Everything reachable from a position in one or more characters. */
  const closure = follow.map(({ next }) => {
    const seen = new Set<number>(next.keys());
    const stack = [...seen];
    while (stack.length > 0) {
      for (const q of follow[stack.pop()!]!.next.keys()) {
        tick();
        if (!seen.has(q)) {
          seen.add(q);
          stack.push(q);
        }
      }
    }
    return seen;
  });
  const sameLoop = (p: number, q: number): boolean => closure[p]!.has(q) && closure[q]!.has(p);

  /** Shortest text that reaches position `target` from the start. */
  const prefixTo = (target: number): string => {
    const queue: Array<[number, string]> = [...reachable(automaton.start).next.keys()].map((p) => [p, ""]);
    const seen = new Set(queue.map(([p]) => p));
    for (const [p, text] of queue) {
      if (p === target) return text;
      const c = String.fromCodePoint(intersect(positions[p]!.set, positions[p]!.set) ?? 0x61);
      for (const q of follow[p]!.next.keys()) {
        if (seen.has(q)) continue;
        seen.add(q);
        queue.push([q, text + c]);
      }
    }
    return "";
  };

  for (let p = 0; p < n; p++) {
    if (!closure[p]!.has(p)) continue;
    // Once inside a loop that can stop and accept at will, the match cannot
    // fail, so nothing is ever retried.
    if (follow.some((f, q) => f.accepts && sameLoop(p, q))) continue;

    // Search pairs of positions reading the same text, both starting at `p`, for
    // a way back to (p, p) that diverged. `forked` records whether it has.
    const key = (a: number, b: number, forked: boolean): number => (a * n + b) * 2 + (forked ? 1 : 0);
    const seen = new Set<number>([key(p, p, false)]);
    const queue: Array<{ a: number; b: number; forked: boolean; text: string }> = [{ a: p, b: p, forked: false, text: "" }];
    for (const { a, b, forked, text } of queue) {
      const c = intersect(positions[a]!.set, positions[b]!.set);
      if (c === null) continue;
      const read = text + String.fromCodePoint(c);
      for (const [a2, routes] of follow[a]!.next) {
        if (!sameLoop(p, a2)) continue;
        for (const b2 of follow[b]!.next.keys()) {
          tick();
          if (!sameLoop(p, b2)) continue;
          const nowForked = forked || a2 !== b2 || (a === b && routes > 1);
          if (a2 === p && b2 === p && nowForked) return { prefix: prefixTo(p), pump: read };
          const k = key(a2, b2, nowForked);
          if (seen.has(k)) continue;
          seen.add(k);
          queue.push({ a: a2, b: b2, forked: nowForked, text: read });
        }
      }
    }
  }
  return null;
};

/**
 * A witness that `source` backtracks exponentially, or null when it does not —
 * or when the pattern uses something this analysis does not model.
 */
export const findExponentialAmbiguity = (source: string, flags = ""): AmbiguityWitness | null => {
  try {
    return analyze(build(parse(source, flags)));
  } catch (err) {
    if (err instanceof Unsupported || err instanceof RangeError) return null;
    throw err;
  }
};
