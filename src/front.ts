import { execFile } from "node:child_process";
import { platform } from "node:os";

const CHROME = "com.google.Chrome";
const ask = (file: string, args: string[]): Promise<string> => new Promise((resolve) => execFile(file, args, { timeout: 2_000 }, (error, stdout) => resolve(error ? "" : String(stdout))));

/** The app the user is in. Only a Mac lets a program find out without asking for a permission. */
export async function frontApp(): Promise<string | undefined> {
  if (platform() !== "darwin" || process.env.GODS_HAND_OPEN_CHROME === "0") return undefined;
  const front = (await ask("lsappinfo", ["front"])).trim();
  return front ? /(?:bundleid|CFBundleIdentifier)"?\s*=\s*"([\w.-]+)"/i.exec(await ask("lsappinfo", ["info", "-only", "bundleid", front]))?.[1] : undefined;
}

/** macOS shows a brand-new Chrome window in front, so the app the user was in is put back once. */
export async function returnTo(app: string | undefined, look = frontApp, show = (id: string) => ask("open", ["-b", id]), waitMs = 2_500): Promise<boolean> {
  if (app === undefined || app === CHROME) return false;
  for (const end = Date.now() + waitMs; Date.now() < end;) {
    if (await look() === CHROME) { await show(app); return true; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
