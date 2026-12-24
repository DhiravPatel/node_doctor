/**
 * Where a program really is. Windows looks in the current folder before PATH, so a
 * scanned repository holding `git.exe` or `chcp.bat` would run it. An entry in PATH
 * that is empty or relative has the same effect elsewhere, so both are skipped.
 */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

const found = new Map<string, string | null>();

const isProgram = (path: string): boolean => {
  try {
    accessSync(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** The absolute path of `name` on PATH, or null when it is not installed. */
export const findProgram = (name: string): string | null => {
  const path = process.env.PATH ?? process.env.Path ?? "";
  const key = `${name}\0${path}`;
  if (found.has(key)) return found.get(key)!;
  const endings = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  let answer: string | null = null;
  for (const folder of path.split(delimiter)) {
    if (answer || !isAbsolute(folder)) continue;
    answer = endings.map((ending) => join(folder, name + ending)).find(isProgram) ?? null;
  }
  found.set(key, answer);
  return answer;
};
