/** Something the user must know about a scan, said once on stderr however often it comes up. */

import { printable } from "../report/printable.ts";

const said = new Set<string>();

export const noticeOnce = (message: string): void => {
  if (said.has(message)) return;
  said.add(message);
  process.stderr.write(`node-doctor: ${printable(message)}\n`);
};
