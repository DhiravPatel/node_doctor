/** Precision pairs measured on the corpus: each silent case was a real finding on correct code. */
import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-sql-template-interpolation: text no caller wrote", () => {
  const R = "no-sql-template-interpolation";
  test("silent on imported constants and elements of a literal list", () => {
    expectSilent(R, `const { PAGE_SIZE } = require("./limits"); db.query(\`SELECT * FROM t LIMIT \${PAGE_SIZE}\`);`);
    expectSilent(R, `import { JOIN_PAYMENTS } from "./sql.js"; db.query(\`SELECT * FROM t \${JOIN_PAYMENTS} WHERE a = 1\`);`);
    expectSilent(R, `const TABLES = ["a", "b"]; async function f() { for (const t of TABLES) await db.query(\`DELETE FROM "\${t}"\`); }`);
  });
  test("silent when a builder's text is bound with its own params", () => {
    expectSilent(R, `const { buildSearch } = require("./search"); async function f(req) { const { sql: s, params: p } = buildSearch(req.body); return db.execute(\`SELECT * FROM t WHERE id = ? \${s}\`, [1, ...p]); }`);
    expectSilent(R, `import { where } from "./where.js"; async function f(req) { const { text, values } = where(req.query); return db.query(\`SELECT * FROM t WHERE \${text}\`, values); }`);
  });
  test("silent on a column list whose callback escapes every piece", () => {
    expectSilent(R, `async function f(cols) { const list = cols.map((c) => \`\${escapeId(c.name)} = ?\`).join(", "); await db.query(\`UPDATE t SET \${list}\`); }`);
  });
  test("fires when the text could be anyone's", () => {
    expectFires(R, `const { buildSearch } = require("./search"); async function f(req) { const { sql } = buildSearch(req.body); return db.execute(\`SELECT * FROM t WHERE \${sql}\`); }`);
    expectFires(R, `function build(q) { return { sql: "name = '" + q.name + "'", params: [] }; } async function f(req) { const { sql, params } = build(req.body); return db.execute(\`SELECT * FROM t WHERE \${sql}\`, params); }`);
    expectFires(R, `async function f(tables) { for (const t of tables) await db.query(\`DELETE FROM "\${t}"\`); }`);
    expectFires(R, `const T = ["a"]; T.push(process.argv[2]); async function f() { for (const t of T) await db.query(\`DELETE FROM "\${t}"\`); }`);
    expectFires(R, `import { userInput } from "./x.js"; db.query(\`SELECT * FROM t WHERE a = \${userInput}\`);`);
    expectFires(R, `async function f(cols) { const list = cols.map((c) => \`\${c.name} = ?\`).join(", "); await db.query(\`UPDATE t SET \${list}\`); }`);
  });
});

describe("require-pagination-limit: filters that limit themselves", () => {
  const R = "require-pagination-limit";
  const q = (where: string): string => `const rows = await prisma.user.findMany({ where: ${where} });`;
  test("silent on a list of unique keys and on one owner reached through a relation", () => {
    expectSilent(R, q(`{ email: { in: emails } }`));
    expectSilent(R, q(`{ slug: { in: slugs }, enabled: true }`));
    expectSilent(R, q(`{ team: { id: teamId } }`));
    expectSilent(R, q(`{ members: { some: { userId, accepted: true } } }`));
    expectSilent(R, q(`{ OR: [{ userId }, { teamId }] }`));
    expectSilent(R, q(`{ AND: [{ active: true }, { userId }] }`));
  });
  test("fires when the filter grows with the table", () => {
    expectFires(R, q(`{ email: { contains: text } }`));
    expectFires(R, q(`{ email: { not: null } }`));
    expectFires(R, q(`{ username: { notIn: names } }`));
    expectFires(R, q(`{ team: { isOrganization: true } }`));
    expectFires(R, q(`{ role: { id: roleId } }`));
    expectFires(R, q(`{ members: { none: { userId } } }`));
    expectFires(R, q(`{ OR: [{ userId }, { isActiveOnAll: true }] }`));
    expectFires(R, q(`{ NOT: { userId } }`));
    expectFires(R, q(`{ parent: { id: null } }`));
    expectFires(R, q(`{ eventType: { teamId } }`));
    expectFires(R, `const rows = await prisma.attendee.findMany({ where: { email: { in: emails } } });`);
  });
});

describe("no-timing-unsafe-secret-compare: double-submit CSRF", () => {
  const R = "no-timing-unsafe-secret-compare";
  test("silent when one side is the browser's own cookie", () => {
    expectSilent(R, `const cookieToken = cookieStore.get("app.csrf_token")?.value; if (cookieToken !== csrfToken) reject();`);
    expectSilent(R, `if (req.cookies.csrfToken !== req.body.csrfToken) reject();`);
  });
  test("fires on a session-held token and on other cookies", () => {
    expectFires(R, `if (req.session.csrfToken !== req.body.csrfToken) reject();`);
    expectFires(R, `if (req.cookies.sessionToken !== storedToken) reject();`);
  });
});
