/**
 * Phase 23: findings that were wrong on n8n, cal.com and a security tool, and a weak
 * password hash that was missed. Every silent case is paired with one that differs only
 * in the fact the rule is supposed to judge.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyFileContext, isRelaxedInContext } from "../../src/core/file-context.ts";
import { expectFires, expectSilent, findingsFor } from "../helpers.ts";

describe("no-weak-hash-for-password follows the password into a helper", () => {
  const RULE = "no-weak-hash-for-password";
  const helper = (algo: string) => `
function legacyHash(string, salt = "") {
  string = salt + string;
  return crypto.createHash("${algo}").update(string).digest("hex");
}
`;

  it("reports a fast hash that a caller gives a password", () => {
    const [found] = expectFires(RULE, `${helper("sha1")}users.push(legacyHash(password));`);
    assert.equal(found?.line, 4);
    assert.match(found!.message, /Line 6 passes a password/);
    expectSilent(RULE, `${helper("sha1")}users.push(legacyHash(fileName));`);
  });

  it("looks at the parameter that is hashed, not at any argument", () => {
    expectSilent(RULE, `${helper("md5").replace("string = salt + string;", "")}cache.get(legacyHash(url, password));`);
  });

  it("reports one helper once, however many algorithms it offers", () => {
    const code = `function h(s, t) {
  if (t === 1) return crypto.createHash("sha1").update(s).digest("hex");
  return crypto.createHash("md5").update(s).digest("hex");
}
save(h(password));`;
    assert.equal(expectFires(RULE, code).length, 1);
  });

  it("reports SHA-256 when the digest is the stored password", () => {
    const sha = 'crypto.createHash("sha256").update(password).digest("hex")';
    expectFires(RULE, `async function login(user, password) { if (user.password !== ${sha}) return null; return user; }`);
    expectFires(RULE, `async function login(user, password) { const digest = ${sha}; return user.passwordHash === digest; }`);
    expectFires(RULE, `async function signUp(email, password) { await User.create({ email, password: ${sha} }); await db.user.create({ data: { email, password: ${sha} } }); }`);
    expectFires(RULE, `${helper("sha256")}const ok = (user, password) => user.password === legacyHash(password);`);
  });

  it("is silent where SHA-256 of a password is not what is stored", () => {
    const sha = 'crypto.createHash("sha256").update(password).digest("base64")';
    expectSilent(RULE, `const ok = (user, password) => bcrypt.compare(${sha}, user.password);`);
    expectSilent(RULE, `const send = (password) => axios.post(url, { password: ${sha} });`);
    expectSilent(RULE, `const key = (password) => ${sha};`);
    expectSilent(RULE, `${helper("sha256")}const send = (password) => axios.post(url, { password: legacyHash(password) });`);
  });

  it("is silent on a fast hash repeated many times", () => {
    const code = (body: string) => `function check(user, password) { let h = password; ${body} }`;
    const step = 'if (user.password === crypto.createHash("sha512").update(password + h).digest("hex")) return true;';
    expectSilent(RULE, code(`for (let i = 0; i < 100000; i++) { ${step} }`));
    expectFires(RULE, code(step));
  });

  it("is silent on a breach lookup, which has to use SHA-1", () => {
    const code = (host: string) => `async function leaked(password) {
  const h = crypto.createHash("sha1").update(password).digest("hex");
  return (await fetch("https://${host}/range/" + h.slice(0, 5))).text();
}`;
    expectSilent(RULE, code("api.pwnedpasswords.com"));
    expectFires(RULE, code("api.example.com"));
  });

  it("knows OpenSSL key derivation through every round", () => {
    const code = (first: string) => `function keyAndIv(encryptionKey, salt) {
  const password = ${first};
  const hash1 = createHash("md5").update(password).digest();
  const hash2 = createHash("md5").update(Buffer.concat([hash1, password])).digest();
  return [hash1, hash2];
}`;
    expectSilent(RULE, code("Buffer.concat([encryptionKey, salt])"));
    expectFires(RULE, code("readPassword(salt)"));
  });

  it("finishes on a variable built from itself", () => {
    findingsFor(RULE, 'const password = Buffer.concat([password]); createHash("md5").update(password).digest();');
  });
});

describe("no-async-executor", () => {
  const RULE = "no-async-executor";
  const promise = (body: string, params = "resolve, reject") => `new Promise(async (${params}) => { ${body} });`;

  it("is silent when every failure reaches reject", () => {
    expectSilent(RULE, promise("try { resolve(await load()); } catch (error) { reject(error); }"));
    expectSilent(RULE, promise("try { resolve(await load()); } catch (e) { return reject(new Error('no', { cause: e })); }"));
  });

  it("fires when a failure can get past it", () => {
    for (const body of [
      "try { resolve(await load()); } catch {}",
      "try { resolve(await load()); } catch (e) { log(e); }",
      "try { resolve(await load()); } catch (e) { await log(e); reject(e); }",
      "try { resolve(await load()); } catch (e) { reject(await describe(e)); }",
      "try { resolve(await load()); } catch (e) { reject(e); } finally { await close(); }",
      "const c = await open(); try { resolve(await load(c)); } catch (e) { reject(e); }",
      "try { resolve(await load()); } catch (e) { reject(e); } await close();",
    ]) expectFires(RULE, promise(body));
    expectFires(RULE, promise("try { resolve(await load()); } catch (e) { reject(e); }", "resolve"));
  });
});

describe("no-query-in-loop and entities built in memory", () => {
  const loop = (body: string) => `async function run(rows) { for (const row of rows) { ${body} } }`;

  it("reports the save and not the create before it", () => {
    const found = expectFires("no-query-in-loop", loop("const e = nodeRepository.create({ name: row });\nawait nodeRepository.save(e);"));
    assert.deepEqual(found.map((f) => f.line), found.map(() => 2));
    expectSilent("no-query-in-loop", loop("const e = nodeRepository.create({ name: row }); list.push(e); await manager.save(e);"));
  });

  it("fires on a create that is the query", () => {
    expectFires("no-query-in-loop", loop("await nodeRepository.create({ name: row });"));
    expectFires("no-query-in-loop", loop("const e = await nodeRepository.create({ name: row }); await other.save(e);"));
    expectFires("no-query-in-loop", loop("const p = prisma.node.create({ data: row }); jobs.push(p);"));
  });
});

describe("require-pagination-limit and the project's own classes", () => {
  const RULE = "require-pagination-limit";

  it("is silent on a static method, whose query is checked where it is written", () => {
    expectSilent(RULE, 'import { CalendarRepository } from "./repo"; export const all = (where) => CalendarRepository.findMany({ where });');
    const own = (take: string) => `class DbCalendars { static findMany({ where }) { return prisma.calendar.findMany({ where${take} }); } static all(where) { return DbCalendars.findMany({ where }); } }`;
    expectSilent(RULE, own(", take: 50"));
    assert.equal(expectFires(RULE, own("")).length, 1);
  });

  it("fires on a Prisma client, and on a delegate under its own name", () => {
    expectFires(RULE, 'import { prisma } from "./db"; export const all = (where) => prisma.calendar.findMany({ where });');
    expectFires(RULE, "const UserRepository = prisma.user; const all = (where) => UserRepository.findMany({ where });");
  });
});

describe("no-timing-unsafe-secret-compare and stored hashes", () => {
  const RULE = "no-timing-unsafe-secret-compare";

  it("is silent when the caller's secret was hashed first", () => {
    expectSilent(RULE, "function ok(client, given) { const [hashedSecret] = generateSecret(given); return client.clientSecret === hashedSecret; }");
  });

  it("fires when the hash is keyed, or the caller supplies the digest", () => {
    expectFires(RULE, 'function ok(client, given) { const hashedSecret = createHmac("sha256", key).update(given).digest("hex"); return client.clientSecret === hashedSecret; }');
    expectFires(RULE, "function ok(req, given) { const hashedSecret = digest(given); return req.body.secret === hashedSecret; }");
    expectFires(RULE, "function ok(client, clientSecret) { return client.clientSecret === clientSecret; }");
  });
});

describe("no-unbounded-promise-all", () => {
  it("does not count loading the program's own modules as fan-out", () => {
    expectSilent("no-unbounded-promise-all", "const run = (files) => Promise.all(files.map(async (f) => await import(f)));");
    expectFires("no-unbounded-promise-all", "const run = (files) => Promise.all(files.map(async (f) => { const m = await import(f); await m.start(); }));");
  });
});

describe("samples written for another scanner", () => {
  it("are read as test code", () => {
    const sample = "function run(req) {\n  // ruleid: my.rule-id\n  exec(req.query.cmd);\n}";
    assert.equal(classifyFileContext("rules/exec.js", sample), "test");
    assert.equal(classifyFileContext("rules/exec.js", sample.replace("ruleid:", "the ruleid is")), "source");
    assert.equal(classifyFileContext("rules/exec.js", 'const text = "// ruleid: x";'), "source");
  });

  it("drop attack findings and keep committed credentials", () => {
    for (const rule of ["no-shell-command-from-input", "no-nosql-object-injection", "no-ssrf-unvalidated-url", "no-xss-in-html-response"]) assert.ok(isRelaxedInContext(rule, "test"), rule);
    assert.ok(!isRelaxedInContext("no-hardcoded-secret-literal", "test"));
  });
});
