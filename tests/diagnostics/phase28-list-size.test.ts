/** `no-unbounded-promise-all` needs a reason to think the list is long (core/list-size.ts). */
import { describe, it } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

const RULE = "no-unbounded-promise-all";
const over = (list: string, before = "", params = "ctx") => `export async function run(${params}) { ${before} await Promise.all(${list}.map(async (x) => { await axios.get(URL + x); })); }`;

describe("a list that can be long", () => {
  it("came with the request", () => {
    expectFires(RULE, over("ctx.request.body.names"));
    expectFires(RULE, over("names", "const { request, response } = ctx; const { names } = request.body();"));
    expectFires(RULE, over("names", "const names = ctx.request.input('names');"));
    expectFires(RULE, over("parts", "const parts = String(req.query.names || '').split(',').map((s) => s.trim());", "req"));
    expectFires(RULE, over("input.names", "", "{ input }"));
    expectFires(RULE, over("dto.names", "", "dto: UpdateFlowDto"));
    expectFires(RULE, over("names", "const { names } = schema.parse(req.body);", "req"));
  });
  it("is what a query without a limit returned", () => {
    expectFires(RULE, over("found", "const found = await Shop.find({ active: true }).lean();"));
    expectSilent(RULE, over("found", "const found = await Shop.find({ active: true }).limit(20).lean();"));
    expectFires(RULE, over("found", "const [[found], total] = await Promise.all([pool.execute('SELECT * FROM shops'), count()]);"));
    expectSilent(RULE, over("total", "const [[found], total] = await Promise.all([pool.execute('SELECT * FROM shops'), parts()]);"));
    expectSilent(RULE, over("found", "const [found] = await pool.execute('SELECT * FROM shops LIMIT 20');"));
    expectFires(RULE, over("open", "const found = await Shop.findAll(); const open = []; for (const s of found) { if (s.open) open.push(s.id); }"));
    expectFires(RULE, over("[...new Set(names)]", "const names = (await Shop.findAll()).map((s) => s.name);"));
  });
  it("is what a pattern matched on disk", () => {
    expectFires(RULE, over("paths", "const all = new Set(); for (const p of await glob('**/*')) all.add(p); const paths = Array.from(all).sort();"));
    expectSilent(RULE, over("names", "const names = await fs.readdir(__dirname);"));
  });
  it("is seen through helpers and callers in the project", () => {
    expectFires(RULE, `const load = () => Shop.findAll(); ${over("found", "const found = await load();")}`);
    expectSilent(RULE, `const load = () => ["a", "b"].filter(isOn); ${over("found", "const found = await load();")}`);
    expectFires(RULE, `${over("shops", "", "shops")} app.post("/x", async (req, res) => { await run(req.body.shops); res.end(); });`);
  });
});

describe("a list nothing says is long", () => {
  it("belongs to one person or one record", () => {
    expectSilent(RULE, over("found", "const found = await prisma.membership.findMany({ where: { userId: user.id } });", "user"));
    expectSilent(RULE, over("flow.steps", "", "flow"));
    expectSilent(RULE, over("req.user.teams", "", "req"));
    // As many as were asked for, and that can be a lot.
    expectFires(RULE, over("found", "const found = await prisma.shop.findMany({ where: { id: { in: req.body.ids } } });", "req"));
    expectFires(RULE, over("found", "const found = await prisma.shop.findMany({ where: { open: true } });", "user"));
  });
  it("was looked up with something from the request, which its sender did not write", () => {
    expectSilent(RULE, over("parts", "const parts = await loadParts(req.params.id);", "req"));
  });
  it("comes from a place nobody can see", () => {
    expectSilent(RULE, over("folders", "", "folders"));
    expectFires(RULE, over("userIds", "", "userIds"));
  });
});

describe("the ways to start one operation per element", () => {
  const fill = (loop: string, after = "await Promise.all(jobs);") => `export async function run(ids) { const jobs = []; ${loop} ${after} }`;
  it("a loop that fills the list", () => {
    expectFires(RULE, fill("for (const id of ids) jobs.push(axios.post(URL, id));"));
    expectFires(RULE, fill("for (let i = 0; i < ids.length; i++) { jobs.push(axios.post(URL, ids[i])); }"));
    expectFires(RULE, fill("for (const id of ids) { const job = axios.post(URL, id); jobs.push(job); }"));
    expectSilent(RULE, fill("for (let i = 0; i < 5; i++) jobs.push(axios.post(URL, i));"));
    expectSilent(RULE, fill("for (const id of ids) jobs.push(limit(() => axios.post(URL, id)));"));
    expectSilent(RULE, fill("for (const id of ids) jobs.push(() => axios.post(URL, id));"));
    expectSilent(RULE, fill("for (const id of ids) jobs.push(id);"));
    expectSilent(RULE, fill("for (const id of ids.slice(0, 20)) jobs.push(axios.post(URL, id));"));
  });
  it("is silent when the loop waits on the way or fills a list per pass", () => {
    expectSilent(RULE, fill("for (const id of ids) { jobs.push(axios.post(URL, id)); if (jobs.length >= 10) { await Promise.all(jobs); jobs.length = 0; } }"));
    expectSilent(RULE, "export async function run(batches) { for (const batch of batches) { const jobs = []; for (const id of batch) jobs.push(axios.post(URL, id)); await Promise.all(jobs); } }");
    expectSilent(RULE, "export async function run(ids) { const jobs = []; const add = (id) => { jobs.push(axios.post(URL, id)); }; await Promise.all(jobs); }");
  });
  it("flatMap, and a copy of a list", () => {
    expectFires(RULE, "export const run = (ids) => Promise.all(ids.flatMap((id) => [axios.post(A, id), axios.post(B, id)]));");
    expectSilent(RULE, "export const run = (ids) => Promise.all(ids.flatMap((id) => [A + id, B + id]));");
    expectFires(RULE, "export const run = (ids) => Promise.all([...new Set(ids)].map((id) => axios.post(A, id)));");
    expectSilent(RULE, "export const run = (a, b) => Promise.all([a, b].map((id) => axios.post(A, id)));");
  });
});

describe("how long a list gets", () => {
  it("is not limited by a large limit, or by the columns that are read", () => {
    expectFires(RULE, over("found", "const found = await Shop.find({ active: true }).limit(1000).lean();"));
    expectFires(RULE, over("found", "const SIZE = 5000; const [found] = await pool.execute(`SELECT * FROM shops LIMIT ${SIZE}`);"));
    expectSilent(RULE, over("found", "const SIZE = 50; const [found] = await pool.execute(`SELECT * FROM shops LIMIT ${SIZE}`);"));
    expectFires(RULE, over("found", "const found = await User.find({ active: true }).select({ id: 1 }).lean();"));
    expectSilent(RULE, over("found", "const found = await User.find({ id: { $in: [a, b] } }).select({ name: 1 }).lean();"));
    expectSilent(RULE, over("kinds", "const users = await User.find({ active: true }); const kinds = new Set(users.map((u) => u.roleId));").replace("kinds.map", "[...kinds].map"));
  });
  it("is that of all pages together", () => {
    expectFires(RULE, over("found", "const found = []; while (true) { const page = await next(); found.push(...page); if (!page.length) break; }"));
    expectFires(RULE, over("found", "const found = []; for await (const s of client.listSecrets()) found.push(s.name);"));
    expectSilent(RULE, over("found", "const found = []; for await (const chunk of stream) found.push(chunk);"));
  });
  it("is read from the part of a result that is taken", () => {
    const load = "async function load() { const shops = await Shop.findAll(); return { shops, tables: ['a', 'b'] }; }";
    expectFires(RULE, `${load} ${over("shops", "const { shops } = await load();")}`);
    expectSilent(RULE, `${load} ${over("tables", "const { tables } = await load();")}`);
  });
  it("counts each list spread into one call", () => {
    const both = (a: string, b: string) => `export async function run(req) { const { phones } = req.body; await Promise.allSettled([...${a}.map((x) => axios.post(URL, x)), ...${b}.map((x) => axios.post(URL, x))]); }`;
    expectFires(RULE, both("phones", "['a']"));
    expectSilent(RULE, both("['b']", "['a']"));
  });
  it("is not reported when the loop that fills it waits", () => {
    const loop = (wait: string) => `export async function run(req) { const jobs = []; for (const x of req.body.names) { ${wait} jobs.push(axios.post(URL, x)); } await Promise.all(jobs); }`;
    expectFires(RULE, loop(""));
    expectSilent(RULE, loop("await slot();"));
  });
});

describe("customers of a business", () => {
  it("are many, by their name alone", () => {
    expectFires(RULE, over("restaurants", "", "restaurants"));
    expectSilent(RULE, over("panels", "", "panels"));
  });
});
