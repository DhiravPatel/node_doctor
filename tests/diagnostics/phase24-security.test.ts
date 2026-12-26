/**
 * Phase 24, security rules: a merge that cannot reach `Object.prototype`, a shell
 * helper only ever given fixed words, awaited `exec` under another name, and an
 * outbound address whose host the caller does not choose. Every silent case is paired
 * with one that differs only in the fact the rule is supposed to judge.
 */

import { describe, it } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-prototype-pollution: a merge that builds a new object", () => {
  const RULE = "no-prototype-pollution";
  const merge = (target: string, write = "out[k] = merge(a[k], b[k]);") => `
function merge(a, b) {
  if (typeof a !== "object" || typeof b !== "object") return b;
  const out = ${target};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) ${write}
  return out;
}`;

  it("is silent when every write lands in an object made by the call", () => {
    expectSilent(RULE, merge("{}"));
    expectSilent(RULE, merge("{ ...a }"));
  });

  it("fires when the object written to came from outside", () => {
    expectFires(RULE, merge("a"));
    expectFires(RULE, "function merge(a, b) { for (const k of Object.keys(b)) { if (typeof b[k] === 'object') merge(a[k], b[k]); else a[k] = b[k]; } return a; }");
  });

  it("fires when a write goes below the new object, or into another one as well", () => {
    expectFires(RULE, merge("{}", "{ out[k] = merge(a[k], b[k]); Object.assign(out[k], b[k]); }"));
    expectFires(RULE, merge("{}", "{ out[k] = merge(a[k], b[k]); a[k] = out[k]; }"));
  });

  it("fires when the new object is shared by every call", () => {
    expectFires(RULE, "const out = {}; function merge(a, b) { for (const k of Object.keys(b)) { out[k] = b[k]; merge(a[k], b[k]); } }");
  });
});

describe("no-exec-with-interpolation: who fills the parameter", () => {
  const RULE = "no-exec-with-interpolation";
  const helper = (calls: string, declare = "function has(cmd)") => `
import { execSync } from "node:child_process";
${declare} { execSync(\`\${cmd} --version\`); return true; }
${calls}`;

  it("is silent when every caller of a private function passes a fixed word", () => {
    expectSilent(RULE, helper('if (!has("docker")) stop(); if (!has("docker-compose")) stop();'));
    expectSilent(RULE, helper('has("git");', "const has = (cmd) =>"));
  });

  it("fires when one caller passes something else", () => {
    expectFires(RULE, helper('has("docker"); has(process.argv[2]);'));
    expectFires(RULE, helper('has("docker"); has(name);'));
  });

  it("fires when a caller could be out of sight", () => {
    expectFires(RULE, helper('has("docker");', "export function has(cmd)"));
    expectFires(RULE, helper('has("docker"); tools.forEach(has);'));
    expectFires(RULE, helper(""));
  });

  it("does not take escaping for SQL as escaping for a shell", () => {
    expectFires(RULE, helper("has(mysql.escape(name));"));
  });

  it("fires when the parameter is replaced before use", () => {
    expectFires(RULE, 'function has(cmd) { cmd = pick(cmd); execSync(`${cmd} --version`); } has("docker");');
  });
});

describe("no-exec-with-interpolation: exec wrapped by promisify", () => {
  const RULE = "no-exec-with-interpolation";

  const wrap = (name: string, from: string, command: string) =>
    `import { ${name} } from "${from}"; import { promisify } from "util"; const run = promisify(${name}); app.post("/clone", async (req, res) => { await run(${command}); });`;

  it("fires under whatever name the wrapped function has", () => {
    expectFires(RULE, wrap("exec", "node:child_process", "`git clone ${req.body.url}`"));
    expectFires(RULE, 'const util = require("util"); const cp = require("child_process"); const execAsync = util.promisify(cp.exec); app.post("/clone", async (req, res) => { const { url } = req.body; await execAsync("git clone " + url); });');
  });

  it("is silent for execFile, a command of the program's own, and an exec that is not a shell", () => {
    expectSilent(RULE, wrap("execFile", "node:child_process", "`${req.body.url}/tool`"));
    expectSilent(RULE, wrap("exec", "node:child_process", "`${settings.command} ps -a`"));
    expectSilent(RULE, wrap("exec", "./database.js", "`select ${req.body.url}`"));
  });
});

describe("no-ssrf-unvalidated-url: who chooses the host", () => {
  const RULE = "no-ssrf-unvalidated-url";
  const handler = (body: string) => `app.get("/x", async (req, res) => { ${body} });`;

  it("is silent when the host is settled before the caller's text", () => {
    expectSilent(RULE, handler("await axios.get(`${API_URL}${VERSION}/${req.params.id}/posts`);"));
    expectSilent(RULE, handler("await fetch(`https://zoom.us/oauth/token?code=${req.query.code}`);"));
    expectSilent(RULE, handler("let url = process.env.API + 'v4/accounts/' + req.params.id; await axios.get(url);"));
  });

  it("fires when the caller's text comes before the host ends", () => {
    expectFires(RULE, handler("await axios.get(`${req.query.base}${VERSION}/posts`);"));
    expectFires(RULE, handler("await fetch(`https://${req.query.shop}/oauth/token`);"));
    expectFires(RULE, handler("let url = process.env.API + req.params.id; await axios.get(url);"));
    expectFires(RULE, handler("let url = '/health'; if (req.query.url) url = req.query.url; await axios.get(url);"));
  });

  it("looks at the address of a request object, not at its body", () => {
    expectSilent(RULE, handler('await axios({ method: "post", url: "https://api.example.com/v1", data: req.body });'));
    expectSilent(RULE, handler('const options = { url: "https://api.example.com/v1", data: req.body }; await axios(options);'));
    expectFires(RULE, handler('await axios({ method: "post", url: req.body.url, data: {} });'));
    expectFires(RULE, handler('const options = { baseURL: req.body.host, url: "/v1" }; await axios(options);'));
  });

  it("accepts a check by name only when it was given the same value", () => {
    const token = "await fetch(`${server}/oauth/token`);";
    expectSilent(RULE, handler(`const server = req.query.server; if (!isAuthorizedServer(server)) return res.end(); ${token}`));
    expectFires(RULE, handler(`const server = req.query.server; res.locals.back = getSafeRedirectUrl(req.query.back); ${token}`));
    expectFires(RULE, handler(`const server = req.query.server; if (!isReachable(server)) return res.end(); ${token}`));
  });
});

describe("no-open-redirect: a destination held in a `let`", () => {
  const RULE = "no-open-redirect";
  const handler = (body: string) => `app.get("/x", (req, res) => { ${body} });`;

  it("judges every value the variable is given", () => {
    expectSilent(RULE, handler("let to = '/orders'; if (req.query.id) to = `/orders/${req.query.id}`; res.redirect(to);"));
    expectFires(RULE, handler("let to = '/orders'; if (req.query.next) to = req.query.next; res.redirect(to);"));
  });
});
