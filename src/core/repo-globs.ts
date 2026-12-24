/**
 * File patterns written by the scanned repository: `ignore` in a config, npm and
 * pnpm workspaces, `exports` in a package.json.
 *
 * The glob library expands braces before matching and turns `*` into a backtracking
 * regex. `{a,b}` written 24 times is 16 million patterns, and `*a*a*a…` against one
 * long file name does not finish. Real patterns are nowhere near these limits.
 */

import { noticeOnce } from "./notice.ts";

const MAX_LENGTH = 500;
const MAX_ALTERNATIVES = 200;
const MAX_STARS_PER_SEGMENT = 4;
const MAX_DEEP_STARS = 4;

/** Upper bound on what the braces of a pattern expand to. */
const alternatives = (glob: string): number => {
  let total = 1;
  for (const [, body] of glob.matchAll(/\{([^{}]*)/g)) {
    const range = /^(-?\d+|\w)\.\.(-?\d+|\w)/.exec(body!);
    total *= range ? (/\d\d/.test(body!) ? Infinity : 62) : 1;
  }
  // Commas anywhere, so nesting and unbalanced braces are counted too.
  for (const part of glob.split("{").slice(1)) total *= part.split(",").length;
  return total;
};

const isReasonable = (glob: string): boolean =>
  glob.length <= MAX_LENGTH &&
  alternatives(glob) <= MAX_ALTERNATIVES &&
  // `+(…)`, `*(…)`, `@(…)`, `!(…)`: one is fine, one inside another can backtrack forever.
  !/[+*?@!]\([^)]*[+*?@!]\(/.test(glob) &&
  (glob.match(/[+*?@!]\(/g)?.length ?? 0) <= 2 &&
  (glob.match(/\*\*/g)?.length ?? 0) <= MAX_DEEP_STARS &&
  glob.split("/").every((segment) => (segment.replace(/\*+/g, "*").match(/\*/g)?.length ?? 0) <= MAX_STARS_PER_SEGMENT);

/** `globs` without the ones that could stall the scan. Each one dropped is announced. */
export const repositoryGlobs = (globs: readonly string[], source: string): string[] =>
  globs.filter((glob) => {
    if (isReasonable(glob)) return true;
    noticeOnce(`ignoring a pattern in ${source} that is too complex to match safely: ${glob.slice(0, 80)}`);
    return false;
  });
