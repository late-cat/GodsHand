import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { redactPlainSecrets } from "./observation/redaction.js";
import type { ServerLine } from "./server-output.js";

/**
 * From "something failed" to the line to fix: finds the user's own file in a server's error,
 * reads it, and shows the code. Library frames are skipped, because the fault is rarely there.
 */
export interface Cause { error: string; at?: string; code?: string[]; summary: string; named?: string }

/**
 * An error is reported on the line where a statement begins, while the word it complains about is
 * often a line or two further down. That line is marked as well, so nobody looks at the wrong one.
 */
function markNamed(code: string[], error: string): { code: string[]; named?: string } {
  const KIND = /^(named|column|table|key|field|property|attribute|variable|function|method|module|name)$/i;
  const parts = error.split(/[^\w.$'"`-]+/).filter(Boolean);
  const bare = (word: string): string => word.replace(/^['"`]+|['"`.:,]+$/g, "");
  const quoted = parts.filter((word) => /^['"`].*['"`][.:,]?$/.test(word)).map(bare);
  const afterKind = parts.flatMap((word, index) => (KIND.test(word) && parts[index + 1] && !KIND.test(bare(parts[index + 1]!)) ? [bare(parts[index + 1]!)] : []));
  // The last thing an error names is usually the one that is wrong: "table post has no column named titel".
  const words = [...new Set([...quoted, ...afterKind].reverse())].filter((word) => word.length >= 2 && word.length <= 40 && !/^(undefined|null|reading|of|the|is|not|no|has)$/i.test(word));
  for (const word of words) {
    const has = new RegExp(`(^|[^\\w$])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w$]|$)`);
    const lines = code.map((line, index) => ({ index, body: line.replace(/^\d+[>:] /, "") })).filter(({ body }) => has.test(body));
    // Only when it settles the matter: on one line, and not the line already marked.
    if (lines.length !== 1 || /^\d+> /.test(code[lines[0]!.index]!)) continue;
    const number = /^(\d+)/.exec(code[lines[0]!.index]!)![1]!;
    return { code: code.map((line, index) => (index === lines[0]!.index ? line.replace(/^(\d+): /, "$1> ") : line)), named: `Line ${number} contains "${word}", which the error names` };
  }
  return { code };
}

const LIBRARY = /node_modules|site-packages|dist-packages|[/\\]lib[/\\]python|[/\\]\.venv[/\\]|[/\\]venv[/\\]|node:|<frozen|[/\\]gems[/\\]|[/\\]vendor[/\\]|[/\\]go[/\\]pkg[/\\]|[/\\]\.cargo[/\\]|[/\\]usr[/\\](lib|local)[/\\]|internal[/\\]/;
const FRAMES: Array<{ pattern: RegExp; file: number; line: number; name?: number }> = [
  { pattern: /^\s*File "([^"]+)", line (\d+)(?:, in (\S+))?/, file: 1, line: 2, name: 3 },            // Python
  { pattern: /^\s*at (?:(?:async )?([^\s(]+) )?\(?(?:file:\/\/)?((?:[A-Za-z]:)?[/\\][^():]+):(\d+):\d+\)?/, file: 2, line: 3, name: 1 }, // JavaScript
  { pattern: /^\s*(?:from )?((?:[A-Za-z]:)?[/\\]?[\w./\\-]+\.rb):(\d+):in [`']([^']+)'/, file: 1, line: 2, name: 3 }, // Ruby
  { pattern: /^\s*#\d+ ([^(]+\.php)\((\d+)\)/, file: 1, line: 2 },                                         // PHP
  { pattern: /^\s*((?:[A-Za-z]:)?[/\\][\w./\\-]+\.(?:go|rs|java|kt|cs|ex|exs)):(\d+)/, file: 1, line: 2 }, // Go, Rust and others
  { pattern: /in ((?:[A-Za-z]:)?[/\\][\w./\\-]+\.php) on line (\d+)/, file: 1, line: 2 },
];
const MESSAGE = /^(?!\s)(?:.*\b)?(\w*(Error|Exception|Warning)\b.*|panic: .*|Fatal error: .*|FATAL.*|Unhandled.*)$/;

interface Frame { file: string; line: number; name?: string; index: number }

function framesIn(lines: ServerLine[]): Frame[] {
  return lines.flatMap(({ text }, index) => {
    for (const { pattern, file, line, name } of FRAMES) {
      const match = pattern.exec(text);
      if (match?.[file]) return [{ file: match[file]!, line: Number(match[line]), ...(name !== undefined && match[name] ? { name: match[name]! } : {}), index }];
    }
    return [];
  });
}

/** Inside one of the folders the user works in, and a file a person wrote. */
function ownFile(file: string, roots: string[]): { path: string; shown: string } | undefined {
  if (LIBRARY.test(file)) return undefined;
  for (const root of roots) {
    try {
      const base = realpathSync(root);
      const path = realpathSync(isAbsolute(file) ? file : resolve(base, file));
      if (!path.startsWith(base + sep) || LIBRARY.test(path) || !statSync(path).isFile() || statSync(path).size > 2 * 1024 * 1024) continue;
      return { path, shown: relative(base, path).split(sep).join("/") };
    } catch { /* Not there. */ }
  }
  return undefined;
}

/** The lines around a place, with the line itself marked. Secrets in code are hidden like anywhere else. */
export function codeAt(place: string, roots: string[], around = 3): { at: string; code: string[] } | undefined {
  const match = /^(.*?):(\d+)(?::\d+)?$/.exec(place);
  const own = match && ownFile(match[1]!, roots);
  if (!match || !own) return undefined;
  const line = Number(match[2]);
  let text: string;
  try { text = readFileSync(own.path, "utf8"); } catch { return undefined; }
  if (text.includes("\u0000")) return undefined;
  const lines = text.split(/\r?\n/);
  if (line < 1 || line > lines.length) return undefined;
  const code = lines.slice(Math.max(0, line - 1 - around), line + around).map((words, index) => {
    const number = Math.max(1, line - around) + index;
    return `${number}${number === line ? ">" : ":"} ${redactPlainSecrets(words).slice(0, 180)}`;
  });
  return { at: `${own.shown}:${line}`, code };
}

/** The newest error a server printed, and the user's own line it points at. */
export function findCause(trouble: ServerLine[], roots: string[]): Cause | undefined {
  const messages = trouble.map(({ text }, index) => ({ text, index })).filter(({ text }) => MESSAGE.test(text) && !/^\s/.test(text));
  const last = messages.at(-1);
  if (!last) return undefined;
  const error = last.text.replace(/^\[[^\]]*\]\s*/, "").slice(0, 300);
  // The stack belongs to the message it touches: above it in Python, below it in JavaScript.
  const frames = framesIn(trouble);
  const before = frames.filter(({ index }) => index < last.index && last.index - index <= 40).reverse();
  const after = frames.filter(({ index }) => index > last.index && index - last.index <= 40);
  const stack = after.length > 0 && (before.length === 0 || after[0]!.index - last.index < last.index - before[0]!.index) ? after : before;
  for (const frame of stack) {
    const found = ownFile(frame.file, roots) && codeAt(`${frame.file}:${frame.line}`, roots);
    if (found) {
      const { code, named } = markNamed(found.code, error);
      return { error, at: found.at, code, ...(named ? { named } : {}), summary: `The server failed with "${error}" at ${found.at}${frame.name ? `, in ${frame.name}` : ""}. ${named ?? "The marked line in code is where it happened"}` };
    }
  }
  return { error, summary: `The server failed with "${error}". Its output names no file of the project itself` };
}

export const existing = (folders: string[]): string[] => [...new Set(folders)].filter((folder) => { try { return existsSync(folder) && statSync(folder).isDirectory(); } catch { return false; } });
