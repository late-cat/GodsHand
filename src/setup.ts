import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { copyExtension, extensionFolder, type ExtensionCopy } from "./extension-folder.js";

export interface ServerCommand { command: string; args: string[]; env?: Record<string, string> }
interface Editor {
  id: string;
  name: string;
  /** Present when the editor appears to be installed. */
  detect: string;
  file: string;
  key: "mcpServers" | "servers";
  /** Folder where the editor looks for skills, which it offers as /name. */
  skills?: string;
}

/** How an editor should start a copy installed through npx, whose own files sit in a cache that gets cleared. */
export function npxCommand(os = platform(), node = process.execPath): ServerCommand {
  if (os === "win32") return { command: "cmd", args: ["/c", "npx", "-y", "godshand"] };
  // Editors opened from the Dock do not see the terminal's PATH, so spell out where Node is.
  const directory = dirname(node);
  return { command: join(directory, "npx"), args: ["-y", "godshand"], env: { PATH: `${directory}:/usr/local/bin:/usr/bin:/bin` } };
}

/** The same skill without the parts only Claude Code understands. */
export function portableSkill(source: string): string {
  return source.replace(/^(argument-hint|allowed-tools): .*\n/gm, "")
    .replace("The user's request: $ARGUMENTS", "The user's request is what they wrote after /gh, or in the message that mentions God's Hand.")
    .replace("tell the user to run `/mcp`", "tell the user to check the editor's list of MCP servers and restart the editor");
}

const fingerprint = (text: string): string => createHash("sha256").update(text).digest("hex");

export function installSkill(folder: string, source: string): void {
  const file = join(folder, "gh", "SKILL.md");
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file) && readFileSync(file, "utf8") !== source) copyFileSync(file, `${file}.before-gods-hand`);
  writeFileSync(file, source);
  writeFileSync(join(dirname(file), ".installed"), fingerprint(source));
}

/** npm updates this server by itself, so it brings the /gh copies along, except any the user has edited. */
export function refreshSkill(folder: string, source: string): boolean {
  const file = join(folder, "gh", "SKILL.md");
  try {
    const current = readFileSync(file, "utf8");
    if (current === source || readFileSync(join(dirname(file), ".installed"), "utf8") !== fingerprint(current)) return false;
    writeFileSync(file, source);
    writeFileSync(join(dirname(file), ".installed"), fingerprint(source));
    return true;
  } catch {
    return false;
  }
}

export function refreshSkills(skillDirectory: string, home = homedir()): void {
  let skill: string;
  try { skill = readFileSync(join(skillDirectory, "gh", "SKILL.md"), "utf8"); } catch { return; }
  refreshSkill(join(home, ".claude", "skills"), skill);
  for (const { skills } of editors(home)) if (skills) refreshSkill(skills, portableSkill(skill));
}

export function editors(home = homedir(), os = platform(), appData = process.env.APPDATA): Editor[] {
  const support = os === "darwin" ? join(home, "Library", "Application Support") : os === "win32" ? appData ?? join(home, "AppData", "Roaming") : join(home, ".config");
  return [
    { id: "vscode", name: "VS Code", detect: join(support, "Code", "User"), file: join(support, "Code", "User", "mcp.json"), key: "servers" },
    { id: "antigravity", name: "Antigravity", detect: join(home, ".gemini", "antigravity"), file: join(home, ".gemini", "config", "mcp_config.json"), key: "mcpServers", skills: join(home, ".gemini", "config", "skills") },
    { id: "cursor", name: "Cursor", detect: join(home, ".cursor"), file: join(home, ".cursor", "mcp.json"), key: "mcpServers" },
    { id: "windsurf", name: "Windsurf", detect: join(home, ".codeium", "windsurf"), file: join(home, ".codeium", "windsurf", "mcp_config.json"), key: "mcpServers" },
    { id: "gemini", name: "Gemini CLI", detect: join(home, ".gemini", "settings.json"), file: join(home, ".gemini", "settings.json"), key: "mcpServers" },
    { id: "claude-desktop", name: "Claude Desktop", detect: join(support, "Claude"), file: join(support, "Claude", "claude_desktop_config.json"), key: "mcpServers" },
  ];
}

/** Adds the server to one config file, leaving everything else in it alone. */
export function addToConfig(file: string, key: Editor["key"], server: ServerCommand): "added" | "unchanged" {
  let config: Record<string, unknown> = {};
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (existing.trim()) {
    // Refuse rather than rewrite: parsing leniently would drop the user's comments.
    const parsed: unknown = JSON.parse(existing);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not a JSON object");
    config = parsed as Record<string, unknown>;
  }
  const servers = (config[key] ?? {}) as Record<string, unknown>;
  const entry = { ...(key === "servers" ? { type: "stdio" } : {}), ...server };
  if (JSON.stringify(servers["gods-hand"]) === JSON.stringify(entry)) return "unchanged";
  mkdirSync(dirname(file), { recursive: true });
  if (existing) copyFileSync(file, `${file}.before-gods-hand`);
  writeFileSync(file, `${JSON.stringify({ ...config, [key]: { ...servers, "gods-hand": entry } }, null, 2)}\n`);
  return "added";
}

export async function setup(only: string | undefined, server: ServerCommand, skillDirectory: string, extensionSource: string): Promise<void> {
  const known = [...editors().map(({ id }) => id), "claude-code"];
  if (only && !known.includes(only)) throw new Error(`Unknown editor "${only}". Choose one of: ${known.join(", ")}`);
  const skill = readFileSync(join(skillDirectory, "gh", "SKILL.md"), "utf8");
  let configured = 0;
  for (const editor of editors()) {
    if (only ? only !== editor.id : !existsSync(editor.detect)) continue;
    try {
      const result = addToConfig(editor.file, editor.key, server);
      if (editor.skills) installSkill(editor.skills, portableSkill(skill));
      console.log(`✓ ${editor.name}: ${result === "added" ? "connected" : "already connected"}${editor.skills ? ", /gh installed" : ""}`);
      configured += 1;
    } catch (error) {
      console.log(`✗ ${editor.name}: could not edit ${editor.file} (${(error as Error).message}). Add this under "${editor.key}":\n  "gods-hand": ${JSON.stringify(server)}`);
    }
  }
  if (!only || only === "claude-code") {
    const run = promisify(execFile);
    const shell = platform() === "win32";
    if (await run("claude", ["--version"], { shell }).then(() => true, () => false)) {
      const exists = await run("claude", ["mcp", "get", "gods-hand"], { shell }).then(() => true, () => false);
      if (!exists) await run("claude", ["mcp", "add", "gods-hand", "--scope", "user", "--", server.command, ...server.args], { shell });
      installSkill(join(homedir(), ".claude", "skills"), skill);
      console.log(`✓ Claude Code: ${exists ? "already connected" : "connected"}, /gh installed`);
      configured += 1;
    }
  }
  const folder = extensionFolder();
  let extension: ExtensionCopy | undefined;
  try { extension = copyExtension(extensionSource, folder); }
  catch (error) { console.log(`✗ Chrome extension: could not write ${folder} (${(error as Error).message})`); }
  if (extension === "not ours") console.log(`✗ Chrome extension: ${folder} is already used for something else. Rename it and run setup again`);
  else if (extension) console.log(`✓ Chrome extension: ${extension === "installed" ? "ready to load" : extension === "updated" ? "updated" : "up to date"}`);
  if (configured === 0) console.log(`No supported editor found. Add this MCP server by hand: ${JSON.stringify({ "gods-hand": server })}`);
  console.log(`
Next:
  1. If Gods Hand is not in Chrome yet, add it once:
     open chrome://extensions, switch on Developer mode (top right), click "Load unpacked" and choose
     ${folder}
  2. Turn it on, on the page that opens. It stays on, and updates itself.
  3. Quit your editor completely and open it again.
  4. Ask your editor: Use Gods Hand to open Hacker News and tell me the top three stories`);
}
