/**
 * Phase 24 review of loop and fetch findings, each read in a real project. Every silent
 * case is paired with one that differs only in the deciding fact.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-query-in-loop: the outcome of a claimed row", () => {
  const RULE = "no-query-in-loop";
  const runner = (claim: string, write: string) => `
import Delivery from "#models/delivery";
export async function sweep(rows) {
  for (const row of rows) {
    const job = await ${claim};
    if (!job) continue;
    try {
      await deliver(job);
    } catch (err) {
      await ${write}.exec();
    }
  }
}`;
  const claim = `Delivery.findOneAndUpdate({ _id: row._id, status: row.status }, { $set: { status: "busy" } }, { new: true }).exec()`;
  const record = `Delivery.updateOne({ _id: job._id, status: "busy" }, { $set: { status: "failed" } })`;

  it("is silent when the write finishes the row this pass claimed", () => {
    expectSilent(RULE, runner(claim, record));
    expectFires(RULE, runner(`prepare(row)`, record));
  });

  it("still reports a write to another row, or a log insert, after a claim", () => {
    expectFires(RULE, runner(claim, record.replace("job._id", "row.ownerId")));
    expectFires(RULE, runner(claim, `Delivery.insertOne({ job: job._id })`));
  });

  it("is silent when the write depends on what this pass's own write changed", () => {
    const coupons = (test: string) => `
import Discount from "#models/discount";
for (const [id, count] of uses) {
  const res = await Discount.updateOne({ id, used: { $gte: count } }, { $inc: { used: -count } }).exec();
  if (${test}) {
    await Discount.updateOne({ id }, { $set: { used: 0 } }).exec();
  }
}`;
    expectSilent(RULE, coupons("res.modifiedCount === 0"));
    expectSilent(RULE, coupons("res.modifiedCount"));
    expectFires(RULE, coupons("count === 0"));
  });

  it("does not borrow an answer from outside the loop", () => {
    expectFires(
      RULE,
      `
import Discount from "#models/discount";
const res = await Discount.updateMany({ old: true }, { $set: { old: false } });
for (const id of ids) {
  if (res.modifiedCount) await Discount.updateOne({ id }, { $set: { used: 0 } });
}`,
    );
  });
});

describe("no-query-in-loop: chunks and in-memory entities", () => {
  const RULE = "no-query-in-loop";

  it("knows a chunk is a list when a helper builds the condition", () => {
    const code = (list: string, value: string) => `
import Cart from "#models/cart";
for (const ids of ${list}) {
  const carts = await Cart.find({ outlet: ${value} }).lean();
  use(carts);
}`;
    expectSilent(RULE, code("chunks(outletIds)", "idFilter(ids)"));
    expectFires(RULE, code("sorted(outletIds)", "idFilter(ids)"));
    expectFires(RULE, code("chunks(outletIds)", "idFilter(ids[0])"));
  });

  it("knows Object.assign adds fields to an entity, not to a promise", () => {
    const code = (call: string) => `
for (const row of rows) {
  out.push(Object.assign(${call}, { scopes: [] }));
}`;
    expectSilent(RULE, code("this.projectRepository.create(row)"));
    expectFires(RULE, code("await this.projectRepository.create(row)"));
  });
});

describe("require-fetch-timeout: arguments passed on whole", () => {
  const RULE = "require-fetch-timeout";

  it("does not claim that fetch(...args) has no options", () => {
    expectSilent(RULE, `export const traced = async (...args) => { return await fetch(...args); };`);
    const [found] = expectFires(RULE, `export const traced = async (url) => { return await fetch(url); };`);
    assert.match(found!.message, /no options/);
  });
});
