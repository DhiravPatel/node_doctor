import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-eval-with-input", () => {
  test("silent: eval of a static string literal (out of scope)", () => {
    expectSilent("no-eval-with-input", `const r = eval("1 + 1");`);
  });
  test("fires: eval of caller-controlled input", () => {
    expectFires(
      "no-eval-with-input",
      `app.post("/run", (req, res) => { const r = eval(req.body.expr); res.json({ r }); });`,
    );
  });
  test("fires: eval of a dynamically-built string", () => {
    expectFires("no-eval-with-input", `const r = eval("(" + payload + ")");`);
  });
});

describe("no-function-constructor-with-input", () => {
  test("silent: Function constructor with only static literals", () => {
    expectSilent(
      "no-function-constructor-with-input",
      `const add = new Function("a", "b", "return a + b");`,
    );
  });
  test("fires: new Function built from request input", () => {
    expectFires(
      "no-function-constructor-with-input",
      `app.post("/f", (req, res) => { const fn = new Function("x", req.body.code); res.end(); });`,
    );
  });
  test("fires: Function() called with a dynamic body", () => {
    expectFires("no-function-constructor-with-input", `const fn = Function("return " + expr);`);
  });
});

describe("no-vm-run-untrusted", () => {
  test("silent: vm runs a static code string", () => {
    expectSilent("no-vm-run-untrusted", `vm.runInNewContext("1 + 1", sandbox);`);
  });
  test("fires: vm.runInNewContext with caller-controlled code", () => {
    expectFires(
      "no-vm-run-untrusted",
      `app.post("/eval", (req, res) => { vm.runInNewContext(req.body.script, {}); res.end(); });`,
    );
  });
  test("fires: new vm.Script built from a dynamic string", () => {
    expectFires("no-vm-run-untrusted", `const s = new vm.Script("return " + expr);`);
  });
});

describe("no-unsafe-regexp-from-input", () => {
  test("silent: RegExp from a fixed literal pattern", () => {
    expectSilent("no-unsafe-regexp-from-input", `const re = new RegExp("^[a-z0-9_]+$");`);
  });
  test("silent: RegExp from a non-tainted internal variable", () => {
    expectSilent(
      "no-unsafe-regexp-from-input",
      `const pattern = "^v\\\\d+$"; const re = new RegExp(pattern);`,
    );
  });
  test("fires: RegExp from caller-controlled input", () => {
    expectFires(
      "no-unsafe-regexp-from-input",
      `app.get("/find", (req, res) => { const re = new RegExp(req.query.q); res.end(); });`,
    );
  });
});

describe("no-nosql-object-injection", () => {
  test("silent: explicit scalar field cast from input", () => {
    expectSilent(
      "no-nosql-object-injection",
      `app.post("/login", (req, res) => { User.findOne({ email: String(req.body.email) }); res.end(); });`,
    );
  });
  test("silent: findById with a scalar id", () => {
    expectSilent(
      "no-nosql-object-injection",
      `app.get("/u/:id", (req, res) => { User.findById(req.params.id); res.end(); });`,
    );
  });
  test("fires: raw request object used as a filter", () => {
    expectFires(
      "no-nosql-object-injection",
      `app.post("/login", (req, res) => { User.findOne(req.body); res.end(); });`,
    );
  });
  test("fires: caller data spread into the filter", () => {
    expectFires(
      "no-nosql-object-injection",
      `app.post("/s", (req, res) => { User.find({ ...req.query }); res.end(); });`,
    );
  });
  test("fires: $where built from input", () => {
    expectFires(
      "no-nosql-object-injection",
      "app.get('/w', (req, res) => { User.find({ $where: \"this.n == '\" + req.query.n + \"'\" }); res.end(); });",
    );
  });
});

describe("no-open-redirect", () => {
  test("silent: redirect to a fixed path", () => {
    expectSilent(
      "no-open-redirect",
      `app.get("/home", (req, res) => { res.redirect("/dashboard"); });`,
    );
  });
  test("silent: redirect validated against an allowlist", () => {
    expectSilent(
      "no-open-redirect",
      `app.get("/go", (req, res) => { const t = req.query.url; if (ALLOW.includes(t)) { res.redirect(t); } });`,
    );
  });
  test("fires: redirect to a caller-controlled URL", () => {
    expectFires(
      "no-open-redirect",
      `app.get("/go", (req, res) => { res.redirect(req.query.url); });`,
    );
  });

  /**
   * A destination the caller cannot move is not a redirect vulnerability,
   * whatever the taint set says about the values interpolated after it.
   *
   * This fired at `error` severity on the OAuth start handler of a real API. The
   * interpolated `state` was `crypto.randomBytes(32).toString("hex")` — about as
   * far from caller data as a value gets — and looked tainted only because taint
   * is file-global: the other exported handler in the same file destructures a
   * `state` from `request.query`, and the two locals share a name. Shape is
   * decidable where that provenance is not. Five false positives across two
   * projects, no true positive lost.
   */
  test("silent: an absolute origin fixed before the interpolation (real OAuth start)", () => {
    expectSilent(
      "no-open-redirect",
      "app.get(\"/g\", (req, res) => { const state = req.query.state; const p = new URLSearchParams({ state }); res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${p.toString()}`); });",
    );
  });
  test("silent: a site-root-relative path keeps the browser on-origin", () => {
    expectSilent(
      "no-open-redirect",
      "app.get(\"/r\", (req, res) => { const id = req.params.id; res.redirect(`/admin/clients/${id}/edit`); });",
    );
  });
  test("silent: interpolation into the fragment", () => {
    expectSilent(
      "no-open-redirect",
      "app.get(\"/r\", (req, res) => { const t = req.query.t; res.redirect(`https://app.example.com/home#${t}`); });",
    );
  });

  test("fires: a DYNAMIC host is the whole point — the origin is not fixed", () => {
    expectFires(
      "no-open-redirect",
      "app.get(\"/r\", (req, res) => { const h = req.query.h; res.redirect(`https://${h}/x`); });",
    );
  });
  test("fires: a lone leading slash can still become protocol-relative", () => {
    // `` `/${x}` `` with x = "/evil.com" yields "//evil.com" — off-origin. The
    // shape check requires a non-slash character after the first slash.
    expectFires(
      "no-open-redirect",
      "app.get(\"/r\", (req, res) => { const x = req.query.x; res.redirect(`/${x}`); });",
    );
  });
  test("fires: a fully dynamic destination", () => {
    expectFires(
      "no-open-redirect",
      "app.get(\"/r\", (req, res) => { const u = req.query.u; res.redirect(`${u}`); });",
    );
  });
});

describe("no-ssrf-unvalidated-url", () => {
  test("silent: fetch of a static URL", () => {
    expectSilent(
      "no-ssrf-unvalidated-url",
      `app.get("/h", (req, res) => { fetch("https://api.internal/health").then(() => res.end()); });`,
    );
  });
  test("silent: fetch validated against a host allowlist", () => {
    expectSilent(
      "no-ssrf-unvalidated-url",
      `app.get("/p", (req, res) => { const u = req.query.url; if (ALLOW_HOSTS.has(new URL(u).host)) { fetch(u); } res.end(); });`,
    );
  });
  test("fires: fetch of a caller-controlled URL", () => {
    expectFires(
      "no-ssrf-unvalidated-url",
      `app.get("/fetch", (req, res) => { fetch(req.query.url).then(() => res.end()); });`,
    );
  });
});

/**
 * Corpus-measured precision (945 findings before, in 6 projects). Each silent
 * case is a shape that was reported as "SQL injection" at error severity while
 * being the correct, parameterized or escaped form; each firing case is the
 * genuinely unsafe neighbour that must keep firing.
 */
describe("no-sql-template-interpolation: interpolation that cannot carry data", () => {
  const R = "no-sql-template-interpolation";
  const H = (b: string): string =>
    `app.post("/x", async (req, res) => { const ids = req.body.ids; const kotIds = req.body.kots; ${b} });`;

  test("silent: a placeholder list parameterizes a variable-length IN — even from a tainted array", () => {
    expectSilent(R, H("await M.query('DELETE FROM h WHERE k IN (' + kotIds.map(() => '?').join(',') + ') AND r = ?', [...kotIds, 1]);"));
    expectSilent(R, H("const placeholders = ids.map(() => '?').join(','); await pool.execute(`SELECT id FROM r WHERE id IN (${placeholders})`, ids);"));
    expectSilent(R, H("await db.query(`SELECT * FROM t WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(', ')})`, ids);"));
    expectSilent(R, H("await db.query(`SELECT * FROM t WHERE id IN (${Array(ids.length).fill('?').join(',')})`, ids);"));
  });

  test("fires: joining the VALUES, or a map that emits them, is still injection", () => {
    expectFires(R, H("await db.query(`SELECT * FROM t WHERE id IN (${ids.join(',')})`);"));
    expectFires(R, H("await db.query(`SELECT * FROM t WHERE id IN (${ids.map((x) => `'${x}'`).join(',')})`);"));
  });

  test("silent: escaped/quoted identifiers and values, numeric coercions, literal constants", () => {
    expectSilent(R, `async function f(n, r) { await client.unsafe(\`ALTER TABLE public.\${quoteIdent(n)} OWNER TO \${quoteIdent(r)}\`); }`);
    expectSilent(R, `async function f(file) { await conn.query(\`CREATE VIEW "\${file.table.replace(/"/g, '""')}" AS SELECT 1 FROM x\`); }`);
    expectSilent(R, `async function f(v) { await pool.query("SELECT * FROM t WHERE name = " + mysql.escape(v)); }`);
    expectSilent(R, H("await db.query(`SELECT * FROM t LIMIT ${Number(req.query.n)} OFFSET ${parseInt(req.query.o, 10)}`);"));
    expectSilent(R, `const TABLE = "orders"; async function f() { await db.query(\`SELECT * FROM \${TABLE} WHERE 1=1\`); }`);
  });

  test("fires: a mutable binding, a parameter, or caller data is not inert", () => {
    expectFires(R, `let T = "orders"; export const use = (t) => { T = t; }; async function f() { await db.query(\`SELECT * FROM \${T}\`); }`);
    expectFires(R, `async function f(t) { await connection.query(\`DELETE FROM \${t}\`); }`);
    expectFires(R, `async function f(email) { await conn.query(\`SELECT Id FROM User WHERE Email = '\${email}'\`); }`);
  });

  test("migrations: developer-run DDL is silent, but caller data in one still fires", () => {
    const mig = { filePath: "packages/db/src/migrations/postgresdb/1690-Migrate.ts" };
    expectSilent(R, `async function up(q, tablePrefix) { await q.query(\`CREATE TABLE \${tablePrefix}role_scope (id int)\`); }`, mig);
    expectFires(R, H("await db.query(`DELETE FROM t WHERE id = ${req.params.id}`);"), mig);
  });
});

/**
 * Corpus-measured: cal.com routes every OAuth callback's `returnTo` through
 * `getSafeRedirectUrl(…) ?? <config path>`, and a payment-admin controller
 * redirects to a `const back = \`/admin/…/${id}\``. All were error findings.
 */
describe("no-open-redirect: validated and fixed destinations reached through a binding", () => {
  const R = "no-open-redirect";
  const caps = { capabilities: ["node", "express"] };

  test("silent: a validator call, alone or with a non-caller fallback", () => {
    expectSilent(R, `app.get('/cb', (req, res) => { const state = decode(req.query.state); const r = getSafeRedirectUrl(state?.returnTo) ?? getInstalledAppPath({ slug: "x" }); res.redirect(r); });`, caps);
    expectSilent(R, `app.get('/cb', (req, res) => { const state = decode(req.query.state); res.redirect(getSafeRedirectUrl(state?.onErrorReturnTo) ?? "/apps/installed"); });`, caps);
    expectSilent(R, `app.get('/cb', (req, res) => { const next = req.query.next; res.redirect(sanitizeRedirect(next)); });`, caps);
  });

  test("silent: a fixed site path held in a const", () => {
    expectSilent(R, `app.post('/g/:gateway/:env', (req, res) => { const { gateway, env } = req.params; const back = \`/admin/gateway-credentials/\${gateway}/\${env}\`; return res.redirect(back); });`, caps);
  });

  test("fires: raw caller data through a binding, a raw fallback, or a dynamic host", () => {
    expectFires(R, `app.get('/cb', (req, res) => { const next = req.query.next; res.redirect(next); });`, caps);
    expectFires(R, `app.get('/cb', (req, res) => { const to = req.query.next || "/home"; res.redirect(to); });`, caps);
    expectFires(R, `app.get('/cb', (req, res) => { const u = getSafeRedirectUrl(req.query.a) ?? req.query.b; res.redirect(u); });`, caps);
    expectFires(R, `app.get('/cb', (req, res) => { res.redirect(\`\${req.query.host}/x\`); });`, caps);
  });
});

describe("no-open-redirect: the prefix decides the destination", () => {
  const R = "no-open-redirect";
  const caps = { capabilities: ["node", "express"] };
  const handler = (body: string): string => `app.get('/cb', async (req, res) => { const q = req.query.q; ${body} });`;

  test("silent: a fixed origin or path built with +", () => {
    expectSilent(R, handler(`res.redirect('/profiles/' + q);`), caps);
    expectSilent(R, handler(`res.redirect('https://search.example.com/results?q=' + encodeURIComponent(q));`), caps);
  });
  test("silent: a base the caller does not control, then a separator", () => {
    expectSilent(R, handler("res.redirect(`${getSafeRedirectUrl(q) ?? getInstalledAppPath({ slug: 'x' })}?error=${q}`);"), caps);
    expectSilent(R, handler("res.redirect(`${process.env.WEB_URL}/done?q=${q}`);"), caps);
  });
  test("silent: the url of a record the caller only selected", () => {
    expectSilent(R, handler(`const session = await stripe.checkout.sessions.create({ q }); res.redirect(session.url);`), caps);
    expectSilent(R, handler("const p = await prisma.payment.findFirst({ where: { q } }); res.redirect(`/${p.user.name}/${p.slug}`);"), caps);
  });
  test("silent: each block's own `const url` is judged", () => {
    expectSilent(R, handler("if (!q) { const url = q; log(url); } const url = `/booking/${q}`; res.redirect(url);"), caps);
  });
  test("fires: nothing fixes the host before caller data", () => {
    expectFires(R, handler(`res.redirect('/' + q);`), caps);
    expectFires(R, handler(`res.redirect('https://good.example' + q);`), caps);
    expectFires(R, handler("res.redirect(`${process.env.WEB_URL}${q}`);"), caps);
    expectFires(R, handler("res.redirect(`${q}/welcome`);"), caps);
    expectFires(R, handler("const url = `/ok`; if (q) { const url = q; res.redirect(url); }"), caps);
    expectFires(R, handler(`const input = await schema.parseAsync(req.query); res.redirect(input.next);`), caps);
  });
});

describe("no-sql-template-interpolation: a query built before it is passed", () => {
  const R = "no-sql-template-interpolation";
  const handler = (body: string): string => `app.post('/x', async (req, res) => { ${body} });`;
  test("fires when caller-controlled input reaches the const", () => {
    expectFires(R, handler(`const sql = "UPDATE accounts SET email = '" + req.body.email + "'"; await db.execute(sql);`));
    expectFires(R, handler("const id = req.params.id; const q = `SELECT * FROM users WHERE id = ${id}`; await pool.query(q);"));
  });
  test("silent when it carries placeholders, numbers, or nothing from the caller", () => {
    expectSilent(R, handler("const ids = req.body.ids; const q = `SELECT * FROM t WHERE id IN (${ids.map(() => '?').join(',')})`; await db.query(q, ids);"));
    expectSilent(R, handler("const q = `SELECT * FROM t LIMIT ${Number(req.query.n)}`; await db.query(q);"));
    expectSilent(R, handler("const q = `SELECT * FROM ${table}`; await db.query(q);"));
    expectSilent(R, handler("const q = 'SELECT * FROM t WHERE id = ?'; await db.query(q, [req.body.id]);"));
  });
});
