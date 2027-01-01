/**
 * Phase 25: replies that hide a failure, promises nobody settles, conditions that decide
 * themselves, and three wrong findings. Every silent case is paired with one that differs
 * only in the fact the rule is supposed to judge.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectCapabilities, discoverProject } from "../../src/core/project.ts";
import { scanProject } from "../../src/core/scan.ts";
import { dockerfileRunsAsRoot } from "../../src/diagnostics/container/dockerfile-runs-as-root.ts";
import { canonicalRepository } from "../../src/diagnostics/container/dockerfile.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

let root = "";
before(async () => void (root = await mkdtemp(join(tmpdir(), "nd-p25r-"))));
after(() => rm(root, { recursive: true, force: true }));

let n = 0;
const EXPRESS_4 = '{"name":"app","dependencies":{"express":"^4.18.2"}}';
const project = async (files: Record<string, string>): Promise<string> => {
  const dir = join(root, `p${n++}`);
  for (const [path, text] of Object.entries({ "package.json": EXPRESS_4, ...files })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
};

const linesOf = async (dir: string, rule: string, only?: string[]): Promise<string[]> => {
  const report = await scanProject({ rootDirectory: dir, ...(only ? { only: only.map((f) => join(dir, f)) } : {}) });
  return report.findings.filter((f) => f.diagnostic === rule).map((f) => `${f.normalizedFilePath}:${f.line}`);
};

const scanned = async (files: Record<string, string>, rule: string): Promise<string[]> => linesOf(await project(files), rule);

// ---------------------------------------------------------------------------

describe("no-error-response-with-success-status: a body filled in by the catch", () => {
  const RULE = "no-error-response-with-success-status";
  const handler = (inCatch: string, name = "save") => `
    async function ${name}(req, res) {
      const result = { success: "1", error: "", message: "Saved" };
      try { await store(req.body); res.send(result); } catch (err) { ${inCatch} }
    }`;

  it("reports the failure written into an object that is then sent", () => {
    expectFires(RULE, handler(`result.error = err.message; res.send(result);`));
    expectFires(RULE, handler(`result["error"] = "1"; return res.json(result);`));
    expectFires(RULE, handler(`result.message = err.message; return res.status(200).json(result);`));
    expectFires(RULE, handler(`result.success = false; res.send(result);`));
    // Nothing written: the object is what it was before the failure.
    expectSilent(RULE, handler(`log(err); res.send(result);`));
  });

  it("reads a whole object put into the variable", () => {
    const code = (value: string) => `async function h(req, res) { let out; try { out = await load(); } catch (e) { out = ${value}; } res.send(out); }`;
    expectFires(RULE, code(`{ error: e.message }`)); // one line further down, still a failure sent as a 200
    expectSilent(RULE, code(`{ rows: [] }`));
    const inside = (value: string) => `async function h(req, res) { let out; try { res.send(await load()); } catch (e) { out = ${value}; res.send(out); } }`;
    expectFires(RULE, inside(`{ error: "failed" }`));
    expectSilent(RULE, inside(`{ data: [] }`));
    expectSilent(RULE, inside(`await fromCache()`));
  });

  it("does not take an empty error for an error", () => {
    for (const none of [`""`, "null", "0", "false", "undefined", "[]"]) {
      expectSilent(RULE, handler(`result.error = ${none}; result.data = cached; res.send(result);`));
      expectSilent(RULE, handler(`res.send({ error: ${none}, data: cached });`));
    }
    expectFires(RULE, handler(`result.error = 1; res.send(result);`));
    expectFires(RULE, handler(`res.send({ error: 1 });`));
  });

  it("lets the last value of a key win", () => {
    expectSilent(RULE, handler(`result.error = "1"; result.error = ""; res.send(result);`));
    expectFires(RULE, handler(`result.error = ""; result.error = "1"; res.send(result);`));
  });

  it("counts only what always runs before the send", () => {
    expectSilent(RULE, handler(`if (err.fatal) { result.error = "1"; } res.send(result);`));
    expectSilent(RULE, handler(`res.send(result); result.error = "1";`));
    expectSilent(RULE, handler(`if (err.fatal) { result.error = "1"; } else { res.send(result); }`));
    expectFires(RULE, handler(`result.error = "1"; if (err.fatal) { res.send(result); }`));
  });

  it("reads the variable that is sent, not another of that name", () => {
    expectSilent(RULE, handler(`other.error = "1"; res.send(result);`));
    expectSilent(RULE, handler(`{ const result = {}; result.error = "1"; } res.send(result);`));
  });

  it("keeps the exclusions of the rule", () => {
    expectSilent(RULE, handler(`result.error = "1"; res.status(500).send(result);`));
    expectSilent(RULE, handler(`res.status(err.code); result.error = "1"; res.send(result);`));
    expectSilent(RULE, handler(`result.error = "1"; res.send(result);`, "paymentWebhook"));
    expectSilent(RULE, handler(`result.data = null; result.errors = [err.message]; res.send(result);`));
  });

  it("is one finding per file, with the number of places", () => {
    const send = `result.error = "1"; res.send(result);`;
    const [two, ...rest] = expectFires(RULE, handler(send, "a") + handler(send, "b"));
    assert.equal(rest.length, 0);
    assert.match(two!.message, /in 1 more place in this file/);
    assert.match(findingsFor(RULE, handler(send, "a") + handler(send, "b") + handler(send, "c"))[0]!.message, /in 2 more places in this file/);
    assert.doesNotMatch(findingsFor(RULE, handler(send))[0]!.message, /more place/);
    // The literal form is still reported where it stands.
    assert.equal(findingsFor(RULE, handler(send, "a") + handler(`res.send({ error: "1" });`, "b") + handler(`res.send({ error: "1" });`, "c")).length, 3);
  });
});

describe("no-error-response-with-success-status: an object returned from an AdonisJS action", () => {
  const RULE = "no-error-response-with-success-status";
  const adonis = { capabilities: ["node", "esm", "typescript", "adonis"] };
  const controller = (method: string, more = "") => `
    import type { HttpContext } from "@adonisjs/core/http";
    export default class UsersController { ${method} ${more} }`;
  const action = (inCatch: string, head = "async store({ request }: HttpContext)") =>
    controller(`${head} { try { return await User.create(request.all()); } catch (err: any) { ${inCatch} } }`);
  const FAILED = `return { status: false, error: err.message };`;

  it("reports a failure that goes out as a 200", () => {
    const [found] = expectFires(RULE, action(FAILED), adonis);
    assert.match(found!.message, /AdonisJS sends the object this action returns with HTTP 200/);
    expectFires(RULE, action(FAILED, "async store(ctx: HttpContext)").replace("request.all()", "ctx.request.all()"), adonis);
    expectFires(RULE, action(`return { error: "Something went wrong" };`), adonis);
    expectSilent(RULE, action(`return { status: true, data: [] };`), adonis);
    expectSilent(RULE, action(`return { locationReviews: [] };`), adonis);
  });

  it("means AdonisJS only", () => {
    expectSilent(RULE, action(FAILED), { capabilities: ["node", "esm", "express"] });
  });

  it("does not take a helper for an action", () => {
    // The context's request, not the context: three callers in the file read `error`.
    expectSilent(RULE, action(`return { kind: "error", error: err.message };`, `private async build(request: HttpContext["request"])`), adonis);
    expectSilent(RULE, action(`return { kind: "error", error: err.message };`, `async build(request: HttpContext["request"])`), adonis);
    expectSilent(RULE, action(FAILED, "private async store({ request }: HttpContext)"), adonis);
    expectSilent(RULE, action(FAILED, "protected async store({ request }: HttpContext)"), adonis);
    expectSilent(RULE, action(FAILED, "async store({ request }: Options)"), adonis);
    const helper = `async store({ request }: HttpContext) { try { return await go(request); } catch (err: any) { ${FAILED} } }`;
    expectSilent(RULE, controller(helper, `async show(ctx: HttpContext) { const r = await this.store(ctx); return ctx.response.status(500).send(r); }`), adonis);
    expectFires(RULE, controller(helper, `async show(ctx: HttpContext) { return other.store(ctx); }`), adonis);
  });

  it("does not take middleware for an action", () => {
    expectSilent(RULE, action(FAILED, "async handle({ request }: HttpContext, next: NextFn)"), adonis);
  });

  it("does not take a callback's value for the answer", () => {
    expectSilent(RULE, action(`return jobs.map((job) => { return { error: "x" }; });`), adonis);
  });

  it("sees a status, or an answer, given before the return", () => {
    const withResponse = "async store({ request, response }: HttpContext)";
    expectSilent(RULE, action(`response.status(500); ${FAILED}`, withResponse), adonis);
    expectSilent(RULE, action(`response.status(err.status); ${FAILED}`, withResponse), adonis);
    expectSilent(RULE, action(`response.badRequest({ message: "no" }); ${FAILED}`, withResponse), adonis);
    expectSilent(RULE, action(`ctx.response.status(500); ${FAILED}`, "async store(ctx: HttpContext)"), adonis);
    expectFires(RULE, action(`response.header("x-id", "1"); ${FAILED}`, withResponse), adonis);
    expectFires(RULE, action(`response.status(200); ${FAILED}`, withResponse), adonis);
  });

  it("keeps the webhook exclusion", () => {
    expectSilent(RULE, action(FAILED, "async updateCallbackUrl({ request }: HttpContext)"), adonis);
  });
});

describe("no-error-response-with-success-status: a status set by an enclosing catch", () => {
  const RULE = "no-error-response-with-success-status";
  const nested = (before: string, afterwards = "") => `
    app.post("/x", async (req, res) => {
      try { await save(req.body); } catch (err) {
        ${before}
        try { await audit(err); } catch (e2) { res.send({ success: false, error: e2.message }); }
        ${afterwards}
      }
    });`;

  it("counts one that always runs before the nested try", () => {
    expectFires(RULE, nested(""));
    expectSilent(RULE, nested("res.status(500);"));
    expectSilent(RULE, nested("res.status(err.code);"));
    expectFires(RULE, nested("res.status(200);"));
  });

  it("does not count one that may not have run", () => {
    expectFires(RULE, nested("if (err.fatal) res.status(500);"));
    expectFires(RULE, nested("if (err.fatal) { res.status(500); }"));
    expectFires(RULE, nested("", "res.status(500);"));
    expectFires(RULE, nested("later(() => { res.status(500); });"));
  });
});

// ---------------------------------------------------------------------------

describe("no-async-executor: an async callback inside a synchronous executor", () => {
  const RULE = "no-async-executor";
  const promise = (body: string, params = "resolve, reject") => `export const f = (req, api) => new Promise((${params}) => { ${body} });`;

  it("reports an await that can fail before resolve is called", () => {
    expectFires(RULE, promise(`req.on("end", async () => { resolve(await api.save(1)); });`));
    expectFires(RULE, promise(`setTimeout(async () => { const x = await api.load(); done(x); resolve(x); }, 5);`));
    expectFires(RULE, promise(`gm(req).toBuffer(async (error, buffer) => { if (error) return reject(error); await store(buffer); resolve(buffer); });`));
    expectFires(RULE, promise(`req.on("data", push).on("end", async () => { await api.save(1); resolve(); });`));
    expectFires(RULE, `const toJpeg = (c) => new Promise((resolve, reject) => c.toBlob(async (b) => (b ? resolve(await b.arrayBuffer()) : reject(new Error("no")))));`);
    // Passing `resolve` on is a use of it.
    expectFires(RULE, promise(`req.on("end", async () => { await api.prepare(); api.pipe().on("finish", resolve); });`));
  });

  it("reports one that is called on the spot", () => {
    const iife = (after: string, body = "resolve(await api.load());") => promise(`${after.includes("void") ? "void " : ""}(async () => { ${body} })()${after.replace("void", "")};`);
    expectFires(RULE, iife(""));
    expectFires(RULE, iife("void"));
    expectSilent(RULE, iife(".catch(reject)"));
    expectSilent(RULE, iife("void", "try { resolve(await api.load()); } catch (e) { reject(e); }"));
  });

  it("is silent when the failure is dealt with", () => {
    const callback = (body: string) => promise(`req.on("end", async () => { ${body} });`);
    expectSilent(RULE, callback("try { resolve(await api.load()); } catch (e) { reject(e); }"));
    expectSilent(RULE, callback("try { resolve(await api.load()); } catch (e) { await api.log(e); reject(e); }"));
    expectFires(RULE, callback("try { resolve(await api.load()); } finally { done(); }"));
    expectSilent(RULE, callback("const x = await api.load().catch(() => null); resolve(x);"));
    expectSilent(RULE, callback("const x = await api.load().then(read, reject); resolve(x);"));
    expectFires(RULE, callback("const x = await api.load().then(read); resolve(x);"));
    expectSilent(RULE, callback("await new Promise((next) => setTimeout(next, 5)); await sleep(5); resolve();"));
    expectSilent(RULE, callback("await Promise.allSettled(api.jobs()); resolve();"));
  });

  it("needs the await to stand between the event and resolve", () => {
    const callback = (body: string) => promise(`req.on("end", async () => { ${body} });`);
    expectSilent(RULE, callback("resolve(1); await api.cleanUp();"));
    expectSilent(RULE, callback("await api.log();"));
    expectSilent(RULE, callback("if (req.bad) { await api.log(); } else { resolve(1); }"));
    expectSilent(RULE, callback("if (req.bad) { await api.log(); return; } resolve(1);"));
    expectFires(RULE, callback("if (req.bad) { await api.log(); } resolve(1);"));
  });

  it("is silent when somebody looks at the callback's promise, or a timer settles this one", () => {
    expectSilent(RULE, promise(`limit(async () => { resolve(await api.load()); }).catch(reject);`));
    expectSilent(RULE, promise(`api.open().then(async (c) => { resolve(await c.load()); }).catch(reject);`));
    expectSilent(RULE, promise(`req.items.forEach(async (i) => { await api.save(i); resolve(i); });`));
    const parse = `req.on("message", async (m) => { resolve(await api.parse(m)); });`;
    expectSilent(RULE, promise(`setTimeout(() => reject(new Error("timeout")), 5000); ${parse}`));
    expectFires(RULE, promise(`setTimeout(() => log("slow"), 5000); ${parse}`));
  });

  it("says something else about work that runs again", () => {
    const [poll] = expectFires(RULE, promise(`const t = setInterval(async () => { const x = await api.get(); if (x.ok) { clearInterval(t); resolve(x); } }, 2000);`));
    assert.match(poll!.message, /as long as the runs keep failing/);
    assert.doesNotMatch(poll!.message, /waits forever/);
    const [once] = expectFires(RULE, promise(`setTimeout(async () => { resolve(await api.get()); }, 2000);`));
    assert.match(once!.message, /waits forever/);
    assert.doesNotMatch(once!.message, /keep failing/);
  });

  it("is an error without any reject, a warning when some failures are rejected", () => {
    const [none] = expectFires(RULE, promise(`req.on("end", async () => { resolve(await api.save(1)); });`));
    const [some] = expectFires(RULE, promise(`req.on("end", async (e) => { if (e) return reject(e); resolve(await api.save(1)); });`));
    assert.deepEqual([none!.severity, some!.severity], ["error", "warn"]);
  });

  it("leaves tests to their runner", () => {
    const code = promise(`req.on("end", async () => { resolve(await api.save(1)); });`);
    expectSilent(RULE, `import { it } from "vitest"; ${code} it("works", () => f());`, { filePath: "src/f.test.ts" });
  });

  it("judges an executor inside another one by itself", () => {
    const found = findingsFor(RULE, promise(`resolve(new Promise((done) => { req.on("end", async () => { done(await api.load()); }); }));`));
    assert.equal(found.length, 1);
  });

  const store = (body: string) => `export class Store { async save(x) { ${body} } }`;
  const caller = `
import { Store } from "./store.js";
export class Hooks {
  constructor() { this.store = new Store(); }
  run(work) {
    return new Promise((resolve, reject) => {
      work(async (error, data) => {
        if (error) return reject(error);
        await this.store.save(data);
        resolve(data);
      });
    });
  }
}`;

  it("reads the awaited helper in another file before blaming the callback", async () => {
    const quiet = "if (x) { try { await write(x); } catch (error) { report(error); } }";
    assert.deepEqual(await scanned({ "store.js": store(quiet), "hooks.js": caller }, RULE), []);
    assert.deepEqual(await scanned({ "store.js": store(quiet.replace("report(error);", "report(error); throw error;")), "hooks.js": caller }, RULE), ["hooks.js:7"]);
    assert.deepEqual(await scanned({ "store.js": store("await write(x);"), "hooks.js": caller }, RULE), ["hooks.js:7"]);
    assert.deepEqual(await scanned({ "store.js": store("try { return write(x); } catch { return null; }"), "hooks.js": caller }, RULE), ["hooks.js:7"]);
  });

  it("reads a helper that answers every failure with a value", async () => {
    const target = (lookup: string) => `
      async function resolveTarget(url) {
        if (!url) return "no url";
        let found;
        ${lookup}
        return { ip: found[0].address, port: 443 };
      }
      export function post(url) {
        return new Promise((resolve) => {
          void (async () => {
            const target = await resolveTarget(url);
            if (typeof target === "string") { resolve({ ok: false }); return; }
            send(target, (status) => resolve({ ok: status < 300 }));
          })();
        });
      }`;
    assert.deepEqual(await scanned({ "post.js": target(`try { found = await dns.lookup(url); } catch { return "not found"; }`) }, RULE), []);
    assert.deepEqual(await scanned({ "post.js": target(`found = await dns.lookup(url);`) }, RULE), ["post.js:10"]);
  });

  it("follows a helper that is called with a receiver of its own", async () => {
    const api = (body: string) => `async function request(path) { ${body} }\nmodule.exports = { request };`;
    const node = `
const { request } = require("./api");
exports.wait = function (id) {
  return new Promise((resolve) => {
    const timer = setInterval(async () => { const image = await request.call(this, id); clearInterval(timer); resolve(image); }, 2000);
  });
};`;
    assert.deepEqual(await scanned({ "api.js": api("try { return await get(path); } catch { return null; }"), "node.js": node }, RULE), []);
    assert.deepEqual(await scanned({ "api.js": api("return await get(path);"), "node.js": node }, RULE), ["node.js:5"]);
  });
});

// ---------------------------------------------------------------------------

describe("no-constant-condition: comparisons that decide themselves", () => {
  const RULE = "no-constant-condition";
  const test = (condition: string) => `function f(x, a, b, list, id) { if (${condition}) go(); }`;

  it("knows one value cannot equal two", () => {
    for (const always of [`x !== "A" || x !== "B"`, `a.kind != "A" || a.kind != "B"`, `x != "" || x != null`, `x !== "" || x !== undefined`, `x !== null || x !== undefined`, `x != 10 || b || x != 11`, `"A" !== x || "B" !== x`, `x !== -1 || x !== 0`]) {
      assert.match(expectFires(RULE, test(always))[0]!.message, /always true/, always);
    }
    for (const never of [`x == 5 && x == 6`, `a.reason == undefined && a.reason == ""`, `x === "A" && b && x === "B"`, `typeof x === "string" && typeof x === "number"`]) {
      assert.match(expectFires(RULE, test(never))[0]!.message, /always false/, never);
    }
    for (const fine of [`x !== "A" && x !== "B"`, `x === "A" || x === "B"`, `x !== "A" || x !== "A"`, `x !== "A" || b !== "B"`, `x !== "A" || x === "B"`, `x !== "A" || x !== b`]) expectSilent(RULE, test(fine));
  });

  it("knows == converts before it compares", () => {
    for (const both of [`x != 0 || x != ""`, `x != 0 || x != "0"`, `x == 5 && x == "5"`, `x == 1 && x == true`, `x != null || x != undefined`]) expectSilent(RULE, test(both));
    expectFires(RULE, test(`x !== 5 || x !== "5"`));
    expectFires(RULE, test(`x == 0 && x == null`));
  });

  it("does not compare two readings of something that changes", () => {
    expectSilent(RULE, test(`next() !== "A" || next() !== "B"`));
    expectSilent(RULE, test(`a[b++] == 1 && a[b++] == 2`));
    expectSilent(RULE, test(`x == 1 && (x = 2) && x == 2`));
    expectSilent(RULE, test(`a.state === "idle" && start(a) && a.state === "busy"`));
  });

  it("looks outside an if as well", () => {
    expectFires(RULE, `const shown = rows.filter((r) => r.type !== "A" || r.type !== "B");`);
    assert.equal(findingsFor(RULE, test(`x !== "A" || x !== "B" || x !== "C"`)).length, 1);
  });

  it("knows the eight answers of typeof", () => {
    assert.match(expectFires(RULE, test(`typeof x == "Number"`))[0]!.message, /always false/);
    assert.match(expectFires(RULE, test(`typeof x !== "array"`))[0]!.message, /always true/);
    expectFires(RULE, test(`"undefned" === typeof x`));
    for (const real of ["undefined", "object", "boolean", "number", "string", "function", "symbol", "bigint", "unknown"]) expectSilent(RULE, test(`typeof x === "${real}"`));
    expectSilent(RULE, test(`typeof x === a.type`));
  });

  it("reports a typeof compared without quotes once per file", () => {
    const [one, ...rest] = expectFires(RULE, test(`typeof x !== undefined`) + test(`typeof a.b == undefined`) + test(`typeof b != null`));
    assert.equal(rest.length, 0);
    assert.match(one!.message, /always true.* 2 more tests in this file have/);
    expectSilent(RULE, test(`typeof x !== "undefined"`));
  });

  it("reports a member compared with itself, not a test for NaN", () => {
    expectFires(RULE, `const missing = local.filter((l) => !remote.some((r) => r.tagId === l.tagId && r.id === r.id));`);
    expectSilent(RULE, `const missing = local.filter((l) => !remote.some((r) => r.tagId === l.tagId && r.id === l.id));`);
    expectSilent(RULE, test(`x === x`));
    expectSilent(RULE, test(`a.value !== a.value`));
    expectSilent(RULE, test(`a.next() === a.next()`));
    expectSilent(RULE, test(`a["x y"] === a["xy"]`));
    expectSilent(RULE, `import { it } from "vitest"; it("is stable", () => { if (box.value === box.value) ok(); });`, { filePath: "src/box.test.ts" });
  });

  it("reports !indexOf only where the missing item is then added", () => {
    assert.match(expectFires(RULE, `if (!list.indexOf(id)) { list.push(id); }`)[0]!.message, /backwards/);
    expectFires(RULE, `if (id && !o.list.indexOf(ids[y])) o.list.push(ids[y]);`);
    expectFires(RULE, `!list.indexOf(id) && list.push(id);`);
    // jQuery's "starts with".
    expectSilent(RULE, `if (!name.indexOf("data-")) { name = name.slice(5); }`);
    expectSilent(RULE, `if (!url.indexOf("#")) { ids.push(url); }`);
    expectSilent(RULE, `if (!list.indexOf(id)) { other.push(id); }`);
    expectSilent(RULE, `if (!list.indexOf(id)) { list.push(next); }`);
    expectSilent(RULE, `if (list.indexOf(id) === -1) { list.push(id); }`);
    expectSilent(RULE, `if (!list.indexOf(id)) { move(id); } else { list.push(id); }`);
  });
});

// ---------------------------------------------------------------------------

describe("no-bigint-precision-loss: a value that was checked first", () => {
  const RULE = "no-bigint-precision-loss";
  const f = (body: string) => `const MAX = BigInt(Number.MAX_SAFE_INTEGER);\nexport function f(d, w) { const v = BigInt(d); ${body} }`;

  it("is silent once too large a value has left", () => {
    expectFires(RULE, f("return Number(v);"));
    expectSilent(RULE, f("if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null; return Number(v);"));
    expectSilent(RULE, f("if (v > MAX || v < -MAX) { throw new RangeError(d); } return Number(v);"));
    expectSilent(RULE, f("if (MAX < v) return null; return Number(v);"));
    expectSilent(RULE, f("if (v >= 2n ** 53n) return null; return rows.map((r) => r * Number(v));"));
    expectSilent(RULE, f("return v <= MAX && v >= -MAX ? Number(v) : v.toString();"));
    expectSilent(RULE, f("const fits = v <= MAX; return fits ? Number(v) : v.toString();"));
    expectSilent(RULE, f("const x = Number(v); if (!Number.isSafeInteger(x)) throw new RangeError(d); return x;"));
  });

  it("minds the direction, the limit and the variable", () => {
    expectFires(RULE, f(`if (v <= BigInt(Number.MAX_SAFE_INTEGER)) return "small"; return Number(v);`));
    expectFires(RULE, f("return v <= MAX ? v.toString() : Number(v);"));
    expectFires(RULE, f("if (v < -MAX) return null; return Number(v);"));
    expectFires(RULE, f("if (v > 2n ** 64n) return null; return Number(v);"));
    expectFires(RULE, f("if (w > MAX) return null; return Number(v);"));
    expectFires(RULE, f("if (v > MAX) log(v); return Number(v);"));
    expectFires(RULE, f("if (v > MAX && w) return null; return Number(v);"));
  });

  it("still reports unary plus, which throws at any size", () => {
    expectFires(RULE, f("if (v > MAX) return null; return +v;"));
  });
});

// ---------------------------------------------------------------------------

describe("express-async-handler-unprotected and the express-async-errors package", () => {
  const RULE = "express-async-handler-unprotected";
  const app = `const express = require("express");\nconst app = express();\napp.get("/u", async (req, res) => { res.json(await load(req.query.id)); });\n`;
  const pkg = (deps: object) => JSON.stringify({ name: "app", dependencies: { express: "^4.18.2", ...deps } });

  it("is off where the package protects every handler", async () => {
    assert.ok(detectCapabilities({ dependencies: { "express-async-errors": "^3.1.1" } }).has("express-async-errors"));
    assert.deepEqual(await scanned({ "app.js": app }, RULE), ["app.js:3"]);
    assert.deepEqual(await scanned({ "app.js": app, "package.json": pkg({ "express-async-errors": "^3.1.1" }) }, RULE), []);
  });

  it("does not protect one app because another app in the monorepo has it", async () => {
    const dir = await project({
      "package.json": '{"name":"mono","workspaces":["apps/*"]}',
      "apps/api/package.json": pkg({ "express-async-errors": "^3.1.1" }),
      "apps/sync/package.json": pkg({}),
      "apps/jobs/package.json": '{"name":"jobs"}',
    });
    const has = async (path: string) => (await discoverProject(join(dir, path))).capabilities.has("express-async-errors");
    assert.deepEqual([await has("apps/api"), await has("apps/sync"), await has("apps/jobs")], [true, false, true]);
  });
});

describe("express-async-handler-unprotected follows a handler passed by name", () => {
  const RULE = "express-async-handler-unprotected";
  const at = (route: string, body = "res.send(await loadMenu(req.params.id));") => `
    const express = require("express");
    const app = express();
    async function getMenu(req, res) { ${body} }
    ${route}`;

  it("reports one from the same file", () => {
    const [found] = expectFires(RULE, at(`app.get("/menu/:id", getMenu);`));
    assert.equal(found!.line, 4);
    expectFires(RULE, at(`app.get("/menu/:id", [auth, getMenu]);`));
    expectFires(RULE, at(`app.route("/menu/:id").get(getMenu);`));
    assert.equal(findingsFor(RULE, at(`app.get("/menu/:id", getMenu); app.post("/menu/:id", getMenu);`)).length, 1);
  });

  it("is silent without a route, with a wrapper, or with a try", () => {
    expectSilent(RULE, at(""));
    expectSilent(RULE, at(`app.get("/menu/:id", asyncHandler(getMenu));`));
    expectSilent(RULE, at(`app.get("/menu/:id", getMenu);`, "try { res.send(await loadMenu(1)); } catch (e) { res.sendStatus(500); }"));
    expectSilent(RULE, at(`app.get("/menu/:id", getMenu);`).replace("= express();", "= promiseRouter(express());"));
    expectSilent(RULE, at(`app.get("/menu/:id", getMenu);`).replace(`require("express")`, `require("polka")`));
  });

  const routes = `const express = require("express");
const router = express.Router();
const kot = require("./kot.service");
router.post("/cancel", kot.validate, kot.cancel);
module.exports = router;`;
  const service = (cancel: string, more = "") => `const common = require("./common");
let validate = async function (request, response, next) { try { await common.check(request); next(); } catch (e) { response.sendStatus(500); } };
let cancel = ${cancel};
${more}
module.exports = { validate, cancel };`;
  const common = `const check = async (r) => verify(r);
const quiet = async (r) => { try { return await verify(r); } catch (e) { await log(e); return null; } };
const query = (sql) => { try { return db.prepare(sql).all(); } catch (e) { throw "query failed " + e; } };
module.exports = { check, quiet, query };`;
  const files = (cancel: string, more?: string) => ({ "index.js": routes, "kot.service.js": service(cancel, more), "common.js": common });
  const handler = (body: string) => `async function (request, response) { ${body} }`;

  it("reports one from another file, where it is written", async () => {
    assert.deepEqual(await scanned(files(handler("response.send(await common.check(request.body));")), RULE), ["kot.service.js:3"]);
    assert.deepEqual(await scanned(files(`wrap(${handler("response.send(await common.check(request.body));")})`), RULE), []);
    assert.deepEqual(await scanned({ ...files(handler("response.send(await common.check(request.body));")), "index.js": routes.replace("kot.cancel)", "wrap(kot.cancel))") }, RULE), []);
    assert.deepEqual(await scanned({ ...files(handler("response.send(await common.check(request.body));")), "index.js": routes.replace(", kot.cancel", "") }, RULE), []);
  });

  it("is silent when every helper it awaits catches its own errors", async () => {
    assert.deepEqual(await scanned(files(handler("const r = await common.quiet(request.body); return response.send(r);")), RULE), []);
    // What the handler does besides can still throw.
    assert.deepEqual(await scanned(files(handler("const user = JSON.parse(request.body.user); return response.send(await common.quiet(user));")), RULE), ["kot.service.js:3"]);
    assert.deepEqual(await scanned(files(handler("const r = await common.quiet(1); return response.send(common.query(r));")), RULE), ["kot.service.js:3"]);
  });

  it("finds the handler of a changed route file, and knows a patched Express", async () => {
    const all = files(handler("response.send(await common.check(request.body));"));
    const dir = await project(all);
    assert.deepEqual(await linesOf(dir, RULE, ["index.js", "kot.service.js"]), ["kot.service.js:3"]);
    assert.deepEqual(await scanned({ ...all, "server.js": `require("express-async-errors");\nrequire("./index");` }, RULE), []);
  });
});

// ---------------------------------------------------------------------------

describe("express-missing-return-after-response past a guard that answers", () => {
  const RULE = "express-missing-return-after-response";
  const handler = (guard: string, refuse = `res.status(403).send({ message: "Device not mapped" });`) => `
    app.post("/menu", (req, res) => {
      if (req.body.isCaptain) {
        const device = findDevice(req.body.deviceId);
        if (!device) { ${refuse} }
      }
      ${guard}
      const menu = loadMenu(req.body.restaurantId);
      res.send({ menu });
    });`;

  it("reports the refusal when the later guard answers before it leaves", () => {
    const [found] = expectFires(RULE, handler(`if (!req.body.since) { res.status(400).send({ message: "Bad date" }); return; }`));
    assert.equal(found!.line, 5);
    // The code between may throw, so a second answer is not promised.
    assert.match(found!.message, /carries on past it/);
    assert.doesNotMatch(found!.message, /answers again/);
    expectFires(RULE, handler(`if (!req.body.since) { return res.status(400).send({ message: "Bad date" }); }`));
    expectSilent(RULE, handler(`if (!req.body.since) { res.status(400).send({}); return; }`, `return res.status(403).send({});`));
  });

  it("stops at an exit that has not answered", () => {
    expectSilent(RULE, handler("if (!req.body.since) { return; }"));
    expectSilent(RULE, handler("if (res.headersSent) { return; }"));
    expectSilent(RULE, handler("if (!req.body.since) { res.end(); return; }"));
    expectSilent(RULE, handler("if (!req.body.since) { audit(req); return; }"));
    expectSilent(RULE, handler("if (!req.body.since) { other.send({}); return; }"));
    expectSilent(RULE, handler("if (!req.body.since) { if (req.body.quiet) return; res.send({}); return; }"));
    expectSilent(RULE, `app.post("/m", (req, res) => { for (const d of req.body) { if (d.bad) { if (d.known) { res.send({}); } } } if (!req.x) { res.send({}); return; } });`);
  });
});

// ---------------------------------------------------------------------------

describe("dockerfile-runs-as-root knows the AWS mirror of the official images", () => {
  const found = (content: string): number => {
    let reports = 0;
    dockerfileRunsAsRoot.scan({ filePath: "/repo/Dockerfile", normalizedFilePath: "Dockerfile", content, committed: true, report: () => void reports++ });
    return reports;
  };
  const dockerfile = (image: string, user = "") => `FROM ${image}\nWORKDIR /app\nCOPY . .\n${user}CMD ["node", "server.js"]\n`;

  it("reports node from the mirror as it reports node", () => {
    assert.equal(found(dockerfile("node:22-alpine")), 1);
    assert.equal(found(dockerfile("public.ecr.aws/docker/library/node:22-alpine")), 1);
    assert.equal(found(dockerfile("public.ecr.aws/docker/library/node:22-alpine", "USER node\n")), 0);
    assert.equal(found(dockerfile("public.ecr.aws/docker/library/nginx:1.27")), 0);
  });

  it("does not guess at a vendor's image", () => {
    for (const image of ["public.ecr.aws/bitnami/node:22", "ghcr.io/docker/library-node:22", "public.ecr.aws/acme/library/node:22", "${REGISTRY}/docker/library/node:22"]) assert.equal(found(dockerfile(image)), 0, image);
  });

  it("strips only what names the mirror", () => {
    assert.equal(canonicalRepository("docker.io/library/node"), "node");
    assert.equal(canonicalRepository("1234.dkr.ecr.us-east-1.amazonaws.com/ecr-public/docker/library/node"), "node");
    assert.equal(canonicalRepository("1234.dkr.ecr.us-east-1.amazonaws.com/docker-hub/library/node"), "node");
    assert.equal(canonicalRepository("docker/library"), "docker/library");
    assert.equal(canonicalRepository("library"), "library");
    assert.equal(canonicalRepository("localhost:5000/acme/api"), "acme/api");
  });
});

describe("answers that a second look proved right", () => {
  const REPLY = "no-error-response-with-success-status";
  const EXECUTOR = "no-async-executor";
  const adonis = { capabilities: ["node", "esm", "adonis"] };

  it("a service that takes the context hands its result to the action", () => {
    const code = (name: string) => `export default class ${name} { async charge({ request }: HttpContext) { try { return await pay(request.body()); } catch (error) { return { status: false, error: error.message }; } } }`;
    expectFires(REPLY, code("PaymentController"), { ...adonis, filePath: "app/controllers/payment_controller.ts" });
    expectSilent(REPLY, code("PaymentService"), { ...adonis, filePath: "app/services/payment_service.ts" });
  });

  it("a status may be assigned, or set before the try", () => {
    const route = (before: string, inside: string) => `app.post("/x", async (req, res) => { const result = {}; ${before} try { await run(); } catch (err) { result.error = err.message; ${inside} res.json(result); } });`;
    expectFires(REPLY, route("", ""));
    expectSilent(REPLY, route("", "res.statusCode = 500;"));
    expectSilent(REPLY, route("res.status(502);", ""));
    expectFires(REPLY, route("", "res.statusCode = 200;"));
    expectFires(REPLY, route("", "other.statusCode = 500;"));
  });

  it("a finally settles the promise, and so does a wrapped await", () => {
    const run = (body: string, head = "") => `${head} export const stop = () => new Promise((resolve, reject) => { setTimeout(async () => { ${body} }, 100); });`;
    expectFires(EXECUTOR, run("await pool.end(); resolve();"));
    expectSilent(EXECUTOR, run("try { await pool.end(); } finally { resolve(); }"));
    const wrapped = "const [error, rows] = await to(load()); if (error) return reject(error); resolve(rows);";
    expectSilent(EXECUTOR, run(wrapped, 'import to from "await-to-js";'));
    expectFires(EXECUTOR, run(wrapped, 'import { to } from "./to.js";'));
  });
});

describe("allSettled results handed to another function", () => {
  const RULE = "no-unchecked-allsettled-result";
  const code = (step: string) => `async function run(jobs) { const settled = await Promise.allSettled(jobs); ${step} return settled.map((s) => s.value); }`;
  it("may be checked there, but not by a log line", () => {
    expectSilent(RULE, code("assertAllSucceeded(settled);"));
    expectFires(RULE, code("console.log(settled);"));
    expectFires(RULE, code("this.logger.info(settled);"));
    expectFires(RULE, code("assertAllSucceeded(jobs);"));
  });
});
