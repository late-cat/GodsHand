import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { compareVersions } from "./bridge.js";

/** In plain sight, because the user picks it in Chrome's folder dialog once. */
export const extensionFolder = (home = homedir()): string => join(home, "gods-hand-extension");

function manifest(folder: string): { name?: string; version?: string } | undefined {
  try { return JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8")) as { name?: string; version?: string }; } catch { return undefined; }
}

export type ExtensionCopy = "installed" | "updated" | "current" | "not ours";

/**
 * Chrome updates only extensions from its store. One loaded from this folder is kept
 * up to date by the server instead: it puts the newer files here, and the extension
 * notices and reloads itself. Never goes back to an older version.
 */
export function copyExtension(source: string, folder = extensionFolder()): ExtensionCopy {
  const ours = manifest(source);
  if (!ours?.version) throw new Error(`No extension found in ${source}`);
  const there = manifest(folder);
  if (existsSync(folder)) {
    // Never write through a link, or into a folder that belongs to something else.
    if (lstatSync(folder).isSymbolicLink() || (there ? there.name !== ours.name : true)) return "not ours";
    if (compareVersions(ours.version, there!.version) <= 0) return "current";
  }
  mkdirSync(folder, { recursive: true });
  cpSync(source, folder, { recursive: true, filter: (path) => path !== join(source, "manifest.json") });
  // The version goes last, so the extension never reloads into half-copied files.
  const next = join(folder, "manifest.json.new");
  rmSync(next, { force: true });
  cpSync(join(source, "manifest.json"), next);
  renameSync(next, join(folder, "manifest.json"));
  return there ? "updated" : "installed";
}

/** At every start, for people who load the extension from the folder. */
export function refreshExtension(source: string, folder = extensionFolder()): void {
  if (!existsSync(folder)) return;
  try { copyExtension(source, folder); } catch { /* The installed version keeps working. */ }
}
