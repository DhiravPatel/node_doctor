/**
 * Local, transparent, published scoring (§12). No network call, no hidden model.
 * The formula is pure and reproducible by hand; the weights live in one block so
 * they can be tuned in one place.
 *
 * ## Two penalties, and the larger one counts
 *
 * DENSITY is weighted findings per 1,000 lines. Alone it called a 700,000-line backend with
 * 64 open errors "100, healthy", and one with 963 security errors "83, healthy": enough clean
 * code dilutes anything. An injection is no safer for the lines around it, so OPEN ERRORS
 * count too, whatever the size. That penalty grows with the logarithm, so the first error
 * costs most and a large project is not at 0 for having forty. Warnings count by density
 * only, and so does code that nothing calls.
 *
 * A project with an open error is never "healthy", whatever its number.
 */

import type { Category, Finding, Severity } from "./types.ts";
import { CATEGORIES } from "./types.ts";

/** Weight tables. Change scoring here and nowhere else. */
export const SEVERITY_WEIGHTS: Record<Severity, number> = {
  error: 3,
  warn: 1,
};

export const CATEGORY_WEIGHTS: Record<Category, number> = {
  Security: 2.0,
  Reliability: 1.5,
  Bugs: 1.5,
  Performance: 1.0,
  Maintainability: 0.5,
};

/** Weighted points per kLOC that map to a full 100-point penalty. */
export const DENSITY_AT_ZERO = 100;

/** Points taken each time the open errors double. */
export const ERROR_PENALTY = 10;

/** The weight of the mildest usual error, one of Performance: the unit the doubling counts in. */
export const ERROR_UNIT = 3;

/**
 * Raised when the same findings get another score. A ratchet file records it, so a floor
 * pinned under an older formula is not compared with a number that means something else.
 */
export const SCORE_MODEL = 2;

export type ScoreLabel = "healthy" | "needs work" | "critical";

export interface ScoreResult {
  score: number;
  label: ScoreLabel;
  weighted: number;
  perThousandLines: number;
  byCategory: Record<Category, number>;
}

/** The weight of a single finding. */
export const findingWeight = (severity: Severity, category: Category): number =>
  SEVERITY_WEIGHTS[severity] * CATEGORY_WEIGHTS[category];

const labelFor = (score: number, openErrors: number): ScoreLabel =>
  score >= 75 && openErrors === 0 ? "healthy" : score >= 50 ? "needs work" : "critical";

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Run the scoring model on a finding set. */
export const calculateScore = (
  findings: readonly Finding[],
  opts: { totalLines: number },
): ScoreResult => {
  const totalLines = Math.max(opts.totalLines, 1);

  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;
  let weighted = 0;
  let openErrors = 0;

  for (const d of findings) {
    weighted += findingWeight(d.severity, d.category);
    byCategory[d.category] += 1;
    if (d.severity === "error" && !d.uncalled) openErrors += findingWeight(d.severity, d.category);
  }

  const perThousandLines = (weighted / totalLines) * 1000;
  const density = (perThousandLines / DENSITY_AT_ZERO) * 100;
  const errors = ERROR_PENALTY * Math.log2(1 + openErrors / ERROR_UNIT);
  const score = Math.max(0, Math.round(100 - Math.max(density, errors)));

  return {
    score,
    label: labelFor(score, openErrors),
    weighted: round2(weighted),
    perThousandLines: round2(perThousandLines),
    byCategory,
  };
};
