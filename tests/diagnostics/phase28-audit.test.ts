/** Causes found while reading findings on real projects, each with a silent and a firing twin. */
import { describe, it } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("require-pagination-limit: what belongs to the teams of one person", () => {
  const RULE = "require-pagination-limit";
  const code = (where: string) => `await prisma.workflow.findMany({ where: ${where} });`;
  it("is as bounded as what belongs to the person", () => {
    expectSilent(RULE, code("{ OR: [{ userId }, { team: { members: { some: { userId, accepted: true } } } }] }"));
    expectFires(RULE, code("{ OR: [{ userId }, { team: { members: { some: { role: 'ADMIN' } } } }] }"));
    expectFires(RULE, code("{ eventType: { members: { some: { userId } } } }"));
    expectFires(RULE, code("{ team: { members: { some: { userId: { in: userIds } } } } }"));
  });
});

describe("no-local-date-as-iso-datestring: the month", () => {
  const RULE = "no-local-date-as-iso-datestring";
  it("is the previous one for the first of a month", () => {
    expectFires(RULE, "const d = new Date(now.getFullYear(), now.getMonth() - i, 1); const key = d.toISOString().slice(0, 7);");
    expectFires(RULE, "const key = new Date(y, m).toISOString().substring(0, 7);");
    expectSilent(RULE, "const d = new Date(y, m, 15); const key = d.toISOString().slice(0, 7);");
    expectSilent(RULE, "const key = order.createdAt.toISOString().slice(0, 7);");
    expectSilent(RULE, "const key = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);");
  });
});

describe("no-timing-unsafe-secret-compare: a secret made into text first", () => {
  const RULE = "no-timing-unsafe-secret-compare";
  it("is compared the same way", () => {
    expectFires(RULE, "if (!authToken || String(authToken) !== String(sharedToken)) deny();");
    expectFires(RULE, "if (String(storedSecret ?? '').trim() !== providedSecret.trim()) deny();");
    expectSilent(RULE, "const isMine = String(data.apiTokenId ?? '') === myTokenId;");
    expectSilent(RULE, "if (String(token) === 'bearer') next();");
    expectSilent(RULE, "if (String(n) === tokens[i]) next();");
  });
});

describe("no-error-leak-to-client: NextResponse", () => {
  const RULE = "no-error-leak-to-client";
  const route = (body: string) => `export async function GET() { try { await load(); } catch (error) { ${body} } }`;
  it("sends what it is given", () => {
    expectFires(RULE, route("return NextResponse.json({ error: error instanceof Error ? error.stack : 'x' }, { status: 500 });"));
    expectSilent(RULE, route("return NextResponse.json({ error: 'Something went wrong' }, { status: 500 });"));
    expectSilent(RULE, route("console.error(error.stack); return NextResponse.redirect('/error');"));
  });
});

describe("no-error-response-with-success-status", () => {
  const RULE = "no-error-response-with-success-status";
  const helper = (status: string, comment = "", body = "{ status: false, error: message }") =>
    `class A { ${comment}
      private errorResponse(response, message) { return response.status(${status}).json(${body}); }
      async list({ response }) { try { await load(); } catch (e) { return this.errorResponse(response, 'Failed'); } }
      async one({ response }) { try { await load(); } catch (e) { return this.errorResponse(response, 'Failed'); } }
    }`;
  it("sees through a helper that always answers 200", () => {
    const [found] = expectFires(RULE, helper("200"));
    expectSilent(RULE, helper("500"));
    expectSilent(RULE, helper("error.status"));
    expectSilent(RULE, helper("200", "/** Business failure: HTTP 200 with status:false (spec contract). */"));
    expectFires(RULE, helper("200", "// TODO: should not be 200"));
    expectSilent(RULE, helper("200", "", "{ status: true, message }"));
    if (found && !/2 `catch` blocks/.test(found.message)) throw new Error(found.message);
  });
  it("leaves a helper alone that no catch uses", () => {
    expectSilent(RULE, "class A { bad(response, m) { return response.status(200).json({ status: false, m }); } async f({ response }) { if (!x) return this.bad(response, 'x required'); try { await load(); } catch (e) { throw e; } } }");
  });
  const later = (after: string, inCatch = "out.error = err.message;") => `async function f(req, res) { const out = { error: '' }; try { out.rows = await load(); } catch (err) { ${inCatch} } ${after} }`;
  it("follows what the catch wrote to the send after the try", () => {
    expectFires(RULE, later("res.json(out);"));
    expectFires(RULE, later("await note(); return res.send(out);", "await log(err); out.error = 1; out.message = 'Error in f';"));
    expectFires(RULE, "async function f(req, res) { const out = {}; try { out.rows = await load(); } catch (err) { out.error = err.message; } finally { res.json(out); } }");
    expectSilent(RULE, later("res.status(out.error ? 500 : 200).json(out);"));
    expectSilent(RULE, later("if (out.error) return res.status(500).json(out); res.json(out);"));
    expectSilent(RULE, later("res.json(out);", "out.error = err.message; res.status(500);"));
    expectSilent(RULE, later("out.error = ''; res.json(out);"));
    expectSilent(RULE, later("res.json(out);", "out.rows = [];"));
    expectSilent(RULE, later("res.json(out);", "out.error = err.message; throw err;"));
  });
});

describe("express-async-handler-unprotected: a try that starts too late", () => {
  const RULE = "express-async-handler-unprotected";
  const route = (body: string, more = "") => `import express from "express"; const app = express(); ${more} app.get("/x", async (req, res) => { ${body} });`;
  const attempt = "try { res.json(await load()); } catch (e) { res.status(500).end(); }";
  it("hangs on what is awaited before it", () => {
    expectFires(RULE, route(`const conn = await pool.getConnection(); ${attempt}`));
    expectSilent(RULE, route(attempt));
    expectFires(RULE, route(`const u = await currentUser(req.body); ${attempt}`, "async function currentUser(b) { return JSON.parse(b.user); }"));
    expectSilent(RULE, route(`await note(req); ${attempt}`, "async function note(r) { try { await db.save(r); } catch (e) {} }"));
    expectSilent(RULE, route("try { res.json(await load()); } catch (e) { await log(e); res.status(500).end(); }"));
  });
});

describe("no-sensitive-data-in-logs: secrets inside an object", () => {
  const RULE = "no-sensitive-data-in-logs";
  it("reads the object behind a name, by its keys", () => {
    expectFires(RULE, "const body = { id, access_token: env.get('POS_TOKEN') }; console.log(body);");
    expectFires(RULE, "const body = { id, password: generated }; console.log({ url, requestBody: body });");
    expectFires(RULE, "const base = { password }; const all = { ...base, ok: true }; logger.info(all);");
    expectSilent(RULE, "const body = { id, password: redact(generated) }; console.log(body);");
    expectSilent(RULE, "const body = { id, password: maskedPassword }; console.log(body);");
    expectSilent(RULE, "const body = { apiKey }; console.log({ ...body, apiKey: undefined });");
    expectSilent(RULE, "const body = { password }; delete body.password; console.log(body);");
    expectSilent(RULE, "const body = { password: true, secret: vine.string() }; console.log(body);");
  });
  it("knows a log function of the project by what it does", () => {
    const call = "export function f(tempPassword) { logJson({ event: `password=${tempPassword}` }); }";
    expectFires(RULE, `function logJson(data) { const line = JSON.stringify(data); console.log(line); } ${call}`);
    expectSilent(RULE, `function logJson(data) { console.log(JSON.stringify(redact(data))); } ${call}`);
    expectSilent(RULE, `function logJson(data) { counter.add(data.event.length); } ${call}`);
    expectSilent(RULE, call);
    expectFires(RULE, "class LogService { static outboundLog(entry) { RequestLog.create({ ...entry, kind: 'out' }); } } export function f(password) { LogService.outboundLog({ body: { password } }); }");
  });
});

describe("no-sql-template-interpolation", () => {
  const RULE = "no-sql-template-interpolation";
  const handler = (before: string, sql = "\"SELECT id FROM orders WHERE created > '\" + dates.today + \"'\"") =>
    `export async function f(req, res) { const data = req.body; ${before} const rows = db.execQuery(${sql}); res.send(rows); }`;
  it("still sees the request where another value is given only sometimes", () => {
    const dates = "let dates = JSON.parse(data.dates);";
    expectFires(RULE, handler(`${dates} if (config.offset != '0') { dates.today = await serverTime(); }`));
    expectSilent(RULE, handler(`${dates} dates.today = await serverTime();`));
    expectSilent(RULE, handler(`${dates} if (config.offset) { dates.today = await serverTime(); } else { dates.today = await localTime(); }`));
    expectSilent(RULE, handler(`${dates} if (!isDate(dates.today)) { dates.today = await serverTime(); }`));
    const id = '"SELECT id FROM orders WHERE id = " + id';
    expectFires(RULE, handler("let id; if (data.id) id = data.id; else id = await nextId();", id));
    expectSilent(RULE, handler("let id = data.id; if (data.x) { id = await clean(id); }", id));
    expectSilent(RULE, handler("let id = data.id; id = '0'; if (data.x) { id = await nextId(); }", id));
    expectSilent(RULE, handler("let id = data.id; if (!data.x) { id = await nextId(); return res.end(); } id = await nextId();", id));
  });
  it("does not take doubled quotes for an escape on ClickHouse", () => {
    const search = (to: string, escape = `.replace(/'/g, "''")`) =>
      `export async function f(req, res) { const s = String(req.body.search ?? '').trim(); let filter = ''; if (s) { const e = s${escape}; filter = \`AND name LIKE '%\${e}%'\`; } const rawQuery = \`SELECT id FROM items WHERE ok = 1 \${filter}\`; res.json(await ${to}); }`;
    expectFires(RULE, search("Common.getClickhouseData({ rawQuery })"));
    expectFires(RULE, search("clickhouse.query(rawQuery)"));
    expectSilent(RULE, search("db.runQuery(rawQuery)"));
    expectSilent(RULE, search("clickhouse.query(rawQuery)", String.raw`.replace(/\\/g, "\\\\").replace(/'/g, "''")`));
    expectSilent(RULE, "export async function f(req, res) { res.json(await clickhouse.query({ query: 'SELECT id FROM items WHERE name = {s: String}', query_params: { s: req.body.s } })); }");
  });
});
