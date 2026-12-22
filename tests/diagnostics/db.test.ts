import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-query-in-loop", () => {
  test("silent: eager load, single round trip", () => {
    expectSilent("no-query-in-loop", `const orders = await db.order.findMany({ include: { items: true } });`);
  });
  test("silent: Array.find in a loop is not a query", () => {
    expectSilent(
      "no-query-in-loop",
      `for (const o of orders) { const m = lookupTable.find((r) => r.id === o.id); }`,
    );
  });
  test("silent: batched Promise.all, not a for/while loop", () => {
    expectSilent(
      "no-query-in-loop",
      `const results = await Promise.all(ids.map((id) => db.item.findUnique({ where: { id } })));`,
    );
  });
  test("regression: `items.find()` must not match the `em` hint", () => {
    expectSilent("no-query-in-loop", `for (const x of xs) { const found = items.find((i) => i.id === x); }`);
  });
  test("fires: findMany once per iteration", () => {
    expectFires(
      "no-query-in-loop",
      `for (const o of orders) { o.items = await db.orderItem.findMany({ where: { orderId: o.id } }); }`,
    );
  });
  test("fires: EntityManager query in a while loop", () => {
    expectFires("no-query-in-loop", `while (hasMore) { const row = await em.findOne(User, id); }`);
  });
});

/**
 * Corpus-measured precision for no-query-in-loop. Every silent case is a shape
 * copied from a real wrong finding; every firing case is the N+1 next to it.
 */
describe("no-query-in-loop: loops that are not an N+1", () => {
  const R = "no-query-in-loop";
  const wrap = (body: string): string => `export async function f(db, prisma, User, ids, users, rows, records) {\n${body}\n}`;

  test("shape 1 — at most once: a return/throw/break follows the query", () => {
    expectSilent(R, wrap(`for (const row of rows) {
      if (!(await bcrypt.compare(t, row.hash))) continue;
      const updated = await db.update(tokens).set({ used: true }).where(eq(tokens.id, row.id));
      return updated;
    }`));
    expectSilent(R, wrap(`for (let attempt = 0; attempt < 2; attempt++) {
      try { const existing = await User.findOne({ sku }); if (existing) return existing; await User.create({ sku }); return null; }
      catch (e) { if (e.code === 11000) continue; throw e; }
    }`));
    expectSilent(R, wrap(`for (const id of ids) { await db.user.findUnique({ where: { id } }); break; }`));
  });

  test("shape 1 does not apply when a continue can skip the exit, or the break only leaves a switch", () => {
    expectFires(R, wrap(`for (const id of ids) {
      const u = await db.user.findUnique({ where: { id } });
      if (!u) continue;
      return u;
    }`));
    expectFires(R, wrap(`for (const id of ids) {
      switch (kind) { case 1: { await db.user.findUnique({ where: { id } }); break; } }
    }`));
  });

  test("shape 2 — a stride loop queries once per SLICE, which is the batching fix", () => {
    expectSilent(R, wrap(`for (let i = 0; i < records.length; i += CHUNK) {
      const chunk = records.slice(i, i + CHUNK);
      await db.insert(branches).values(chunk);
      await db.update(jobs).set({ processed: i }).where(eq(jobs.id, jobId));
    }`));
  });

  test("shape 3 — a paginated read in a while/do-while loop is paging, not N+1", () => {
    expectSilent(R, wrap(`let page = 0;
    while (true) { const teams = await prisma.team.findMany({ skip: page * 90, take: 90 }); if (!teams.length) break; page++; }`));
    expectSilent(R, wrap(`let offset = 0;
    while (more) { const q = \`\${base} LIMIT \${size} OFFSET \${offset}\`; const r = await db.query(q); offset += size; more = r.length > 0; }`));
    expectSilent(R, wrap(`do { const page = await db.query("SELECT * FROM t WHERE id > $1 ORDER BY id LIMIT 500", [last]); last = page.at(-1)?.id; } while (last);`));
    expectSilent(R, wrap(`while (true) { const [r] = await db.execute(\`DELETE FROM t WHERE ts < ? LIMIT \${BATCH}\`, [cut]); if (!r.affectedRows) break; }`));
  });

  test("a query in a loop TEST: a for-test always fires; a paged while-test is paging", () => {
    expectFires(R, wrap(`for (let i = 0; i < (await db.user.count({})); i++) { work(i); }`));
    expectSilent(R, wrap(`let page = 0, rows;
    while ((rows = await prisma.formResponse.findMany({ skip: page * 100, take: 100 })).length) { page++; emit(rows); }`));
    expectFires(R, wrap(`while (await db.job.findFirst({ where: { pending: true } })) { await drainOne(); }`));
  });

  test("shape 3 does not excuse a per-element query that happens to carry a limit", () => {
    expectFires(R, wrap(`for (const u of users) { await db.post.findMany({ where: { userId: u.id }, take: 10 }); }`));
  });

  test("shape 4 — a counting loop whose query never reads the counter is a bounded walk", () => {
    expectSilent(R, wrap(`const chain = [target];
    for (let depth = 0; depth < 25; depth += 1) {
      const parentId = chain[0].reports_to_id;
      if (parentId == null) break;
      const parent = await User.findOne({ id: parentId });
      if (!parent) break;
      chain.unshift(parent);
    }`));
  });

  test("shape 4 still fires when the query reads the counter, directly or through a binding", () => {
    expectFires(R, wrap(`for (let i = 0; i < ids.length; i++) { await db.user.findUnique({ where: { id: ids[i] } }); }`));
    expectFires(R, wrap(`for (let i = 0; i < users.length; i++) { const u = users[i]; await db.post.findMany({ where: { userId: u.id } }); }`));
  });

  test("a for-of over a collection still fires — the canonical N+1", () => {
    expectFires(R, wrap(`for (const val of rows) { const temp = val.id; await db.query("SELECT id FROM orders WHERE desktop_id = ?", [temp]); }`));
  });
});
