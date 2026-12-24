/**
 * File access for a repository nobody has vouched for.
 *
 * A pull request can contain a symlink. Without care, `package.json` can lead to
 * `/dev/zero`, and a file this tool is about to write can lead to `~/.zshrc`. Reads
 * here accept only ordinary files of a sane size. Writes stay inside the folder the
 * user named, whatever the links in it say.
 */

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Far above any real manifest or config, far below what would exhaust memory. */
const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;

/** The text of an ordinary file, or null: missing, a device, a folder, or absurdly large. */
export const readSettingsFile = (path: string): string | null => {
  try {
    const info = statSync(path);
    return info.isFile() && info.size <= MAX_SETTINGS_BYTES ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
};

/**
 * `readFile(path, "utf8")` for a file the repository supplies. A link to `/dev/zero`
 * or `/dev/tty`, or a named pipe, would otherwise be read forever.
 */
export const readText = async (path: string): Promise<string> => {
  if (!(await stat(path)).isFile()) throw Object.assign(new Error(`${path} is not an ordinary file`), { code: "EINVAL" });
  return readFile(path, "utf8");
};

/** The real location of a path whose last parts may not exist yet. */
const realLocation = (path: string): string => {
  const full = resolve(path);
  try {
    return realpathSync(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : join(realLocation(parent), basename(full));
  }
};

/** Is `path` the folder `root` or something below it, once every link is followed? */
export const isInside = (root: string, path: string): boolean => {
  const from = relative(realLocation(root), realLocation(path));
  return from === "" || (from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from));
};

/** A link to nothing. Writing it would create its target, wherever that is. */
const isDanglingLink = (path: string): boolean => {
  try {
    if (!lstatSync(path).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    realpathSync(path);
    return false;
  } catch {
    return true;
  }
};

/** Is `path` written below `root` but really somewhere else, by way of a link? */
export const leadsOutside = (root: string, path: string): boolean => {
  const from = relative(resolve(root), resolve(path));
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from) && !isInside(root, path);
};

/** Why writing `path` could land outside `root`, or null when it cannot. */
export const unsafeToWrite = (root: string, path: string): string | null => {
  if (isDanglingLink(path)) return `${path} is a link to a file that does not exist`;
  return isInside(root, path) ? null : `${path} leads outside ${root}`;
};

/** Write a file below `root`, creating folders. Refuses to follow a link out of it. */
export const writeInside = async (root: string, path: string, content: string): Promise<void> => {
  const problem = unsafeToWrite(root, path);
  if (problem) throw new Error(`refusing to write: ${problem}.`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
};

/**
 * Write a report where the user asked. `--json-out report.json` names a file in the
 * scanned repository, so a link planted there is refused; `/dev/stdout` still works.
 */
export const writeReport = async (path: string, content: string): Promise<void> => {
  const full = resolve(path);
  const lexical = relative(process.cwd(), full);
  const inRepository = lexical !== ".." && !lexical.startsWith(`..${sep}`) && !isAbsolute(lexical);
  const problem = inRepository ? unsafeToWrite(process.cwd(), full) : null;
  if (problem) throw new Error(`refusing to write the report: ${problem}.`);
  await writeFile(full, content);
};
