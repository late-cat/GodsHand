import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseKeys, type ModifierName } from "./input/computer.js";
import { normalizeInputKey } from "./input/events.js";

const run = promisify(execFile);
export const mediaKeys = ["play_pause", "next_track", "previous_track", "volume_up", "volume_down", "mute", "brightness_up", "brightness_down"] as const;
export type MediaKey = (typeof mediaKeys)[number];
export interface KeyboardRequest { keys?: string | undefined; type?: string | undefined; media?: MediaKey | undefined; app?: string | undefined }
export interface Command { file: string; args: string[]; env?: Record<string, string> }

const printable = (key: string): boolean => Array.from(key).length === 1 && key !== " ";

const MAC_MEDIA: Record<MediaKey, number> = { volume_up: 0, volume_down: 1, brightness_up: 2, brightness_down: 3, mute: 7, play_pause: 16, next_track: 17, previous_track: 18 };
const MAC_MODIFIER: Record<ModifierName, string> = { Meta: "command down", Control: "control down", Alt: "option down", Shift: "shift down" };

export function macCommands(request: KeyboardRequest): Command[] {
  const commands: Command[] = [];
  // Text always travels as an argument, never as script source.
  const script = (lines: string[], ...values: string[]): Command => ({ file: "osascript", args: [...["on run argv", ...lines, "end run"].flatMap((line) => ["-e", line]), ...values] });
  if (request.app) commands.push({ file: "open", args: ["-a", request.app] });
  if (request.keys) {
    for (const { key, modifiers } of parseKeys(request.keys)) {
      const using = modifiers.length ? ` using {${modifiers.map((name) => MAC_MODIFIER[name]).join(", ")}}` : "";
      commands.push(printable(key)
        ? script([`tell application "System Events" to keystroke (item 1 of argv)${using}`], key)
        : script([`tell application "System Events" to key code ${normalizeInputKey(key, undefined, true).nativeVirtualKeyCode}${using}`]));
    }
  }
  if (request.type) commands.push(script(['tell application "System Events" to keystroke (item 1 of argv)'], request.type));
  if (request.media) {
    // Media keys are hardware events with no key code, so they are posted directly.
    const post = `ObjC.import("AppKit"); ObjC.import("CoreGraphics");
for (const state of [10, 11]) {
  const event = $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(14, $.NSMakePoint(0, 0), state << 8, 0, 0, $(), 8, (${MAC_MEDIA[request.media]} << 16) | (state << 8), -1);
  $.CGEventPost(0, event.CGEvent);
}`;
    commands.push({ file: "osascript", args: ["-l", "JavaScript", "-e", post] });
  }
  return commands;
}

const WINDOWS_MODIFIER: Record<ModifierName, number> = { Meta: 0x5b, Control: 0x11, Alt: 0x12, Shift: 0x10 };
const WINDOWS_MEDIA: Partial<Record<MediaKey, number>> = { play_pause: 0xb3, next_track: 0xb0, previous_track: 0xb1, volume_up: 0xaf, volume_down: 0xae, mute: 0xad };

export function windowsCommands(request: KeyboardRequest): Command[] {
  const commands: Command[] = [];
  const powershell = (script: string, env: Record<string, string> = {}): Command => ({ file: "powershell", args: ["-NoProfile", "-STA", "-Command", script], env });
  const native = `Add-Type -Name K -Namespace G -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);';`;
  // Arrow, navigation and Windows keys need the "extended" flag or Shift shortcuts misbehave.
  const flag = (vk: number): number => (vk >= 0x21 && vk <= 0x2e) || vk === 0x5b || vk >= 0xa6 ? 1 : 0;
  const press = (codes: number[]): string => [...codes.map((vk) => `[G.K]::keybd_event(${vk},0,${flag(vk)},[UIntPtr]::Zero)`), ...[...codes].reverse().map((vk) => `[G.K]::keybd_event(${vk},0,${flag(vk) | 2},[UIntPtr]::Zero)`)].join(";");
  if (request.app) commands.push(powershell("Start-Process -FilePath $env:GH_TEXT; Start-Sleep -Milliseconds 800", { GH_TEXT: request.app }));
  if (request.keys) {
    const chords = parseKeys(request.keys).map(({ key, modifiers }) => {
      const normal = normalizeInputKey(key);
      if (!normal.windowsVirtualKeyCode) throw Object.assign(new Error(`"${key}" is not on the keyboard; use type instead`), { code: "INVALID_INPUT" });
      const held = new Set(modifiers);
      if (normal.implicitModifiers & 8) held.add("Shift");
      return press([...[...held].map((name) => WINDOWS_MODIFIER[name]), normal.windowsVirtualKeyCode]);
    });
    commands.push(powershell(`${native}${chords.join(";Start-Sleep -Milliseconds 40;")}`));
  }
  if (request.type) commands.push(powershell("Add-Type -AssemblyName System.Windows.Forms;[System.Windows.Forms.SendKeys]::SendWait(($env:GH_TEXT -replace '([+^%~(){}\\[\\]])','{$1}' -replace \"`r?`n\",'{ENTER}'))", { GH_TEXT: request.type }));
  if (request.media) {
    const vk = WINDOWS_MEDIA[request.media];
    const step = request.media === "brightness_up" ? "+10" : "-10";
    commands.push(vk !== undefined ? powershell(`${native}${press([vk])}`)
      : powershell(`$b=(Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness).CurrentBrightness;$n=[Math]::Max(0,[Math]::Min(100,$b${step}));Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods|Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{Timeout=1;Brightness=$n}`));
  }
  return commands;
}

const LINUX_MEDIA: Record<MediaKey, string> = { play_pause: "XF86AudioPlay", next_track: "XF86AudioNext", previous_track: "XF86AudioPrev", volume_up: "XF86AudioRaiseVolume", volume_down: "XF86AudioLowerVolume", mute: "XF86AudioMute", brightness_up: "XF86MonBrightnessUp", brightness_down: "XF86MonBrightnessDown" };
const LINUX_KEY: Record<string, string> = { Control: "ctrl", Meta: "super", Alt: "alt", Shift: "shift", Enter: "Return", " ": "space", Backspace: "BackSpace", PageUp: "Prior", PageDown: "Next", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right" };
export function linuxCommands(request: KeyboardRequest): Command[] {
  const key = (name: string): string => LINUX_KEY[name] ?? (printable(name) && !/[a-z0-9]/i.test(name) ? `U${name.codePointAt(0)!.toString(16)}` : name);
  return [
    ...(request.app ? [{ file: "gtk-launch", args: ["--", request.app] }] : []),
    ...(request.keys ? [{ file: "xdotool", args: ["key", "--clearmodifiers", ...parseKeys(request.keys).map((press) => [...press.modifiers, press.key].map(key).join("+"))] }] : []),
    ...(request.type ? [{ file: "xdotool", args: ["type", "--clearmodifiers", "--", request.type] }] : []),
    ...(request.media ? [{ file: "xdotool", args: ["key", LINUX_MEDIA[request.media]] }] : []),
  ];
}

export async function pressKeyboard(request: KeyboardRequest): Promise<Record<string, unknown>> {
  if (!request.keys && !request.type && !request.media && !request.app) throw Object.assign(new Error("Provide keys, type, media or app"), { code: "INVALID_INPUT" });
  const mac = process.platform === "darwin";
  const commands = mac ? macCommands(request) : process.platform === "win32" ? windowsCommands(request) : linuxCommands(request);
  for (const [index, { file, args, env }] of commands.entries()) {
    try { await run(file, args, { timeout: 20_000, env: { ...process.env, ...env }, windowsHide: true }); }
    catch (error) {
      const details = `${(error as { stderr?: string }).stderr ?? ""} ${(error as Error).message}`;
      if (mac && /not allowed|1002|assistive/i.test(details)) throw Object.assign(new Error("macOS is blocking this. Ask the user to open System Settings > Privacy & Security > Accessibility and allow the app their editor runs in, then try again"), { code: "ACCESSIBILITY_REQUIRED" });
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw Object.assign(new Error(`${file} is not installed on this computer`), { code: "NOT_AVAILABLE" });
      throw Object.assign(new Error(request.app && index === 0 ? `Could not open "${request.app}"` : "The keys could not be sent"), { code: "KEYBOARD_FAILED" });
    }
    if (request.app && index === 0) await new Promise((resolve) => setTimeout(resolve, 600));
  }
  return { status: "ok" };
}
