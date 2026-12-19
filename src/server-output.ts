import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactPlainSecrets } from "./observation/redaction.js";

/**
 * What the user's own dev server printed, kept by `godshand run` in a file only they can read.
 * A page shows that a request failed; the reason is usually here.
 */
export const serverFolder = (home = homedir()): string => join(home, ".local", "state", "gods-hand", "servers");
const MAX_FILE = 2 * 1024 * 1024;
const TAIL = 256 * 1024;
export interface ServerLine { at: number; text: string; from: string }

const plain = (text: string): string => text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g, "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "");

/** Appends what a command prints, a line at a time, each with the moment it was printed. */
export class OutputKeeper {
  private readonly file: string;
  private rest = "";
  private size = 0;
  private readonly header: string;
  public constructor(command: string, folder = serverFolder(), id = process.pid) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.file = join(folder, `${id}.log`);
    this.header = `#\t${JSON.stringify({ command: command.slice(0, 200), cwd: process.cwd(), pid: id })}\n`;
    writeFileSync(this.file, this.header, { mode: 0o600 });
    chmodSync(this.file, 0o600);
  }
  public add(chunk: string): void {
    const lines = (this.rest + chunk).split(/\r?\n|\r/);
    this.rest = lines.pop() ?? "";
    const now = Date.now();
    const text = lines.map(plain).filter((line) => line.trim()).map((line) => `${now}\t${line.slice(0, 2_000)}\n`).join("");
    if (!text) return;
    try {
      // A server that logs all day must not fill the disk: start over, keeping the header.
      if (this.size + text.length > MAX_FILE) { writeFileSync(this.file, this.header, { mode: 0o600 }); this.size = 0; }
      appendFileSync(this.file, text);
      this.size += text.length;
    } catch { /* The command itself must go on. */ }
  }
  public close(): void { if (this.rest.trim()) this.add("\n"); rmSync(this.file, { force: true }); }
}

function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } }

function tail(file: string): string {
  const { size } = statSync(file);
  const length = Math.min(size, TAIL);
  const buffer = Buffer.alloc(length);
  const handle = openSync(file, "r");
  try { readSync(handle, buffer, 0, length, size - length); } finally { closeSync(handle); }
  return buffer.toString("utf8");
}

function head(file: string): string {
  const buffer = Buffer.alloc(900);
  const handle = openSync(file, "r");
  try { return buffer.toString("utf8", 0, readSync(handle, buffer, 0, 900, 0)).split("\n")[0] ?? ""; } finally { closeSync(handle); }
}

/** Lines printed between two moments by commands that are still running. Secrets are hidden. */
export function readServerOutput(from: number, until: number, folder = serverFolder()): { lines: ServerLine[]; running: string[]; folders: string[] } {
  if (!existsSync(folder)) return { lines: [], running: [], folders: [] };
  const lines: ServerLine[] = [];
  const running: string[] = [];
  const folders: string[] = [];
  for (const name of readdirSync(folder)) {
    const pid = Number(/^(\d+)\.log$/.exec(name)?.[1]);
    const file = join(folder, name);
    if (!pid) continue;
    // Left behind by a command that was killed outright.
    if (!alive(pid)) { rmSync(file, { force: true }); continue; }
    let text: string;
    try { text = tail(file); if (!text.startsWith("#\t")) text = `${head(file)}\n${text}`; } catch { continue; }
    let header: { command?: string; cwd?: string } = {};
    try { header = JSON.parse(/^#\t(.*)$/m.exec(text.slice(0, 900))?.[1] ?? "{}") as typeof header; } catch { /* An older part of the file was cut off. */ }
    if (header.cwd) folders.push(header.cwd);
    const command = (header.command ?? "server").slice(0, 60);
    running.push(command);
    for (const row of text.split("\n")) {
      const tab = row.indexOf("\t");
      const at = Number(row.slice(0, tab));
      if (tab > 0 && at >= from && at <= until) lines.push({ at, text: redactPlainSecrets(row.slice(tab + 1)).slice(0, 400), from: command });
    }
  }
  return { lines: lines.sort((a, b) => a.at - b.at), running, folders };
}

const TROUBLE = /\b(error|exception|traceback|fatal|panic|unhandled|rejected|refused|denied|failed|failure|cannot|undefined|is not|not found|no such|timed? ?out|ECONN\w+|ENOENT|EADDR\w+|\w+Error)\b|\b(status|code|HTTP\/\d\.\d"?) ?[45]\d\d\b|" [45]\d\d /i;
/** A stack or traceback line, which belongs to the error next to it. */
const TRACE = /^\s+(at |File "|\.{3}|\^|~|[│|] )|^\s{2,}\S/;

/**
 * The lines worth an agent's attention: errors, with the stack that goes with them.
 * A busy server prints hundreds of ordinary lines for every one that matters.
 */
export function troubleIn(lines: ServerLine[], limit = 30): ServerLine[] {
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    // A browser asking for an icon that is not there is not the server's trouble.
    if (!TROUBLE.test(line.text) || TRACE.test(line.text) || /favicon\.ico/.test(line.text)) return;
    keep.add(index);
    // The stack may come before the message (Python) or after it (JavaScript).
    for (let before = index - 1; before >= 0 && index - before <= 12 && TRACE.test(lines[before]!.text); before -= 1) keep.add(before);
    for (let after = index + 1; after < lines.length && after - index <= 12 && TRACE.test(lines[after]!.text); after += 1) keep.add(after);
    if (index > 0 && /^Traceback/.test(lines[index - 1]!.text)) keep.add(index - 1);
  });
  // The last lines of a stack name the user's own file more often than the first ones.
  return [...keep].sort((a, b) => a - b).slice(-limit).map((index) => lines[index]!);
}
