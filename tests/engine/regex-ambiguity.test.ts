/**
 * `findExponentialAmbiguity` claims a regex explodes. That is a claim about V8,
 * so the positives are checked against V8: the generated witness is run and must
 * take exponentially longer as it grows.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { findExponentialAmbiguity } from "../../src/core/regex-ambiguity.ts";

/** Pump until one match takes 50ms. Exponential patterns get there within 40 repeats. */
const explodes = (source: string, flags: string, prefix: string, pump: string): boolean => {
  const re = new RegExp(source, flags);
  return ["\u0000", "!", "\n"].some((suffix) => {
    for (let repeats = 2; repeats <= 40; repeats++) {
      const text = prefix + pump.repeat(repeats) + suffix;
      const started = performance.now();
      re.test(text);
      if (performance.now() - started > 50) return true;
    }
    return false;
  });
};

const EXPONENTIAL: Array<[source: string, flags?: string]> = [
  ["^(\\w+)*$"],
  ["^(.*)*$"],
  ["^(a+)+$"],
  ["^(a*b*)*$"],
  ["(x+x+)+y"],
  ["^(?:a{1,3})*$"],
  // No nested quantifier at all — the shape test this replaced missed these.
  ["^(a|a)*$"],
  ["^(a|ab|b)*$"],
  ["^(?:[a-z]|[A-Z])*$", "i"],
  // From the corpus: a member-invitation form and an image-URL helper.
  ["^([A-Z0-9_+-]+\\.?)*[A-Z0-9_+-]@([A-Z0-9][A-Z0-9-]*\\.)+[A-Z]{2,}$", "i"],
  ["^[a-z]_[^/]+(?:,[a-z]_[^/]+)*\\/"],
];

const SAFE: Array<[source: string, flags?: string]> = [
  // Nested quantifiers kept unambiguous by a delimiter — all from the corpus.
  ["^\\d+(,\\d+)*$"],
  ["^[a-z0-9]+(?:-[a-z0-9]+)*$"],
  ["^\\d{5} \\d{5}(\\s*,\\s*\\d{5} \\d{5})*$"],
  ["^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$"],
  ["\\n((?: {6}.*\\n)+)x"],
  // Disjoint branches; ambiguous only once `i` makes them overlap (above).
  ["^(?:[a-z]|[A-Z])*$"],
  ["^(a|b*c)*$"],
  // An empty iteration is not a second path.
  ["^(?:x?)*$"],
  // Ambiguous, but nothing follows the loop, so the match never fails.
  ["(a+)+"],
];

describe("findExponentialAmbiguity", () => {
  for (const [source, flags = ""] of EXPONENTIAL) {
    test(`/${source}/${flags} explodes, and its witness proves it`, () => {
      const witness = findExponentialAmbiguity(source, flags);
      assert.ok(witness, "expected a witness");
      assert.ok(explodes(source, flags, witness.prefix, witness.pump), `witness did not explode: ${JSON.stringify(witness)}`);
    });
  }

  for (const [source, flags = ""] of SAFE) {
    test(`/${source}/${flags} is not reported`, () => {
      assert.equal(findExponentialAmbiguity(source, flags), null);
    });
  }

  test("stays silent on what it does not model, and on invalid patterns", () => {
    for (const [source, flags] of [
      ["^(?:(?!-->)[^])*-->", ""],
      ["^(?:\\b\\w+)*$", ""],
      ["^(\\p{L}+)+$", "u"],
      ["^([a-z]+)+$", "v"],
      ["^(a", ""],
      ["[a", ""],
    ] as const) {
      assert.equal(findExponentialAmbiguity(source, flags), null, source);
    }
  });

  test("gives up quickly on a pathological pattern", () => {
    const started = performance.now();
    findExponentialAmbiguity(`^(?:${"a?".repeat(300)})*$`);
    findExponentialAmbiguity(`^(${Array.from({ length: 390 }, (_, i) => `x${i}`).join("|")})*$`);
    assert.ok(performance.now() - started < 3000);
  });
});
