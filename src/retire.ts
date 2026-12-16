import { execFile } from "node:child_process";
import { platform, userInfo } from "node:os";

const run = (command: string, args: string[]): Promise<string> =>
  new Promise((resolve) => execFile(command, args, { timeout: 4_000 }, (error, stdout) => resolve(error ? "" : String(stdout))));

/** True for a command line that starts this program, through npx or from a checkout. */
export function isOurs(command: string): boolean {
  return /(^|\/)node(\s|$)/.test(command.split(" ")[0] ?? "") && /(\/\.bin\/godshand|\/godshand\/dist\/main\.js|\/GodsHand\/dist\/main\.js)(\s|$)/i.test(command);
}

/**
 * Versions before 0.2.1 cannot step aside, and some editors keep one alive in the
 * background long after their window is closed. It would hold the connection and refuse
 * everything newer, so it is asked to quit. Only the process that holds the port, only if
 * it belongs to this user, and only if it is this program.
 */
export async function retireOlderServer(port: number): Promise<boolean> {
  if (platform() === "win32") return false;
  const holders = (await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])).split("\n").map(Number).filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid);
  if (holders.length !== 1) return false;
  const [pid] = holders as [number];
  const line = (await run("ps", ["-o", "uid=,command=", "-p", String(pid)])).trim();
  const [, uid, command] = /^(\d+)\s+(.*)$/.exec(line) ?? [];
  if (Number(uid) !== userInfo().uid || !isOurs(command ?? "")) return false;
  try { process.kill(pid, "SIGTERM"); return true; } catch { return false; }
}
