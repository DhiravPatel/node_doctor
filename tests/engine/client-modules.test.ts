/**
 * A plain module that only browser code imports runs in the browser. These pin
 * the import extraction, the alias resolution, the fixpoint, and the scan-level
 * pass, in both directions: promoted when every importer is client code, and
 * judged as server code the moment one server file imports it.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { extractImportSpecifiers, findClientOnlyModules, type ModuleRecord } from "../../src/core/client-modules.ts";
import { createImportResolver, stripJsonComments } from "../../src/core/module-resolution.ts";
import { classifyFileContext } from "../../src/core/file-context.ts";
import { scanProject } from "../../src/core/scan.ts";

describe("import specifiers", () => {
  test("value imports, re-exports, side effects, require and import() count", () => {
    const source = [
      `import a from "./a";`,
      `import {`,
      `  b,`,
      `  c,`,
      `} from "../b";`,
      `import "./side-effect";`,
      `export * from "./re";`,
      `export { d } from "./d";`,
      `const e = require("./e");`,
      `const f = await import("./f");`,
    ].join("\n");
    assert.deepEqual(extractImportSpecifiers(source), ["./a", "../b", "./side-effect", "./re", "./d", "./e", "./f"]);
  });

  test("type-only imports and exports are erased, so they form no edge", () => {
    assert.deepEqual(extractImportSpecifiers(`import type { T } from "./t";\nexport type { U } from "./u";`), []);
  });

  test("a declaration that merely mentions a string is not an import", () => {
    assert.deepEqual(extractImportSpecifiers(`export const from = "./x";\nexport default "./y";`), []);
  });
});

describe("tsconfig paths", () => {
  test("JSONC comments and trailing commas are stripped, strings are not", () => {
    const text = `{\n // c\n "a": "http://x/*y*/", /* block */ "b": [1, 2,],\n}`;
    assert.deepEqual(JSON.parse(stripJsonComments(text)), { a: "http://x/*y*/", b: [1, 2] });
  });

  test("relative, aliased and NodeNext `.js` specifiers resolve; packages do not", async () => {
    const root = await mkdtemp(join(tmpdir(), "nd-alias-"));
    try {
      await writeFile(
        join(root, "tsconfig.json"),
        `{ // Next.js default\n "compilerOptions": { "paths": { "@/*": ["./src/*"], "~config": ["./src/config.ts"], }, }, }`,
      );
      const files = new Set(
        ["src/lib/api.ts", "src/config.ts", "src/app/page.tsx", "src/util/index.ts"].map((f) => join(root, f)),
      );
      const resolve = createImportResolver(root, files);
      const from = join(root, "src/app/page.tsx");
      assert.equal(resolve("@/lib/api", from), join(root, "src/lib/api.ts"));
      assert.equal(resolve("~config", from), join(root, "src/config.ts"));
      assert.equal(resolve("../lib/api.js", from), join(root, "src/lib/api.ts"));
      assert.equal(resolve("../util", from), join(root, "src/util/index.ts"));
      assert.equal(resolve("react", from), null);
      assert.equal(resolve("@/lib/missing", from), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("client-only modules", () => {
  const rec = (filePath: string, context: ModuleRecord["context"], specifiers: string[] = []): ModuleRecord => ({
    filePath,
    context,
    specifiers,
  });
  const resolve = (spec: string): string | null => spec;

  test("promoted when every importer runs in the browser, transitively", () => {
    const out = findClientOnlyModules(
      [rec("hook", "browser", ["api"]), rec("api", "source", ["http"]), rec("http", "source")],
      resolve,
    );
    assert.deepEqual([...out].sort(), ["api", "http"]);
  });

  test("one server importer keeps the module server code", () => {
    const out = findClientOnlyModules(
      [rec("hook", "browser", ["api"]), rec("page", "source", ["api"]), rec("api", "source")],
      resolve,
    );
    assert.deepEqual([...out], []);
  });

  test("a module nothing imports is an entry point and stays server code", () => {
    assert.deepEqual([...findClientOnlyModules([rec("route", "source")], resolve)], []);
  });

  test("two modules that only import each other are not promoted by the cycle", () => {
    const out = findClientOnlyModules([rec("a", "source", ["b"]), rec("b", "source", ["a"])], resolve);
    assert.deepEqual([...out], []);
  });

  test("a script that imports the module runs on Node, so it blocks promotion", () => {
    const out = findClientOnlyModules([rec("hook", "browser", ["api"]), rec("seed", "script", ["api"]), rec("api", "source")], resolve);
    assert.deepEqual([...out], []);
  });
});

describe("a 'use client' directive outweighs an isomorphic guard", () => {
  test("a client module that guards localStorage for pre-rendering is browser code", () => {
    const source = `"use client";\nexport const token = () => (typeof window === "undefined" ? null : localStorage.getItem("t"));`;
    assert.equal(classifyFileContext("lib/api.ts", source), "browser");
  });

  test("a directive does not outweigh a Node builtin", () => {
    assert.equal(classifyFileContext("lib/api.ts", `"use client";\nimport fs from "node:fs";`), "source");
  });
});

describe("scan: server-process findings in client-only modules", () => {
  const write = async (root: string, files: Record<string, string>): Promise<void> => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
  };
  const fetchHits = async (root: string, only?: string[]): Promise<string[]> =>
    (await scanProject({ rootDirectory: root, only: only?.map((f) => join(root, f)) })).findings
      .filter((f) => f.diagnostic === "require-fetch-timeout")
      .map((f) => f.normalizedFilePath)
      .sort();

  const nextApp = {
    "package.json": JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0", "react-dom": "19.0.0" } }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
    "src/lib/api.ts": `export const getMe = () => fetch(process.env.NEXT_PUBLIC_API + "/me", { method: "GET" });\n`,
    "src/components/Profile.tsx": `"use client";\nimport { getMe } from "@/lib/api";\nexport const Profile = () => { getMe(); return null; };\n`,
    "src/lib/api.test.ts": `import { getMe } from "./api";\ngetMe();\n`,
  };

  test("silent when only client components import the module (and a test)", async () => {
    const root = await mkdtemp(join(tmpdir(), "nd-client-"));
    try {
      await write(root, nextApp);
      assert.deepEqual(await fetchHits(root), []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fires once a server component imports it too", async () => {
    const root = await mkdtemp(join(tmpdir(), "nd-client-"));
    try {
      await write(root, {
        ...nextApp,
        "src/app/page.tsx": `import { getMe } from "../lib/api";\nexport default async function Page() { await getMe(); return null; }\n`,
      });
      assert.deepEqual(await fetchHits(root), ["src/lib/api.ts"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a scoped run still sees the server importer outside its scope", async () => {
    const root = await mkdtemp(join(tmpdir(), "nd-client-"));
    try {
      await write(root, {
        ...nextApp,
        "src/app/page.tsx": `import { getMe } from "@/lib/api";\nexport default async function Page() { await getMe(); return null; }\n`,
      });
      assert.deepEqual(await fetchHits(root, ["src/lib/api.ts", "src/components/Profile.tsx"]), ["src/lib/api.ts"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
