/**
 * False positives found by classifying the corpus findings of nine server rules,
 * each paired with the nearest real defect, which must keep firing.
 */
import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-missing-stream-error-handler: `.pipe` belongs to more than streams", () => {
  const R = "no-missing-stream-error-handler";
  test("silent on Zod, LangChain and a local function named pipe", () => {
    expectSilent(R, `const email = z.string().trim().pipe(z.email("bad"));`);
    expectSilent(R, `const q = commaSafeString.pipe(z.string().min(1)).optional();`);
    expectSilent(R, `const chain = prompt.pipe(llm).pipe(outputParser);`);
    expectSilent(R, `const row = perPipeline.get(pipe(g.pipelineId));`);
  });
  test("fires when either end is a stream", () => {
    expectFires(R, `function f(res) { fs.createReadStream(p).pipe(res); }`);
    expectFires(R, `function f() { return fs.createReadStream(p).pipe(csv()).on("data", go); }`);
    expectFires(R, `function f(a) { a.pipe(zlib.createGzip()); }`);
    expectFires(R, `function f() { const src = fs.createReadStream(p); src.pipe(dest); }`);
    expectFires(R, `function f() { localSocket.pipe(clientChannel); }`);
    expectFires(R, `function f(child) { child.stdout.pipe(process.stdout); }`);
  });
});

describe("no-unsafe-regexp-from-input: escaped input is data", () => {
  const R = "no-unsafe-regexp-from-input";
  const h = (body: string) => `export function h(req, res) { ${body} }`;
  const ESC = `.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&")`;
  test("silent when every tainted part is escaped", () => {
    expectSilent(R, h(`return new RegExp(req.query.q.trim()${ESC}, "i");`));
    expectSilent(R, h(`const s = String(req.query.q); const e = s${ESC}; return new RegExp(e, "i");`));
    expectSilent(R, h("return new RegExp(`^${escapeRegex(req.query.q)}$`, 'i');"));
    expectSilent(R, h(`return new RegExp(req.body.words.map(escapeRegExp).join("|"));`));
    expectSilent(R, h(`return new RegExp(req.body.words.map((w) => _.escapeRegExp(w)).join("|"));`));
  });
  test("fires when any part is raw, or the replace does not escape", () => {
    expectFires(R, h(`const s = req.query.q; return new RegExp(s, "i");`));
    expectFires(R, h("return new RegExp(`${escapeRegex(req.query.a)}${req.query.b}`);"));
    expectFires(R, h(`return new RegExp(req.query.q.replace(/ /g, ""));`));
    // Without the \`g\` flag only the first metacharacter is escaped.
    expectFires(R, h(`return new RegExp(req.query.q.replace(/[.*+?]/, "\\\\$&"));`));
    expectFires(R, h(`return new RegExp(req.body.words.map((w) => w.trim()).join("|"));`));
  });
});

describe("no-dead-async: `async` the author cannot drop", () => {
  const R = "no-dead-async";
  test("silent where the signature belongs to someone else", () => {
    expectSilent(R, `export default { async headers() { return [{ source: "/" }]; } };`);
    expectSilent(R, `emitter.on("close", async () => { cleanup(); });`);
    expectSilent(R, `class A extends Base { async count() { return 2; } }`);
    expectSilent(R, `class A implements Store { async write(x: string) { this.x = x; } }`);
    expectSilent(R, `class A { @Get() async list() { return { ok: true }; } }`);
    expectSilent(R, `const handler: Handler = async () => { log(); };`);
    expectSilent(R, `"use server";\nexport async function revalidate() { revalidatePath("/"); }`);
    expectSilent(R, `async function* rows() { yield 1; }`);
  });
  test("silent when dropping it would turn a rejection into a throw", () => {
    expectSilent(R, `async function load(id) { if (!id) throw new Error("id"); log(id); }`);
  });
  test("silent under a declared Promise return type", () => {
    expectSilent(R, `export async function start(): Promise<void> { subscribe(topic); }`);
    expectSilent(R, `class S { static async status(m: Cart): Promise<Record<string, unknown>> { return { ok: true }; } }`);
    expectSilent(R, `const ping = async (): PromiseLike<number> => { log(); return 1; };`);
  });
  test("fires on a function the author owns", () => {
    expectFires(R, `async function finalize() { updateStatus(1); }`);
    expectFires(R, `const next = async () => { setStep(step + 1); };`);
    expectFires(R, `class A { async log(x) { this.x = x; } }`);
    expectFires(R, `async function count(): number { tally(); return 1; }`);
    expectFires(R, `async function save(x: Row): Promise<void>[] { log(x); }`);
    expectFires(R, `async function f() { items.map(() => { throw new Error("x"); }); }`);
  });
});

describe("no-unbounded-promise-all: collections with a fixed size", () => {
  const R = "no-unbounded-promise-all";
  test("silent on a slice, one batch, or a literal list", () => {
    expectSilent(R, `await Promise.all(rows.slice(i, i + 20).map((r) => save(r)));`);
    expectSilent(R, `for (const batch of batches) await Promise.all(batch.map((r) => save(r)));`);
    expectSilent(R, `const TABS = ["a", "b"] as const; await Promise.all(TABS.map(async (t) => load(t)));`);
    expectSilent(R, `const top = rows.slice(0, 5); await Promise.all(top.map((r) => save(r)));`);
  });
  test("fires when the literal is only a starting point", () => {
    expectFires(R, `const jobs = []; for (const r of rows) jobs.push(r); await Promise.all(jobs.map((j) => send(j)));`);
    expectFires(R, `const all = [...rows]; await Promise.all(all.map((r) => save(r)));`);
    expectFires(R, `await Promise.all(rows.slice(1).map((r) => save(r)));`);
    expectFires(R, `const batches = rows.filter(Boolean); await Promise.all(batches.map((b) => save(b)));`);
  });
});

describe("no-unbounded-module-cache: writes that stop", () => {
  const R = "no-unbounded-module-cache";
  test("silent when filled at load time or by registration", () => {
    expectSilent(R, `const byCode = new Map(); for (const c of COUNTRIES) byCode.set(c.code, c);`);
    expectSilent(R, `const handlers = new Map(); export function registerHandler(k, h) { handlers.set(k, h); }`);
  });
  test("fires when a request can keep writing", () => {
    expectFires(R, `const seen = new Set(); seen.add("a"); export function see(id) { seen.add(id); }`);
    expectFires(R, `const m = new Map(); export function registered(id) { m.set(id, 1); }`);
  });
});

describe("require-pagination-limit: a primary key is a limit", () => {
  const R = "require-pagination-limit";
  test("silent when rows are selected by id", () => {
    expectSilent(R, `await prisma.user.findMany({ where: { id: { in: ids } } });`);
    expectSilent(R, `await prisma.user.findMany({ where: { id, active: true } });`);
  });
  test("fires on a foreign key or an open range", () => {
    expectFires(R, `await prisma.post.findMany({ where: { userId: { in: ids } } });`);
    expectFires(R, `await prisma.user.findMany({ where: { id: { gt: last } } });`);
    expectFires(R, `await prisma.user.findMany({ where: { id: { notIn: ids } } });`);
  });
});

describe("require-pagination-limit: one owner's rows grow with the owner, not the table", () => {
  const R = "require-pagination-limit";
  test("silent when a foreign key pins a single owner", () => {
    expectSilent(R, `await prisma.apiKey.findMany({ where: { teamId } });`);
    expectSilent(R, `await prisma.membership.findMany({ where: { userId: ctx.user.id, accepted: true } });`);
    expectSilent(R, `await prisma.attendee.findMany({ where: { bookingId: booking.id! } });`);
    expectSilent(R, `await prisma.booking.findMany({ where: { recurringEventId: uid } });`);
    expectSilent(R, `await db.comment.findMany({ where: { post_id: postId } });`);
  });
  test("fires when the key is a category, null, conditional, or a list", () => {
    expectFires(R, `await prisma.credential.findMany({ where: { appId: "stripe" } });`);
    expectFires(R, `await prisma.teamFeatures.findMany({ where: { featureId } });`);
    expectFires(R, `await prisma.team.findMany({ where: { parentId: null } });`);
    expectFires(R, `await prisma.eventType.findMany({ where: { userId: all ? undefined : userId } });`);
    expectFires(R, `await prisma.user.findMany({ where: { organizationId: undefined } });`);
    expectFires(R, `await prisma.post.findMany({ where: { authorId: { in: ids } } });`);
    expectFires(R, `await prisma.user.findMany({ where: { role: "ADMIN" } });`);
  });
});

describe("require-fetch-timeout: a root-relative URL cannot run in Node", () => {
  const R = "require-fetch-timeout";
  test("silent on fetch('/api/…')", () => {
    expectSilent(R, `await fetch("/api/users");`);
    expectSilent(R, "await fetch(`/api/users/${id}`, { method: 'DELETE' });");
  });
  test("fires on an absolute or dynamic URL", () => {
    expectFires(R, "await fetch(`${BASE}/api/users`);");
    expectFires(R, `await fetch("//cdn.example.com/x");`);
  });
});

describe("no-timing-unsafe-secret-compare: comparisons with no oracle", () => {
  const R = "no-timing-unsafe-secret-compare";
  test("silent on token hashes, descriptors, and the process's own state", () => {
    expectSilent(R, `if (user.refreshTokenHash === tokenHash) ok();`);
    expectSilent(R, `if (tokenStatus === TokenStatus.EXPIRED) refresh();`);
    expectSilent(R, `class A { f() { return this.config.clientSecret !== this.cached.clientSecret; } }`);
  });
  test("fires on signatures, HMACs, password hashes and raw tokens", () => {
    expectFires(R, `if (signatureHash === expectedSignatureHash) ok();`);
    expectFires(R, `if (hmacTokenHash === tokenHash) ok();`);
    expectFires(R, `if (user.refreshToken === refreshToken) ok();`);
    expectFires(R, `if (this.secret !== req.body.secret) deny();`);
  });
});

describe("no-substring-host-check and secret-in-env-fallback", () => {
  test("a dot-prefixed suffix on a host is the correct check", () => {
    const R = "no-substring-host-check";
    expectSilent(R, `const host = new URL(u).hostname.toLowerCase(); if (host.endsWith(".google.com")) ok();`);
    expectSilent(R, `function f(hostname) { return hostname === "cal.com" || hostname.endsWith(".cal.com"); }`);
    expectFires(R, `const host = new URL(u).hostname.toLowerCase(); if (host.endsWith("google.com")) ok();`);
    expectFires(R, `if (url.endsWith(".google.com")) ok();`);
  });
  test("a variable that locates a secret is not one", () => {
    const R = "secret-in-env-fallback";
    expectSilent(R, `const h = process.env.SYNC_SECRET_HEADER_NAME || "x-credential-sync";`);
    expectSilent(R, `const u = process.env.PASSWORD_RESET_REDIRECT_URL ?? "https://example.org/";`);
    expectFires(R, `const s = process.env.JWT_SECRET || "fallback_secret";`);
  });
});
