/** `no-unbounded-promise-all`: more ways to see that a list is long, and that it is not. Every shape was met in a real project. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent } from "../helpers.ts";

const RULE = "no-unbounded-promise-all";
/** One request per element of `list`. */
const send = (list: string) => `await Promise.all(${list}.map(async (x) => { await axios.get(URL + x); }));`;
const over = (list: string, before = "", params = "req") => `export async function run(${params}) { ${before} ${send(list)} }`;

const scan = async (files: Record<string, string>): Promise<number> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p29-"));
  try {
    for (const [name, code] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === RULE).length;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("a limit is seen wherever the query gets it", () => {
  test("in a statement of its own", () => {
    const query = (limit: string) => over("found", `const q = Cart.find({ open: true }); q.sort({ id: 1 }); ${limit} const [found, total] = await Promise.all([q.exec(), Cart.countDocuments()]);`);
    expectSilent(RULE, query("q.skip(offset).limit(size);"));
    expectFires(RULE, query("q.skip(offset);"));
    expectFires(RULE, query("q.limit(5000);"));
  });
  test("in a stage of a pipeline", () => {
    const rows = (pipeline: string, more = "") => over("found", `const stages = ${pipeline}; ${more} const found = await Order.aggregate(stages);`);
    expectSilent(RULE, rows("[{ $match: { open: true } }, { $limit: 20 }]"));
    expectSilent(RULE, rows("[{ $match: { open: true } }]", "stages.push({ $limit: size });"));
    expectSilent(RULE, over("found", "const [result] = await Order.aggregate([{ $facet: { data: [{ $skip: 0 }, { $limit: size }], total: [{ $count: 'n' }] } }]); const found = result?.data ?? [];"));
    expectFires(RULE, rows("[{ $match: { open: true } }]"));
    // That is how many parts each order gets, not how many orders there are.
    expectFires(RULE, rows("[{ $lookup: { from: 'parts', pipeline: [{ $limit: 1 }], as: 'part' } }]"));
  });
  test("in a query or a text made before it is run", () => {
    const run = (made: string) => over("found", `${made} const found = (await db.executeQuery(made)).rows;`);
    expectSilent(RULE, run("const made = db.selectFrom('shops').selectAll().limit(size).compile();"));
    expectFires(RULE, run("const made = db.selectFrom('shops').selectAll().compile();"));
    expectSilent(RULE, run("let made = 'SELECT * FROM shops'; if (open) made += ' WHERE open = 1'; made += ' LIMIT ?';"));
    expectFires(RULE, run("let made = 'SELECT * FROM shops'; if (open) made += ' WHERE open = 1';"));
  });
  test("in the options of the helper that wraps it", () => {
    const page = (options: string) => `const findPage = async (q, options) => { const data = await col.find(q).toArray(); return { data, total: 1 }; }; ${over("data", `const { data } = await findPage({ open: true }, ${options});`)}`;
    expectSilent(RULE, page("{ page, limit: 10 }"));
    expectFires(RULE, page("{ sort: 1 }"));
  });
  test("in a constant of another file", async () => {
    const files = (most: number) => ({ "sizes.ts": `export const MOST = ${most};`, "run.ts": `import { MOST } from "./sizes"; ${over("rows", "const [rows] = await pool.execute(`SELECT * FROM orders LIMIT ${MOST}`);")}` });
    assert.equal(await scan(files(50)), 0);
    assert.equal(await scan(files(5000)), 1);
    const required = (most: number) => ({ "sizes.js": `module.exports = { MOST: ${most} };`, "run.js": `const { MOST } = require("./sizes"); async function run() { const [rows] = await pool.execute(\`SELECT * FROM orders LIMIT \${MOST}\`); ${send("rows")} } module.exports = { run };` });
    assert.equal(await scan(required(50)), 0);
    assert.equal(await scan(required(5000)), 1);
  });
});

describe("a query is a query however it ends", () => {
  test("with a step that only refines it", () => {
    expectFires(RULE, over("found", "const found = await User.find({ active: true }).lean().maxTimeMS(1000);"));
    expectFires(RULE, over("found", "const found = (await db.from('shops').select('id').where('open', true).orderBy('id').limit(500)) as any[];"));
    expectSilent(RULE, over("found", "const found = (await db.from('shops').select('id').orderBy('id').limit(50)) as any[];"));
  });
  test("of one owner", () => {
    expectSilent(RULE, over("found", "const found = await db.from('shops').select('id').where('user_id', userId).orderBy('id');"));
    expectSilent(RULE, over("found", "const found = await db.select().from(shops).where(eq(shops.userId, userId)).orderBy(shops.id);"));
    expectSilent(RULE, over("found", "const found = await manager.find(ApiKey, { where: { userId: user.id } });"));
    expectFires(RULE, over("found", "const found = await manager.find(ApiKey, { where: { active: true } });"));
    expectFires(RULE, over("found", "const found = await db.from('shops').select('id').where('status_id', 1).orderBy('id');"));
  });
  test("of the keys that were given", () => {
    expectFires(RULE, over("found", "const found = await db.from('shops').select('id').whereIn('id', req.body.ids).orderBy('name');"));
    expectSilent(RULE, over("found", "const found = await db.selectFrom('shops').where('id', 'in', page.map((p) => p.id)).select('id').execute();", "page"));
    expectFires(RULE, over("found", "const found = await new UserRepository(db).findManyByIdsWithCalendars({ ids: req.body.ids });"));
    expectSilent(RULE, over("found", "const found = await new UserRepository(db).findManyByIdsWithCalendars({ ids: [req.user.id] });"));
  });
  test("for one row, whose parts are a few", () => {
    expectSilent(RULE, over("order.parts", "const order = await Order.findOne({ id }).lean().exec();"));
    expectFires(RULE, over("orders", "const orders = await Order.find({ open: true }).lean().exec();"));
  });
  test("with a filter somebody built for one owner", () => {
    const built = (filter: string) => `const buildQuery = (userId) => { const q = ${filter}; return q; }; const load = (q) => Project.find(q).lean(); ${over("found", "const query = buildQuery(req.user.id); const found = await load(query);")}`;
    expectSilent(RULE, built("{ user_id: userId, open: true }"));
    expectFires(RULE, built("{ open: true }"));
  });
});

describe("a list handed on inside an object", () => {
  const scope = (query: string) => `const resolveScope = async () => { const [role, leaders] = await Promise.all([Role.findOne({ id }), ${query}]); if (!role) return { kind: "error" }; return { kind: "ok", ctx: { role, leaders } }; };`;
  test("is followed to the query", () => {
    expectFires(RULE, `${scope("User.find({ active: true }).lean()")} ${over("leaders", "const resolved = await resolveScope(); const { leaders } = resolved.ctx;")}`);
    expectFires(RULE, `${scope("User.find({ active: true }).lean()")} ${over("resolved.ctx.leaders", "const resolved = await resolveScope();")}`);
    expectSilent(RULE, `${scope("User.find({ active: true }).limit(20).lean()")} ${over("leaders", "const resolved = await resolveScope(); const { leaders } = resolved.ctx;")}`);
    expectSilent(RULE, `${scope("User.find({ active: true }).lean()")} ${over("role", "const resolved = await resolveScope(); const { role } = resolved.ctx;")}`);
  });
  test("is the sender's when its type is a part of the input", () => {
    expectFires(RULE, over("guests", "", '{ guests }: { guests: NonNullable<TNoShowInputSchema["guests"]> }'));
    expectSilent(RULE, over("guests", "", '{ guests }: { guests: NonNullable<Booking["guests"]> }'));
  });
});

describe("a few, whatever they come from", () => {
  test("things put together by hand on one screen", () => {
    expectSilent(RULE, over("req.body.creative.cards"));
    expectSilent(RULE, over("images", "const { images } = req.body;"));
    expectFires(RULE, over("req.body.customers"));
    // Everybody's images are another matter.
    expectFires(RULE, over("images", "const images = await Image.findAll();"));
  });
  test("the files of one upload", () => {
    expectSilent(RULE, over("files", "const files = request.files('media', { size: '20mb' });", "{ request }"));
    expectFires(RULE, over("names", "const names = request.input('names');", "{ request }"));
  });
  test("what somebody entered on a settings page, and the teams one is in", () => {
    expectSilent(RULE, over("alertConfig.recipients", "", "alertConfig"));
    expectSilent(RULE, over("teamIds", "", "teamIds"));
    expectFires(RULE, over("event.recipients", "", "event"));
    expectSilent(RULE, over("teamIds", "const { teamIds } = req.body;"));
    expectFires(RULE, over("userIds", "", "userIds"));
  });
  test("the accounts or kinds many rows share", () => {
    expectSilent(RULE, over("ids", "const all = await Campaign.find({ open: true }); const ids = [...new Set(all.map((c) => String(c.account_id)))];"));
    expectSilent(RULE, over("teams", "const all = await User.find({ open: true }); const teams = [...new Set(all.map((u) => (u?.team ?? null) as number | null))];"));
    expectSilent(RULE, over("countryIds", "const all = await Campaign.find({ open: true }); const countryIds = [...new Set(all.map((c) => countryOf(c)))];"));
    expectFires(RULE, over("ids", "const all = await Campaign.find({ open: true }); const ids = [...new Set(all.map((c) => String(c.customer_id)))];"));
  });
});

describe("one for each group or chunk", () => {
  const grouped = (key: string, rows: string) =>
    over("[...groups.keys()]", `const rows = ${rows}; const groups = new Map(); for (const r of rows) { const same = groups.get(${key}) ?? []; same.push(r); groups.set(${key}, same); }`);
  test("rows grouped by who owns them are a few when one owner asks", () => {
    expectSilent(RULE, grouped("r.restaurant_id", "req.body.rows"));
    expectFires(RULE, grouped("r.restaurant_id", "await Order.find({ open: true })"));
    expectFires(RULE, grouped("r.phone", "req.body.rows"));
  });
  test("rows grouped by kind are as many as there are kinds", () => {
    expectSilent(RULE, grouped("r.status_id", "await Order.find({ open: true })"));
  });
  test("chunks are long only when the list is a table", () => {
    const chunked = (ids: string, params: string) => over("chunks", `const all = ${ids}; const chunks = []; for (let i = 0; i < all.length; i += SIZE) chunks.push(all.slice(i, i + SIZE));`, params);
    expectSilent(RULE, chunked("leadIds", "leadIds"));
    expectFires(RULE, chunked("(await Lead.find({ open: true })).map((l) => l.id)", ""));
  });
});

describe("loops in loops", () => {
  const pairs = (params: string) => `export async function run(${params}) { const jobs = []; for (const user of userIds) { for (const team of teams) { jobs.push(axios.post(URL, { user, team })); } } await Promise.all(jobs); }`;
  test("start one for each pair, so either list can be the long one", () => {
    expectFires(RULE, pairs("{ userIds, teams }"));
    expectSilent(RULE, pairs("{ userIds: [a, b], teams }").replaceAll("of userIds", "of pair"));
  });
});

describe("what is done for each element", () => {
  const each = (body: string) => `import { logError } from "./log"; export async function run(req) { await Promise.all(req.body.keys.map(async (k) => { try { ${body} } catch (e) { await logError(e); } })); }`;
  test("a note of what failed is not the work", async () => {
    const log = { "log.ts": "export const logError = async (e) => { await axios.post(LOG, e); };" };
    assert.equal(await scan({ ...log, "run.ts": each("return await getSignedUrl(s3, k);") }), 0);
    assert.equal(await scan({ ...log, "run.ts": each("return await axios.get(URL + k);") }), 1);
  });
});
