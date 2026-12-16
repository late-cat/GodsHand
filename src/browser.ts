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
/** Gets Chrome on screen for a request that cannot reach the extension. True if that was worth trying. */
export async function openChrome(): Promise<boolean> {
  const os = platform();
  // On a Mac, Chrome keeps running after its last window closes, but its extensions stop.
  // Opening it again brings back a window, and only shows Chrome if it has one already.
  if (Date.now() - lastOpened < 60_000 || (os !== "darwin" && await chromeIsRunning())) return false;
  lastOpened = Date.now();
  if (os === "darwin") return await run("open", ["-a", "Google Chrome"]) !== undefined;
  if (os === "win32") return await run("cmd", ["/c", "start", "", "chrome"]) !== undefined;
  return new Promise((resolve) => {
    const child = spawn("google-chrome", [], { detached: true, stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("spawn", () => { child.unref(); resolve(true); });
  });
}
