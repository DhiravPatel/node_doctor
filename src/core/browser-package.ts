/**
 * Does a package ship to the browser rather than run on Node?
 *
 * A monorepo scan covers the frontend beside the API, and a frontend's
 * `src/services/api.js` often holds nothing in its own text that says so. Its
 * manifest does: a UI library, a browser bundler, and no server framework,
 * database driver or full-stack framework anywhere in its dependencies.
 *
 * All three conditions are required. A Next.js or Remix package has React and
 * runs on a server; a component library has React and no bundler; an Express app
 * may bundle a few assets with webpack. Each of those stays "not a browser
 * package" and is judged file by file instead.
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PackageManifest } from "./project.ts";

const UI_LIBRARIES = new Set([
  "react-dom", "react-native", "vue", "svelte", "solid-js", "preact", "@angular/core", "lit",
]);

const BROWSER_BUNDLERS = new Set([
  "vite", "react-scripts", "webpack", "parcel", "@rspack/core", "@rsbuild/core",
  "@angular/cli", "@vue/cli-service", "react-native", "expo",
]);

/** Any of these means some of the package's code runs outside a browser. */
const SERVER_DEPENDENCY =
  /^(express|fastify|hono|koa|polka|restify|sails|hapi|@hapi\/.+|@nestjs\/.+|@adonisjs\/.+|@feathersjs\/.+|@loopback\/.+|next|nuxt|astro|gatsby|electron|@electron\/.+|@sveltejs\/kit|@remix-run\/.+|@react-router\/(node|serve|express)|@tanstack\/(react-)?start|@solidjs\/start|@builder\.io\/qwik-city|serverless-http|@trpc\/server|apollo-server.*|@apollo\/server|graphql-yoga|ws|socket\.io|prisma|@prisma\/client|drizzle-orm|knex|mongoose|mongodb|typeorm|sequelize|pg|postgres|mysql2?|better-sqlite3|sqlite3|redis|ioredis|bullmq|amqplib|kafkajs|nodemailer)$/;

export const isBrowserPackageManifest = (pkg: PackageManifest | null): boolean => {
  if (!pkg) return false;
  const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });
  return (
    names.some((n) => UI_LIBRARIES.has(n)) &&
    names.some((n) => BROWSER_BUNDLERS.has(n)) &&
    !names.some((n) => SERVER_DEPENDENCY.test(n))
  );
};

/**
 * Answers "is this file's nearest package a browser package?", reading each
 * manifest once. The search stops at `rootDirectory`: nothing above the scan
 * root may influence the result.
 */
export const createBrowserPackageLookup = (rootDirectory: string): ((filePath: string) => Promise<boolean>) => {
  const byDirectory = new Map<string, Promise<boolean>>();

  const lookup = (directory: string): Promise<boolean> => {
    const known = byDirectory.get(directory);
    if (known) return known;
    const answer = (async (): Promise<boolean> => {
      let raw: string | null = null;
      try {
        raw = await readFile(join(directory, "package.json"), "utf8");
      } catch {
        /* no manifest at this level */
      }
      if (raw !== null) {
        try {
          return isBrowserPackageManifest(JSON.parse(raw) as PackageManifest);
        } catch {
          return false; // an unreadable manifest proves nothing
        }
      }
      const parent = dirname(directory);
      return directory === rootDirectory || parent === directory ? false : lookup(parent);
    })();
    byDirectory.set(directory, answer);
    return answer;
  };

  return (filePath) => lookup(dirname(filePath));
};
