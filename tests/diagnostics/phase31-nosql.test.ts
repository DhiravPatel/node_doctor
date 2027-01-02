import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

const R = "no-nosql-object-injection";
const adonis = (body: string): string => `class C { async run({ request, response }) { ${body} } }`;

describe("no-nosql-object-injection: one raw field in a $match stage", () => {
  test("fires on the first stage, in place and under a name", () => {
    expectFires(R, adonis(`const { lead_id } = request.qs(); if (!lead_id) return; return Lead.aggregate([{ $match: { lead_id } }, { $limit: 1 }]);`));
    expectFires(R, adonis(`const id = request.input("task_id"); const match: any = { task_id: id }; return Task.aggregate([{ $match: match }]);`));
    expectFires(R, adonis(`const id = request.input("id") as string; const pipeline = [{ $match: { id, used: true } }]; return Task.aggregate(pipeline);`));
  });
  test("fires when a field the caller also picks is added later", () => {
    expectFires(R, adonis(`const q = request.qs().sid; const lead = request.qs().lead; const m: any = { sid: q }; if (lead) m.lead = lead; return F.aggregate([{ $match: m }]);`));
  });
  test("fires when only another use is cast, or the path parameter may be missing", () => {
    expectFires(
      R,
      adonis(`const id = request.params()?.id ?? request.input("id"); const a = svc.list(String(id)); log({ id: String(id) }); return CheckoutOrder.aggregate([{ $match: { id } }]);`),
    );
  });
  test("silent when cast or checked", () => {
    expectSilent(R, adonis(`const id = request.input("id"); return Lead.aggregate([{ $match: { id: String(id) } }]);`));
    expectSilent(R, adonis(`const id = String(request.input("id")); return Lead.aggregate([{ $match: { id } }]);`));
    expectSilent(R, adonis(`const id = request.input("id"); if (typeof id !== "string") return; return Lead.aggregate([{ $match: { id } }]);`));
    expectSilent(R, adonis(`const id = request.input("id"); if (!RE.test(String(id))) return; return Lead.aggregate([{ $match: { id } }]);`));
    expectSilent(R, adonis(`const id = request.params().id; return Lead.aggregate([{ $match: { id } }]);`));
  });
  test("silent when the caller's own records are all it can reach", () => {
    expectSilent(R, adonis(`const id = request.input("id"); return Lead.aggregate([{ $match: { id, owner: user.id } }]);`));
    expectSilent(R, adonis(`const id = request.input("id"); return Lead.aggregate([{ $match: { id } }, { $match: { owner: user.id } }]);`));
    expectSilent(R, adonis(`const id = request.input("id"); const m: any = { id }; if (!admin) m.owner = user.id; return Lead.aggregate([{ $match: m }]);`));
    expectSilent(R, adonis(`const id = request.input("id"); const m: any = { id }; scopeToUser(m, user); return Lead.aggregate([{ $match: m }]);`));
  });
  test("silent in a later stage and in a join", () => {
    expectSilent(R, adonis(`const status = request.input("status"); return L.aggregate([{ $match: { owner: user.id } }, ...(status ? [{ $match: { status } }] : [])]);`));
    expectSilent(R, adonis(`const id = request.input("id"); return L.aggregate([{ $lookup: { from: "x", pipeline: [{ $match: { id } }], as: "y" } }]);`));
  });
});

describe("no-nosql-object-injection: one raw field in a find", () => {
  test("fires, as it returns every match", () => {
    expectFires(R, adonis(`const { lead_id } = request.all(); const rows = await Submission.find({ lead_id }).sort({ createdAt: 1 });`));
  });
  test("silent for one record, for the caller's own, and for an SQL ORM", () => {
    expectSilent(R, adonis(`const { lead_id } = request.all(); const row = await Lead.findOne({ lead_id });`));
    expectSilent(R, adonis(`const { lead_id } = request.all(); const rows = await Submission.find({ lead_id, user_id: user.id });`));
    expectSilent(R, adonis(`const { id } = request.all(); const rows = await repo.find({ where: { id } });`));
  });
});
