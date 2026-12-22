/**
 * Server-process rules do not apply to code that runs in a browser. These pin
 * both halves: what counts as browser code, and that server code which merely
 * resembles it keeps being judged.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyFileContext, isRelaxedInContext } from "../../src/core/file-context.ts";
import { isBrowserPackageManifest } from "../../src/core/browser-package.ts";
import { scanProject } from "../../src/core/scan.ts";

const deps = (...names: string[]) => ({ dependencies: Object.fromEntries(names.map((n) => [n, "1.0.0"])) });

describe("browser file context", () => {
  test("the file's own text can prove it", () => {
    for (const [path, source] of [
      ["app/users.tsx", `// list\n"use client";\nexport const a = 1;`],
      ["src/hooks/use-user.ts", `import { useEffect, useState } from "react";`],
      ["lib/session.ts", `export const token = () => localStorage.getItem("t");`],
      ["public/js/app.js", `$.ajax("/x");`],
      ["public/sw.js", `self.addEventListener("fetch", (e) => {});`],
    ] as const) {
      assert.equal(classifyFileContext(path, source), "browser", path);
    }
  });

  test("server code that resembles browser code stays source", () => {
    for (const [path, source] of [
      // A React Server Component runs on the server.
      ["app/page.tsx", `export default async function Page() { return <p/>; }`],
      ["src/scrape.ts", `import puppeteer from "puppeteer"; await page.evaluate(() => document.querySelector("a"));`],
      ["src/mail.ts", `export const html = "<script>document.getElementById('x')</script>";`],
      ["lib/isomorphic.ts", `const t = typeof window === "undefined" ? null : localStorage.getItem("t");`],
      ["public/main.js", `const fs = require("fs"); document.getElementById("x");`],
      ["lib/api.ts", `const key = process.env.API_KEY; sessionStorage.setItem("a", "b");`],
    ] as const) {
      assert.equal(classifyFileContext(path, source), "source", path);
    }
    assert.equal(classifyFileContext("vite.config.ts", `import path from "node:path";`, true), "tooling");
    assert.equal(classifyFileContext("src/api.js", `export const x = 1;`, true), "browser");
    assert.equal(classifyFileContext("src/api.test.js", `export const x = 1;`, true), "test");
  });

  test("a file that opens with many comments is classified without backtracking", () => {
    const started = performance.now();
    assert.equal(classifyFileContext("a.ts", "/**/".repeat(5000) + "x"), "source");
    assert.equal(classifyFileContext("a.ts", "/** a * b */\n// c\n".repeat(50) + `'use client'`), "browser");
    assert.ok(performance.now() - started < 1000);
  });

  test("a manifest is a browser package only with a UI library, a bundler and no server", () => {
    assert.equal(isBrowserPackageManifest(deps("react-dom", "vite")), true);
    assert.equal(isBrowserPackageManifest(deps("vue", "vite", "axios")), true);
    assert.equal(isBrowserPackageManifest(deps("react-dom", "next")), false);
    assert.equal(isBrowserPackageManifest(deps("react-dom", "vite", "express")), false);
    assert.equal(isBrowserPackageManifest(deps("react-dom", "vite", "@prisma/client")), false);
    assert.equal(isBrowserPackageManifest(deps("react-dom")), false);
    assert.equal(isBrowserPackageManifest(deps("vite")), false);
    assert.equal(isBrowserPackageManifest(null), false);
  });

  test("only server-process rules are relaxed; security findings are not", () => {
    assert.equal(isRelaxedInContext("require-fetch-timeout", "browser"), true);
    assert.equal(isRelaxedInContext("require-fetch-timeout", "source"), false);
    assert.equal(isRelaxedInContext("no-hardcoded-secret-literal", "browser"), false);
    assert.equal(isRelaxedInContext("no-hardcoded-secret-literal", "test"), false);
  });

  test("a scan judges each file by its nearest manifest, cached or not", async () => {
    const root = await mkdtemp(join(tmpdir(), "nd-browser-"));
    try {
      const call = `export const load = (u) => fetch(u, { method: "GET" });\n`;
      await mkdir(join(root, "web/src"), { recursive: true });
      await writeFile(join(root, "package.json"), JSON.stringify(deps("express")));
      await writeFile(join(root, "web/package.json"), JSON.stringify(deps("react-dom", "vite")));
      await writeFile(join(root, "web/src/api.js"), call);
      await writeFile(join(root, "server.js"), call);
      const hits = async (): Promise<string[]> =>
        (await scanProject({ rootDirectory: root, cache: true })).findings
          .filter((f) => f.diagnostic === "require-fetch-timeout")
          .map((f) => f.normalizedFilePath);
      assert.deepEqual(await hits(), ["server.js"]);
      assert.deepEqual(await hits(), ["server.js"]);
      // The manifest changes and the file does not: the cached verdict must go.
      await writeFile(join(root, "web/package.json"), JSON.stringify(deps("react-dom", "vite", "express")));
      assert.deepEqual(await hits(), ["server.js", "web/src/api.js"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("one-off programs", () => {
  const backfill = `async function main() { for (const r of rows) await db.update(r); process.exit(0); }\n\nmain().catch(() => process.exit(1));\n`;
  test("a file that runs itself and exits when done, wherever it lives", () => {
    assert.equal(classifyFileContext("src/db/tenant/backfill_roles.ts", backfill), "one-off");
    assert.equal(
      classifyFileContext("src/seed.ts", `async function main() { try { a(); } finally { await prisma.$disconnect(); } }\n\nmain();\n`),
      "one-off",
    );
    assert.ok(isRelaxedInContext("no-query-in-loop", "one-off"));
    assert.ok(!isRelaxedInContext("no-query-in-loop", "script"));
    assert.ok(!isRelaxedInContext("no-sql-template-interpolation", "one-off"));
  });
  test("a long-lived process, or a module nobody runs, is not one", () => {
    for (const source of [
      `async function start() { await consumer.run(); }\nstart().catch(() => process.exit(1));\n`,
      `async function start() { app.listen(3000); }\nstart().finally(() => process.exit(0));\n`,
      `process.on("SIGTERM", () => process.exit(0));\nstart();\n`,
      `export async function run() { process.exit(0); }\n`,
    ]) assert.equal(classifyFileContext("src/worker.ts", source), "source", source);
  });
});
