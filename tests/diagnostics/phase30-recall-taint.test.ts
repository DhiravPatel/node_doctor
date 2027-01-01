/** Real bugs that an audit found next to reported ones, and the values that travel in the same shapes without being one. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { scanProject } from "../../src/core/scan.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

const scan = async (files: Record<string, string>, rule: string) => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p30-"));
  try {
    for (const [name, code] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), code);
    }
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === rule);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const SQL = "no-sql-template-interpolation";

describe("no-sql-template-interpolation: a stored query that only goes on here", () => {
  const paged = (tail: string) => `
    const fill = (template, params) => { let q = template; for (const [k, v] of Object.entries(params)) q = q.replaceAll("{" + k + "}", String(v)); return q; };
    export const report = async (req, res) => {
      const doc = await queries.findOne({ key: "x" });
      const base = fill(doc.template, { ...req.body.params });
      res.json(await reports.runQuery({ rawQuery: \`\${base}${tail}\` }));
    };`;
  test("fires when a clause of SQL follows it", () => {
    expectFires(SQL, paged(" LIMIT 50 OFFSET 0"));
    expectFires(SQL, paged(" ORDER BY id"));
  });
  test("silent when what follows is no SQL", () => {
    expectSilent(SQL, paged(" limits apply"));
    expectSilent(SQL, paged(" (order 5)"));
  });
});

describe("no-sql-template-interpolation: text put into a list, and the list into a field", () => {
  const images = (put: string, after = "") => `
    export const save = async (req, res) => {
      const { uploads } = JSON.parse(req.body.req);
      const item = await common.load();
      let extra = {};
      extra = JSON.parse(item.extra);
      let names = Object.values(extra.images);
      names = names.filter((n) => !gone.has(n));
      for (const file of uploads) { names.push(${put}); }
      ${after}
      const byIndex = {};
      names.forEach((name, i) => { byIndex[i] = name; });
      extra.images = byIndex;
      const text = JSON.stringify(extra);
      common.execQuery(\`UPDATE items SET extra = '\${text}' WHERE id = \${parseInt(item.id)}\`);
    };`;
  test("fires: what stood in the list before does not take it out again", () => {
    expectFires(SQL, images("file.name"));
  });
  test("silent when a number is put in, or the list is made anew afterwards", () => {
    expectSilent(SQL, images("Number(file.size)"));
    expectSilent(SQL, images("file.name", "names = await common.keepKnown(names);"));
  });
  test("a field written over before the read is judged by what it was given last", () => {
    const code = (last: string) => `export const f = (req) => { const data = JSON.parse(req.body.data); data.id = ${last}; common.execQuery("SELECT * FROM t WHERE id = '" + data.id + "'"); };`;
    expectFires(SQL, code("req.body.id"));
    expectSilent(SQL, code("Number(data.id)"));
    expectSilent(SQL, code("newId()"));
  });
  test("a write in one branch does not take the other one's place", () => {
    expectSilent(SQL, `export const f = (req) => { const data = { id: clean(req.body.id) }; if (req.body.raw) { data.id = other(); } common.execQuery("SELECT * FROM t WHERE id = '" + data.id + "'"); };`);
  });
});

describe("no-llm-output-in-sink: a statement the model wrote", () => {
  const R = "no-llm-output-in-sink";
  const ask = (run: string, pre = "") => `
    import { ask } from "./ai";
    import { run } from "./helper";
    export const answer = async (question) => {
      const result = await ask(question);
      let sql = result.data.choices[0].message?.content?.trim() || "";
      sql = sql.replace(/\`\`\`sql|\`\`\`/gi, "").trim();
      ${pre}
      return ${run};
    };`;
  test("fires on a database, without an SDK in the project", () => {
    expectFires(R, ask("pool.query(sql)"), { capabilities: ["node", "esm"] });
    expectFires(R, ask("CommonService.getClickhouseData({ rawQuery: sql })"));
    expectFires(R, `import { generateText } from "ai"; const { text } = await generateText({ prompt }); await db.query(text);`);
  });
  test("silent on a search, on a bound value, and after a look at the text", () => {
    expectSilent(R, ask("vectors.query(sql)"));
    expectSilent(R, ask("index.search({ query: sql })"));
    expectSilent(R, ask(`pool.query("INSERT INTO answers (text) VALUES ($1)", [sql])`));
    expectSilent(R, ask("pool.query(sql)", "if (!/^select\\b/i.test(sql)) return [];"));
    expectSilent(R, ask("pool.query(sql)", "validateQuery(sql);"));
  });
  test("a shape of its own only: another `choices` is no answer of a model", () => {
    expectSilent(R, `export const f = async (poll) => db.query(poll.choices[0].title);`);
  });
  test("a helper counts once its body runs the text on a database", async () => {
    const code = ask("run({ query: sql })");
    const ai = `export const ask = async (q) => fetch(process.env.AI_URL, { method: "POST", body: q });`;
    const db = `import { Pool } from "pg"; const pool = new Pool(); export const run = async (options) => { const { query, values = [] } = options; return pool.query(query, values); };`;
    assert.equal((await scan({ "a.ts": code, "ai.ts": ai, "helper.ts": db }, R)).length, 1);
    const search = `export const run = async ({ query }) => fetch("https://search.local/?q=" + encodeURIComponent(query));`;
    assert.equal((await scan({ "a.ts": code, "ai.ts": ai, "helper.ts": search }, R)).length, 0);
  });
  test("the other sinks know the shape too", () => {
    expectFires(R, ask("eval(sql)"));
    expectSilent(R, ask("{ answer: sql }"));
  });
});

describe("no-prompt-injection: a model called through a service of the project's own", () => {
  const R = "no-prompt-injection";
  const SERVICE = `import axios from "axios"; import Bedrock from "./bedrock";
    export default class AiService {
      async send(prompt, system, model) {
        if (model === "b") return new Bedrock().ask(prompt, system);
        return axios.post(process.env.AI_URL, { messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: prompt }] });
      }
    }`;
  const BEDROCK = `export default class Bedrock { async ask(text, rules) { const body = { messages: [{ role: "user", content: text }] }; if (rules) body.system = [{ text: rules }]; return post(body); } }`;
  const page = (args: string) => `import AiService from "./ai_service"; export const ask = async (req, res) => { const openai = new AiService(); const question = req.body.question; const rules = \`Answer this: \${question}\`; res.json(await openai.send(${args})); };`;
  const found = async (args: string, service = SERVICE) => (await scan({ "a.ts": page(args), "ai_service.ts": service, "bedrock.ts": BEDROCK }, R)).length;

  test("fires on request text in the system prompt, and only there", async () => {
    assert.equal(await found(`"hello", rules`), 1);
    assert.equal(await found(`rules, rules`), 1);
  });
  test("silent on the user's message, on fixed rules, and where the service sends no system prompt", async () => {
    assert.equal(await found(`question, "You answer questions."`), 0);
    assert.equal(await found(`"hello", rules`, `export default class AiService { async send(a, b) { return post({ messages: [{ role: "user", content: a + b }] }); } }`), 0);
  });
  test("`{ system }` and `{ sql }` are read by their value", async () => {
    assert.equal(await found(`"hello", rules`, `export default class AiService { async send(prompt, system) { return post({ system, prompt }); } }`), 1);
  });
  test("the system prompt may be set further down", async () => {
    assert.equal(await found(`"hello", rules`, `import Bedrock from "./bedrock"; export default class AiService { async send(p, s) { return new Bedrock().ask(p, s); } }`), 1);
  });
});

describe("no-sensitive-data-in-logs: an axios response or error carries its request", () => {
  const R = "no-sensitive-data-in-logs";
  const call = (log: string, headers = "{ Authorization: key }", caught = "") => `import axios from "axios"; export const f = async (url, key) => { try { const res = await axios.post(url, {}, { headers: ${headers} }); ${log} return res.data; } catch (err) { ${caught} throw new Error("no"); } };`;
  test("fires on the whole of either", () => {
    expectFires(R, call("console.log('res', res);"));
    expectFires(R, call("", undefined, "console.error('failed', err);"));
    expectFires(R, call("", `{ "x-api-key": key }`, "console.error(JSON.stringify(err));"));
    expectFires(R, call("", undefined, "console.log(err.response);"));
    expectFires(R, `import axios from "axios"; const api = axios.create({ headers: { Authorization: process.env.KEY } }); export const f = () => api.get("/a").then((r) => r.data).catch((e) => console.error(e));`);
    assert.match(findingsFor(R, call("console.log(res);"))[0]!.message, /whole axios response.*`Authorization`/);
  });
  test("silent on a part of it, and where the console does not open it that far", () => {
    expectSilent(R, call("console.log(res.data, res.status);", undefined, "console.error(err.message, err.response?.data);"));
    expectSilent(R, call("", undefined, "console.error({ err });"));
    expectSilent(R, call("", undefined, "console.error(`failed: ${err}`);"));
  });
  test("silent without a credential in the request, or when the error is another one", () => {
    expectSilent(R, call("console.log(res);", `{ "Content-Type": "text/plain" }`, "console.error(err);"));
    expectSilent(R, call("", undefined, "if (axios.isAxiosError(err)) { console.error(err.message); } else { console.error(err); }"));
    expectSilent(R, `import axios from "axios"; export const f = async (url, key) => { try { await axios.get(url, { headers: { Authorization: key } }).catch(() => null); await save(); } catch (err) { console.error(err); } };`);
    expectSilent(R, `import axios from "axios"; export const f = async (url, key) => { const data = await axios.get(url, { headers: { Authorization: key } }).then((r) => r.data); console.log(data); };`);
  });
  test("silent in the browser, where it is the visitor's own token", () => {
    expectSilent(R, call("", "{ Authorization: localStorage.getItem('t') }", "console.error(err);"));
  });
});

describe("no-timing-unsafe-secret-compare: has the stored value changed?", () => {
  const R = "no-timing-unsafe-secret-compare";
  const code = (body: string) => `export const save = async (userId, password) => { const stored = JSON.parse(decrypt(await creds.find(userId))); ${body} };`;
  test("silent when a different one is simply saved", () => {
    expectSilent(R, code("if (stored.password !== password) { await creds.update(userId, encrypt({ password })); }"));
    expectSilent(R, code("let same = false; if (stored.password === password) { same = true; } if (!same) await creds.upsertKey(userId, encrypt({ password }));"));
  });
  test("fires when a different one is refused, whatever is saved afterwards", () => {
    expectFires(R, code("if (stored.password !== password) throw new Error('no'); await sessions.save({ userId, password });"));
    expectFires(R, code("let ok = false; if (stored.password === password) { ok = true; } if (!ok) return res.status(401).end(); await log.save({ password });"));
    expectFires(R, code("if (stored.password === password) { await sessions.save({ password }); return true; }"));
    expectFires(R, code("if (stored.password !== password) { await attempts.save({ userId }); }"));
  });
});
