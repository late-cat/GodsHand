import { execFile, spawn } from "node:child_process";
import { platform } from "node:os";
import { frontApp, returnTo } from "./front.js";

const run = (command: string, args: string[]): Promise<string | undefined> =>
  new Promise((resolve) => execFile(command, args, { timeout: 5_000, windowsHide: true }, (error, stdout) => resolve(error ? undefined : String(stdout))));

export async function chromeIsRunning(os = platform()): Promise<boolean> {
  if (os === "win32") return /chrome\.exe/i.test(await run("tasklist", ["/FI", "IMAGENAME eq chrome.exe", "/NH"]) ?? "");
  for (const name of os === "darwin" ? ["Google Chrome"] : ["chrome", "google-chrome"]) if ((await run("pgrep", ["-x", name]))?.trim()) return true;
  return false;
}

let lastOpened = 0;
/** How to start Chrome on a Mac. -g keeps it behind the app the user is in, such as a film. */
export const MAC_OPEN = ["-g", "-a", "Google Chrome"];

/** Starts Chrome for a request that cannot reach the extension, without taking over the screen. True if that was worth trying. */
export async function openChrome(): Promise<boolean> {
  const os = platform();
  // On a Mac, Chrome keeps running after its last window closes, but its extensions stop.
  // Opening it again brings back a window, and changes nothing if it has one already.
  if (Date.now() - lastOpened < 60_000 || (os !== "darwin" && await chromeIsRunning())) return false;
  lastOpened = Date.now();
  if (os === "darwin") {
    const user = await frontApp();
    const opened = await run("open", MAC_OPEN) !== undefined;
    void returnTo(user);
    return opened;
  }
  if (os === "win32") return await run("cmd", ["/c", "start", "", "chrome"]) !== undefined;
  return new Promise((resolve) => {
    const child = spawn("google-chrome", [], { detached: true, stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("spawn", () => { child.unref(); resolve(true); });
  });
}
