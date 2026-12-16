import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
export interface VolumeRequest { level?: number | undefined; muted?: boolean | undefined }
export interface VolumeState { level?: number; muted?: boolean; note?: string }

async function mac({ level, muted }: VolumeRequest): Promise<VolumeState> {
  const changes = [...(level === undefined ? [] : [`output volume ${level}`]), ...(muted === undefined ? [] : [`output muted ${muted}`])];
  const script = [...changes.map((change) => `set volume ${change}`), "set now to get volume settings", "return (output volume of now as text) & \",\" & (output muted of now as text)"];
  const { stdout } = await run("osascript", script.flatMap((line) => ["-e", line]), { timeout: 5_000 });
  const [current, silent] = stdout.trim().split(",");
  // HDMI and some USB outputs have no software volume.
  return Number.isFinite(Number(current)) ? { level: Number(current), muted: silent === "true" } : { note: "This audio output has no adjustable volume" };
}

async function windows({ level, muted }: VolumeRequest): Promise<VolumeState> {
  // Media keys move the volume two points at a time; going to zero first makes the level exact.
  const presses = [...(level === undefined ? [] : [`1..50|%{$s.SendKeys([char]174)}`, ...(level >= 2 ? [`1..${Math.round(level / 2)}|%{$s.SendKeys([char]175)}`] : [])]), ...(muted === undefined ? [] : ["$s.SendKeys([char]173)"])];
  if (presses.length === 0) return { note: "Reading the volume is not supported on Windows" };
  await run("powershell", ["-NoProfile", "-Command", `$s=New-Object -ComObject WScript.Shell;${presses.join(";")}`], { timeout: 10_000 });
  return { ...(level === undefined ? {} : { level }), ...(muted === undefined ? {} : { note: "Mute was toggled; Windows does not report the resulting state" }) };
}

async function linux({ level, muted }: VolumeRequest): Promise<VolumeState> {
  if (level !== undefined) await run("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${level}%`], { timeout: 5_000 });
  if (muted !== undefined) await run("pactl", ["set-sink-mute", "@DEFAULT_SINK@", muted ? "1" : "0"], { timeout: 5_000 });
  const [volume, mute] = await Promise.all([run("pactl", ["get-sink-volume", "@DEFAULT_SINK@"], { timeout: 5_000 }), run("pactl", ["get-sink-mute", "@DEFAULT_SINK@"], { timeout: 5_000 })]);
  return { level: Number(/(\d+)%/.exec(volume.stdout)?.[1]), muted: /yes/.test(mute.stdout) };
}

export function systemVolume(request: VolumeRequest): Promise<VolumeState> {
  return process.platform === "darwin" ? mac(request) : process.platform === "win32" ? windows(request) : linux(request);
}
