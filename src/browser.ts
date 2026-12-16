import { execFile, spawn } from "node:child_process";
import { platform } from "node:os";

const run = (command: string, args: string[]): Promise<string | undefined> =>
  new Promise((resolve) => execFile(command, args, { timeout: 5_000, windowsHide: true }, (error, stdout) => resolve(error ? undefined : String(stdout))));

export async function chromeIsRunning(os = platform()): Promise<boolean> {
  if (os === "win32") return /chrome\.exe/i.test(await run("tasklist", ["/FI", "IMAGENAME eq chrome.exe", "/NH"]) ?? "");
  for (const name of os === "darwin" ? ["Google Chrome"] : ["chrome", "google-chrome"]) if ((await run("pgrep", ["-x", name]))?.trim()) return true;
  return false;
}

let lastOpened = 0;
/** Starts Chrome for a request that needs it. True if it was closed and is now starting. */
export async function openChrome(): Promise<boolean> {
  // A user who closes Chrome right after it opened does not want it back.
  if (Date.now() - lastOpened < 60_000 || await chromeIsRunning()) return false;
  lastOpened = Date.now();
  const os = platform();
  if (os === "darwin") return await run("open", ["-a", "Google Chrome"]) !== undefined;
  if (os === "win32") return await run("cmd", ["/c", "start", "", "chrome"]) !== undefined;
  return new Promise((resolve) => {
    const child = spawn("google-chrome", [], { detached: true, stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("spawn", () => { child.unref(); resolve(true); });
  });
}
