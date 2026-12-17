import { execFile } from "node:child_process";
import { platform } from "node:os";

/** Words always travel as arguments or environment values, never as script source. */
export function notifyCommand(title: string, message: string, os = platform()): { file: string; args: string[]; env?: Record<string, string> } {
  if (os === "darwin") return { file: "osascript", args: ["-e", "on run argv", "-e", 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', "-e", "end run", title, message] };
  if (os === "win32") return { file: "powershell", args: ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(10000,$env:GH_TITLE,$env:GH_TEXT,'Info'); Start-Sleep 10; $n.Dispose()"], env: { GH_TITLE: title, GH_TEXT: message } };
  return { file: "notify-send", args: ["--", title, message] };
}

export function notify(title: string, message: string): Promise<boolean> {
  if (process.env.GODS_HAND_NOTIFY === "0") return Promise.resolve(false);
  const { file, args, env } = notifyCommand(title.slice(0, 100), message.slice(0, 300));
  return new Promise((resolve) => execFile(file, args, { timeout: 15_000, windowsHide: true, env: { ...process.env, ...env } }, (error) => resolve(error === null)));
}
