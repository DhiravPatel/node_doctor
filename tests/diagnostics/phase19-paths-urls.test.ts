/** Request text that chooses a file or a host, in one file and through calls. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DIAGNOSTICS_BY_ID } from "../../src/core/registry.ts";
import { lintSource, scanProject } from "../../src/core/scan.ts";

const HELPER = "no-tainted-sink-via-helper";

/** What the project rule says when a handler passes `value` to `run(v)`. */
const through = async (body: string, value = "req.query.v", before = "", load = ""): Promise<string[]> => {
  const dir = await mkdtemp(join(tmpdir(), "nd-p19-"));
  try {
    await writeFile(join(dir, "app.js"), `import express from "express"; import { run } from "./run.js"; const app = express();\napp.get("/x", async (req, res) => { ${before} res.json(await run(${value}, res)); });`);
    await writeFile(join(dir, "run.js"), `import fs from "node:fs"; import path from "node:path"; import axios from "axios"; import { readFile } from "node:fs/promises"; ${load}\nexport const run = async (v, res) => { ${body} };`);
    return (await scanProject({ rootDirectory: dir })).findings.filter((f) => f.diagnostic === HELPER).map((f) => f.message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("a path chosen by the caller, in another function", () => {
  const fires: Record<string, string> = {
    "the whole path": "return fs.readFileSync(v);",
    "a named import": "return readFile(`/srv/data/${v}`);",
    "fs.promises": `return fs.promises.unlink("/srv/data/" + v);`,
    "path.join": `return readFile(path.join(DIR, v));`,
    "path.join, held in a variable": `const full = path.join(DIR, v + ".json"); return readFile(full);`,
    "glued to a name, then joined": "return readFile(path.join(DIR, `bak-${v}`));",
    "a folder variable and a name": "return fs.createReadStream(DIR + v);",
    "one branch of a condition": "return readFile(v ? `/srv/data/${v}` : DEFAULT);",
    "res.sendFile": "return res.sendFile(v);",
  };
  for (const [name, body] of Object.entries(fires)) {
    test(`fires: ${name}`, async () => {
      const messages = await through(body);
      assert.equal(messages.length, 1, messages.join("\n"));
      assert.match(messages[0]!, /^`v` is request text.*path traversal\) \(app\.js:.* → run\.js:run\)/);
    });
  }

  const silent: Record<string, Parameters<typeof through>> = {
    "basename in the helper": ["return readFile(path.join(DIR, path.basename(v)));"],
    "a containment check in the helper": ["const full = path.resolve(DIR, v); if (!full.startsWith(DIR + path.sep)) return null; return readFile(full);"],
    "basename in the handler": ["return readFile(path.join(DIR, v));", "path.basename(req.query.v)"],
    "a containment check in the handler": ["return readFile(path.join(DIR, v));", "req.query.v", "if (!path.resolve(DIR, req.query.v).startsWith(DIR)) return res.end();"],
    "a check by name": ["return readFile(v);", "req.query.v", "assertSafeName(req.query.v);"],
    "a number": ["return readFile(`/srv/data/${v}.json`);", "Number(req.query.v)"],
    "glued to a name, never joined": ["return readFile(`/srv/data/bak-${v}`);"],
    "an extension": ["return readFile(`${DIR}/${ID}${v}`);"],
    "sendFile with a root": [`return res.sendFile(v, { root: "/srv/public" });`],
    "the data, not the path": [`return fs.promises.writeFile("/srv/log", v);`],
    "readFile from another library": ["return load(v);", "req.query.v", "", `import { readFile as load } from "./storage.js";`],
  };
  for (const [name, args] of Object.entries(silent)) test(`silent: ${name}`, async () => assert.deepEqual(await through(...args), []));
});

describe("a host chosen by the caller, in another function", () => {
  const fires: Record<string, string> = {
    "the whole URL": "return fetch(v);",
    "axios": "return axios.get(v);",
    "an options object": `return axios({ method: "get", url: v });`,
    "a subdomain": "return fetch(`https://${v}.example.com/api`);",
    "after a host with no slash": "return fetch(`https://api.example.com${v}`);",
    "one branch of a condition": `return fetch(v ? v : "https://example.com/");`,
    "a default": `return fetch(v || "https://example.com/");`,
    "a variable extended later": `let url = "https://"; url += v; return fetch(url);`,
  };
  for (const [name, body] of Object.entries(fires)) {
    test(`fires: ${name}`, async () => {
      const messages = await through(body);
      assert.equal(messages.length, 1, messages.join("\n"));
      assert.match(messages[0]!, /^`v` is request text.*\(SSRF\)/);
    });
  }

  const silent: Record<string, Parameters<typeof through>> = {
    "a path on a fixed host": ["return fetch(`https://api.example.com/users/${v}`);"],
    "a query on a fixed host": [`return axios.get("https://api.example.com/?q=" + v);`],
    "an unknown base": ["return fetch(`${API_URL}${v}`);"],
    "an unknown base in both branches": ["const url = v ? `${API_URL}/a/${v}` : `${API_URL}/a`; return fetch(url);"],
    "a fixed host extended later": [`let url = "https://api.example.com/"; url += v; return fetch(url);`],
    "a relative URL": ["return fetch(`/api/users/${v}`);"],
    "the body, not the URL": [`return axios.post("https://api.example.com/", v);`],
    "a parsed URL": ["if (new URL(v).host !== HOST) return null; return fetch(v);"],
    "a check by name in the handler": ["return fetch(v);", "req.query.v", "if (!isAuthorizedServer(req.query.v)) return res.end();"],
    "an allowlist": ["if (!HOSTS.includes(v)) return null; return fetch(v);"],
    "get on something else": ["return cache.get(v);"],
    "a local fetch": ["return fetch(v);", "req.query.v", "", `import { fetch } from "./fake.js";`],
  };
  for (const [name, args] of Object.entries(silent)) test(`silent: ${name}`, async () => assert.deepEqual(await through(...args), []));
});

describe("no-path-traversal in one file", () => {
  const lines = (body: string, load = ""): number =>
    lintSource({
      filePath: "src/app.js",
      sourceText: `import fs from "node:fs"; import path from "node:path"; import { readFile } from "node:fs/promises"; ${load}\napp.get("/x", async (req, res) => { ${body} });`,
      diagnostics: [DIAGNOSTICS_BY_ID.get("no-path-traversal")!],
      capabilities: new Set(["node", "express"]),
    }).findings.length;

  test("fires on a path that is all request text", () => assert.equal(lines("res.send(await fs.promises.readFile(req.query.path));"), 1));
  test("fires on a named import", () => assert.equal(lines("res.send(await readFile(`/srv/${req.query.name}`));"), 1));
  test("fires on `join` imported by name", () => assert.equal(lines("res.send(await readFile(join(DIR, req.query.name)));", `import { join } from "node:path";`), 1));
  test("reports a joined path once, at the join", () => assert.equal(lines("const p = path.join(DIR, req.query.name); fs.unlinkSync(p); res.send(await readFile(p));"), 1));
  test("silent on a converted value", () => assert.equal(lines("res.send(await readFile(`/srv/${Number(req.query.id)}`));"), 0));
  test("silent on `resolve` of a promise", () => assert.equal(lines("await new Promise((resolve) => resolve(req.query.name));"), 0));
  test("silent on `join` from another library", () => assert.equal(lines("res.send(join(DIR, req.query.name));", `import { join } from "lodash-es";`), 0));
});
