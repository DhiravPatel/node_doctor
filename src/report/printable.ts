/**
 * Text from a scanned repository, made safe to show.
 *
 * A file name can hold an escape sequence that clears the terminal or retitles it,
 * and a newline followed by `::set-env` or `::add-mask`, which GitHub Actions obeys
 * when it appears in a log. Findings quote file names, identifiers and code.
 */

import type { ScanReport } from "../core/scan.ts";

// C0 controls, DEL, C1 controls, and the marks that reorder text (Trojan Source).
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** `\\u001b`: visible in a terminal, and the same character still inside a JSON string. */
const visible = (c: string): string => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** One line of text in which every control character is visible instead of acting. */
export const printable = (text: string): string => text.replace(CONTROL_RE, (c) => (c === "\n" || c === "\t" ? " " : visible(c)));

/** A copy of the report for people to read. JSON and SARIF keep the exact names. */
export const printableReport = <R extends Pick<ScanReport, "findings" | "project">>(report: R): R => ({
  ...report,
  project: { ...report.project, name: printable(report.project.name) },
  findings: report.findings.map((f) => ({ ...f, normalizedFilePath: printable(f.normalizedFilePath), message: printable(f.message) })),
});

/**
 * Code quoted into a pull request comment must not ping people, load an image or make
 * a link. A zero-width space breaks each of those and stays out of sight.
 */
export const plainMarkdown = (text: string): string =>
  printable(text).replace(/@(?=[\w-])/g, "@\u200b").replace(/<(?=[a-z/!])/gi, "<\u200b").replace(/\](?=[([])/g, "]\u200b").replace(/:\/\//g, ":\u200b//");

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
// What this tool itself prints: colour, erase-line, cursor visibility, and links to files or the web.
const OWN_SEQUENCE_RE = new RegExp(`^${ESC}(?:\\[[\\d;]*[mK]|\\[\\?25[hl]|\\]8;;(?:(?:file|https?|vscode)://[^${ESC}${BEL}]*)?${ESC}\\\\)`);
// eslint-disable-next-line no-control-regex
const DANGEROUS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** A line GitHub Actions would obey, other than the annotations this tool prints. */
const WORKFLOW_COMMAND_RE = /^([ \t]*)(::(?!(?:error|warning) file=)(?=[a-z])|##\[)/gim;

/** Output of any command with every escape sequence removed that this tool does not write. */
export const onlyOwnSequences = (text: string): string => {
  text = text.replace(WORKFLOW_COMMAND_RE, "$1\u200b$2");
  if (!DANGEROUS_RE.test(text)) return text;
  let out = "";
  for (let i = 0; i < text.length; ) {
    const own = text[i] === ESC ? OWN_SEQUENCE_RE.exec(text.slice(i, i + 4096)) : null;
    if (own) {
      out += own[0];
      i += own[0].length;
      continue;
    }
    out += DANGEROUS_RE.test(text[i]!) ? visible(text[i]!) : text[i];
    i++;
  }
  return out;
};

type Write = NodeJS.WriteStream["write"];

/** Filter everything written to the terminal through `onlyOwnSequences` until the returned function is called. */
export const guardTerminal = (): (() => void) => {
  const restore = [process.stdout, process.stderr].map((stream) => {
    const original = stream.write;
    const guarded = function (this: unknown, chunk: unknown, ...rest: unknown[]): boolean {
      return (original as (...args: unknown[]) => boolean).call(stream, typeof chunk === "string" ? onlyOwnSequences(chunk) : chunk, ...rest);
    } as Write;
    stream.write = guarded;
    return () => {
      if (stream.write === guarded) stream.write = original;
    };
  });
  return () => restore.forEach((undo) => undo());
};
