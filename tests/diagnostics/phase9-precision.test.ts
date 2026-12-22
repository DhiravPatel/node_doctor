/** Precision pairs measured on the corpus: each silent case was a real finding on correct code. */
import { describe, test } from "node:test";
import { expectFires, expectSilent } from "../helpers.ts";

describe("no-hardcoded-secret-literal: the key a JWT is signed with", () => {
  const R = "no-hardcoded-secret-literal";
  const J = `const jwt = require("jsonwebtoken"); `;
  test("fires on any key written in source, however placeholder-like", () => {
    expectFires(R, `${J}jwt.sign({ sub }, "placeholder", { expiresIn: "1h" });`);
    expectFires(R, `${J}jwt.verify(token, "secret");`);
    expectFires(R, `${J}const KEY = "change-me"; function f() { return jwt.sign({ sub }, KEY); }`);
    expectFires(R, `${J}const P = "change"; jwt.sign({ sub }, P + "-me"); `);
    expectFires(R, `${J}const P = "change"; jwt.sign({ sub }, \`\${P}-me\`); `);
    expectFires(R, `const { sign: mint } = require("jsonwebtoken"); mint({ sub }, "secret");`);
    expectFires(R, `import { verify } from "jsonwebtoken"; verify(token, "secret");`);
    expectFires(R, `import * as tokens from "jsonwebtoken"; tokens.sign({ sub }, "secret");`);
  });
  test("fires on a short or placeholder env fallback, which nothing else reports", () => {
    expectFires(R, `${J}jwt.verify(token, process.env.JWT_SECRET || "secret");`);
    expectFires(R, `${J}const S = process.env.JWT_SECRET ?? "dev"; jwt.sign({ sub }, S);`);
  });
  test("leaves a real-looking fallback to secret-in-env-fallback, which still fires", () => {
    const code = `${J}jwt.verify(token, process.env.JWT_SECRET || "fallback_secret");`;
    expectSilent(R, code);
    expectFires("secret-in-env-fallback", code);
  });
  test("silent on a key from elsewhere, a public key, and another library's sign", () => {
    expectSilent(R, `${J}jwt.sign({ sub }, process.env.JWT_SECRET);`);
    expectSilent(R, `${J}jwt.sign({ sub }, "prefix-" + process.env.JWT_SECRET);`);
    expectSilent(R, `${J}function f(key) { return jwt.verify(token, key); }`);
    expectSilent(R, `${J}let key = "none"; key = load(); jwt.verify(token, key);`);
    expectSilent(R, `${J}jwt.verify(token, "-----BEGIN PUBLIC KEY-----\\nMIIB");`);
    expectSilent(R, `${J}jwt.decode(token, "complete");`);
    expectSilent(R, `import { sign } from "./signer.js"; sign(doc, "secret");`);
    expectSilent(R, `${J}function f(jwt) { return jwt.sign(doc, "secret"); }`);
  });
  test("silent in a spec, which signs with a made-up key on purpose", () => {
    expectSilent(R, `${J}jwt.sign({ id: 1 }, "not_our_secret");`, { filePath: "tests/unit/token.spec.ts" });
  });
});

describe("no-exec-with-interpolation: values nobody else chose", () => {
  const R = "no-exec-with-interpolation";
  const X = `import { execSync } from "node:child_process"; `;
  test("silent on constants, literal lists, process ids and commit hashes", () => {
    expectSilent(R, `${X}const DIR = ".next/static"; execSync(\`cli upload \${DIR}\`);`);
    expectSilent(R, `${X}const OUT = path.join(__dirname, "..", "coverage"); execSync(\`nyc report --report-dir=\${OUT}\`);`);
    expectSilent(R, `${X}for (const key of ["HKLM\\\\A", "HKLM\\\\B"]) execSync(\`reg query "\${key}"\`);`);
    expectSilent(R, `${X}const ports = [5678, 8080]; for (const port of ports) execSync("lsof -ti :" + port);`);
    expectSilent(R, `${X}function stop(proc) { const pid = proc.pid; execSync(\`taskkill /PID \${pid} /T\`); }`);
    expectSilent(R, `${X}const rev = execSync("git rev-parse HEAD").toString().trim(); execSync(\`cli release \${rev}\`);`);
  });
  test("fires when any inserted value came from outside", () => {
    expectFires(R, `${X}function has(command) { execSync(\`\${command} --version\`); }`);
    expectFires(R, `${X}app.post("/kill", (req, res) => { execSync(\`kill \${req.body.pid}\`); });`);
    expectFires(R, `${X}function stop(pid) { execSync(\`kill \${pid}\`); }`);
    expectFires(R, `${X}const DIR = "a"; function f(x) { execSync(\`cp \${DIR} \${x}\`); }`);
    expectFires(R, `${X}const branch = execSync("git rev-parse --abbrev-ref HEAD").toString().trim(); execSync(\`git push origin \${branch}\`);`);
    expectFires(R, `${X}const names = ["a"]; names.push(process.argv[2]); for (const n of names) execSync(\`run \${n}\`);`);
    expectFires(R, `${X}let dir = "a"; dir = process.argv[2]; execSync(\`ls \${dir}\`);`);
    expectFires(R, `${X}const OUT = path.join(__dirname, name); execSync(\`ls \${OUT}\`);`);
  });
});

describe("no-substring-host-check: tests that admit nothing", () => {
  const R = "no-substring-host-check";
  test("silent when a match throws, labels, or reads the server's own setting", () => {
    expectSilent(R, `if (webhookUrl.includes("//localhost")) { throw new Error("use a public domain"); }`);
    expectSilent(R, `if (webhookUrl.indexOf("localhost") !== -1) throw new Error("no");`);
    expectSilent(R, `function kind(repoUrl) { if (repoUrl.includes("github.com")) { return "github"; } else if (repoUrl.includes("gitlab.com")) { return "gitlab"; } return "other"; }`);
    expectSilent(R, `if (toolUrl.includes("google.com")) { settings.type = "google"; }`);
    expectSilent(R, `const todo = [site.url.includes("example.com") && "website address"].filter(Boolean);`);
    expectSilent(R, `export const IS_OURS = WEBAPP_URL && (new URL(WEBAPP_URL).hostname.endsWith("cal.com") || new URL(WEBAPP_URL).hostname.endsWith("cal.dev"));`);
  });
  test("fires when a match lets something through", () => {
    expectFires(R, `if (!url.includes("trusted.com")) throw new Error("bad host");`);
    expectFires(R, `if (url.indexOf("trusted.com") === -1) throw new Error("bad host");`);
    expectFires(R, `if (url.includes("trusted.com") === false) throw new Error("bad host");`);
    expectFires(R, `if (!event.origin.endsWith("facebook.com")) return;`);
    expectFires(R, `if (imageUrl.includes("blob.core.windows.net")) { await axios.get(imageUrl); }`);
    expectFires(R, `function ok(url) { return url.startsWith("https://trusted.com"); }`);
  });
  test("a blocklist over a caller's URL is still a bypassable check", () => {
    expectFires(R, `app.post("/fetch", (req, res) => { const url = req.body.url; if (url.includes("localhost")) throw new Error("no"); fetch(url); });`);
  });
});

describe("no-disabled-tls-verification: an operator's opt-in", () => {
  const R = "no-disabled-tls-verification";
  const OFF = `{ rejectUnauthorized: false }`;
  test("silent when the condition names the opt-in", () => {
    expectSilent(R, `if (options.allowUnauthorizedCerts === true) { conn.tls = ${OFF}; }`);
    expectSilent(R, `if (credentials.allowUnauthorizedCerts && ssl) { ssl = ${OFF}; }`);
    expectSilent(R, `const tls = config.ignoreSSLIssues ? ${OFF} : {};`);
    expectSilent(R, `const tls = { ...(!opts.rejectUnauthorized && ${OFF}) };`);
  });
  test("fires when the condition is about something else, or says the opposite", () => {
    expectFires(R, `const tls = isCloudUrl ? ${OFF} : {};`);
    expectFires(R, `if (process.env.NODE_ENV === "production") { conn.ssl = ${OFF}; }`);
    expectFires(R, `if (!options.allowUnauthorizedCerts) { conn.tls = ${OFF}; }`);
    expectFires(R, `if (options.allowUnauthorizedCerts === false) { conn.tls = ${OFF}; }`);
    expectFires(R, `if (options.allowUnauthorizedCerts) { a(); } else { conn.tls = ${OFF}; }`);
    expectFires(R, `if (options.allowUnauthorizedCerts || isCloud) { conn.tls = ${OFF}; }`);
    expectFires(R, `const agent = new https.Agent(${OFF});`);
  });
});

describe("no-weak-hash-for-password: names that mislead", () => {
  const R = "no-weak-hash-for-password";
  test("silent on key derivation and on other fields of a credentials object", () => {
    expectSilent(R, `function keyAndIv(salt, encryptionKey) { const password = Buffer.concat([Buffer.from(encryptionKey), salt]); return createHash("md5").update(password).digest(); }`);
    expectSilent(R, `function hookSecret(credentials) { const data = \`\${credentials.clientId},\${credentials.clientSecret}\`; return createHash("md5").update(data).digest("hex"); }`);
  });
  test("fires on a salted password and on the password field", () => {
    expectFires(R, `function h(password, salt) { const data = Buffer.concat([Buffer.from(password), salt]); return createHash("md5").update(data).digest(); }`);
    expectFires(R, `function h(userPassword, salt) { const password = Buffer.concat([Buffer.from(userPassword), salt]); return createHash("sha1").update(password).digest(); }`);
    expectFires(R, `function h(credentials) { return createHash("md5").update(credentials.password).digest("hex"); }`);
  });
});

describe("no-unreachable-code: an exit after an exit", () => {
  const R = "no-unreachable-code";
  test("silent when nothing is lost", () => {
    expectSilent(R, `function f(s) { switch (s) { case "a": return 1; break; default: throw new Error("x"); break; } }`);
    expectSilent(R, `function f() { throw new Error("x"); return; }`);
  });
  test("fires on a dropped value, and on work after the second exit", () => {
    expectFires(R, `function f() { return true; return false; }`);
    expectFires(R, `function f(s) { switch (s) { case "a": return 1; break; log(); } }`);
  });
});
