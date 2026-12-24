#!/usr/bin/env node
/**
 * Publish the health score as a commit status. Never fails the build.
 *
 *   node post-status.mjs <delta.json> <current.json>
 *
 * Env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_EVENT_PATH,
 *      GITHUB_API_URL, BLOCKING.
 */

import { readFileSync } from "node:fs";

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

const main = async () => {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, BLOCKING: blocking = "error" } = process.env;
  const api = process.env.GITHUB_API_URL || "https://api.github.com";
  const event = process.env.GITHUB_EVENT_PATH ? readJson(process.env.GITHUB_EVENT_PATH) : null;
  // On a pull request GITHUB_SHA is a temporary merge commit nobody looks at.
  const sha = event?.pull_request?.head?.sha ?? process.env.GITHUB_SHA;
  const score = readJson(process.argv[3] ?? "")?.score;
  const delta = readJson(process.argv[2] ?? "");
  if (!token || !repo || !sha || !score || !delta) {
    console.log("node.doctor: nothing to publish as a commit status.");
    return;
  }
  const introduced = delta.introduced ?? [];
  const failing = blocking === "none" ? false : blocking === "warning" ? introduced.length > 0 : introduced.some((f) => f.severity === "error");
  try {
    const res = await fetch(`${api}/repos/${repo}/statuses/${sha}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: JSON.stringify({ state: failing ? "failure" : "success", context: "node.doctor", description: `Health ${score.score}/100 (${score.label})` }),
    });
    console.log(`node.doctor: commit status (${res.status}).`);
  } catch (err) {
    console.log(`node.doctor: could not publish the commit status — ${err?.message ?? err}`);
  }
};

main();
