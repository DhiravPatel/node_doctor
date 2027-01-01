/**
 * Content-hash sidecar cache (§19). An unchanged file is never re-analyzed
 * between runs — the biggest win for local iteration and warm-cache CI.
 *
 * A cache entry is keyed on two hashes: the file's content, and a **probe** —
 * the exact set of enabled diagnostics, their effective severities, and the project's
 * capabilities. Change any of those and the entry is invalid, so the cache can
 * never return stale results after a config or ruleset change. Reused results
 * are byte-identical to a fresh run, preserving determinism.
 */

import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { Diagnostic, Severity } from "./types.ts";
import { toolVersion } from "./version.ts";
import { execGit } from "./git-exec.ts";
import { noticeOnce } from "./notice.ts";
import { readText, writeInside } from "./safe-fs.ts";

export const CACHE_DIR_NAME = ".node-doctor-cache";
const CACHE_FILE = "cache.json";
// v2 adds `suppressedKeys` (§161): the ratchet must know which findings vanished
// because they were SUPPRESSED rather than fixed, and a cached file has to carry
// that fact too. Bumping the version discards v1 entries cleanly.
// v3 adds the tool version to the probe (below) and the package kind to the hash.
// v4 adds the reported node's position to a finding, for the project-wide second look.
export const CACHE_VERSION = 4;

/** A cached per-file analysis (file-scope only). */
export interface CacheEntry {
  hash: string;
  probe: string;
  pending: unknown[];
  /** Evidence keys of findings an inline directive suppressed in this file. */
  suppressedKeys: string[];
  totalLines: number;
  parseFailed: boolean;
  errors: string[];
}

export interface CacheStore {
  version: number;
  files: Record<string, CacheEntry>;
}

export const hashContent = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * The probe hash: tool version + enabled diagnostics + severities + capabilities.
 *
 * The version is what makes an upgrade take effect. A release that fixes a
 * rule's false positives usually leaves its id and severity alone, so without it
 * every unchanged file kept reporting the OLD engine's findings after upgrading.
 */
export const computeProbe = (
  diagnostics: Diagnostic[],
  effectiveSeverity: Map<string, Severity>,
  capabilities: Set<string>,
): string => {
  const ruleSig = diagnostics
    // Written in the config, a severity holds for every finding; by default a rule may lower one.
    .map((r) => `${r.id}:${effectiveSeverity.get(r.id) ?? r.severity}${effectiveSeverity.has(r.id) ? "!" : ""}`)
    .sort()
    .join(",");
  const capSig = [...capabilities].sort().join(",");
  return createHash("sha256").update(`${CACHE_VERSION}|${toolVersion()}|${ruleSig}|${capSig}`).digest("hex").slice(0, 16);
};

/** A cache that arrived with the repository was written by whoever wrote the code under review. */
const isCommitted = async (cacheDir: string): Promise<boolean> => {
  try {
    const { stdout } = await execGit(["ls-files", "--", join(resolve(cacheDir), CACHE_FILE)], { cwd: dirname(resolve(cacheDir)) });
    return stdout.trim() !== "";
  } catch {
    return false; // not a git repository
  }
};

export const loadCache = async (cacheDir: string): Promise<CacheStore> => {
  try {
    if (await isCommitted(cacheDir)) {
      noticeOnce(`${CACHE_DIR_NAME} is committed to git, so it could hide findings. Ignoring it.`);
      return { version: CACHE_VERSION, files: {} };
    }
    const raw = await readText(join(cacheDir, CACHE_FILE));
    const parsed = JSON.parse(raw) as CacheStore;
    if (parsed.version === CACHE_VERSION && parsed.files) return parsed;
  } catch {
    /* missing/corrupt — start fresh */
  }
  return { version: CACHE_VERSION, files: {} };
};

export const saveCache = async (cacheDir: string, store: CacheStore): Promise<void> => {
  try {
    await writeInside(dirname(resolve(cacheDir)), join(cacheDir, CACHE_FILE), JSON.stringify(store));
  } catch {
    /* cache is best-effort — never fail a scan because it couldn't be written */
  }
};
