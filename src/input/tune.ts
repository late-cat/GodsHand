export interface Strike { at: number; hold: number; midi: number }

export const MAX_TUNE_MS = 80_000;
const MAX_STRIKES = 600;
const STEPS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "INVALID_INPUT", inputMayHaveBeenDispatched: false });
}

export const pitchName = (midi: number): string => `${NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;

/** "C4" is 60. Accepts C#4, Db4, C♯4 and Cs4. */
export function pitchNumber(name: string): number | undefined {
  const match = /^([A-Ga-g])(##|bb|#|♯|s|b|♭)?(-?\d)$/.exec(name.trim());
  if (!match) return undefined;
  const bend = { "#": 1, "♯": 1, s: 1, "##": 2, b: -1, "♭": -1, bb: -2 }[match[2] ?? ""] ?? 0;
  const midi = 12 * (Number(match[3]) + 1) + STEPS[match[1]!.toUpperCase()]! + bend;
  return midi >= 0 && midi <= 127 ? midi : undefined;
}

function beatsOf(text: string | undefined, token: string): number {
  if (text === undefined) return 1;
  const [top, bottom] = text.split("/").map(Number);
  const beats = bottom === undefined ? top! : top! / bottom;
  return Number.isFinite(beats) && beats > 0 && beats <= 32 ? beats : invalid(`"${token}" has an unreadable length. Write beats after a colon, e.g. C4:2 or C4:0.5`);
}

/** Reads one voice, e.g. `E5 D#5:0.5 [C4 E4 G4]:2 -:1`. */
function parseVoice(text: string, beatMs: number): Strike[] {
  const strikes: Strike[] = [];
  let at = 0;
  for (const token of text.replace(/[|,;]/g, " ").match(/\[[^\]]*\](?::[\d./]+)?|\S+/g) ?? []) {
    const match = /^(?:\[([^\]]*)\]|([^:]+))(?::([\d./]+))?$/.exec(token) ?? invalid(`"${token}" is not a note. Write notes such as C4, F#5:0.5, [C4 E4 G4]:2, and - for a rest`);
    const beats = beatsOf(match[3], token);
    const names = (match[1] ?? match[2]!).split(/[\s+]+/).filter(Boolean);
    if (!(names.length === 1 && /^(-|_|r|rest)$/i.test(names[0]!))) {
      for (const name of names) {
        const midi = pitchNumber(name) ?? invalid(`"${name}" is not a note. Include the octave, such as C4 (middle C), F#5 or Bb3`);
        strikes.push({ at, hold: beats * beatMs * 0.92, midi });
      }
    }
    at += beats * beatMs;
  }
  return strikes;
}

export function parseTune(voices: string[], bpm: number): Strike[] {
  const strikes = voices.flatMap((voice) => parseVoice(voice, 60_000 / bpm)).sort((a, b) => a.at - b.at || a.midi - b.midi);
  if (strikes.length === 0) invalid("The tune has no notes");
  if (strikes.length > MAX_STRIKES) invalid(`The tune has ${strikes.length} notes; play at most ${MAX_STRIKES} in one call`);
  const length = Math.max(...strikes.map(({ at, hold }) => at + hold));
  if (length > MAX_TUNE_MS) invalid(`The tune lasts ${Math.round(length / 1_000)}s; play at most ${MAX_TUNE_MS / 1_000}s in one call`);
  return strikes;
}

/** Moves the tune by whole octaves to where most of it fits, then folds stray notes inward. */
export function fitToKeys(strikes: Strike[], available: ReadonlySet<number>): { strikes: Strike[]; octaves: number; dropped: number } {
  let best = { octaves: 0, hits: -1 };
  for (const octaves of [0, 1, -1, 2, -2, 3, -3]) {
    const hits = strikes.filter(({ midi }) => available.has(midi + octaves * 12)).length;
    if (hits > best.hits) best = { octaves, hits };
  }
  let dropped = 0;
  const fitted = strikes.flatMap((strike) => {
    const wanted = strike.midi + best.octaves * 12;
    for (const shift of [0, 12, -12, 24, -24, 36, -36]) if (available.has(wanted + shift)) return [{ ...strike, midi: wanted + shift }];
    dropped += 1;
    return [];
  });
  return { strikes: fitted, octaves: best.octaves, dropped };
}

/** The set of keys held from each moment on. A repeated note is let go briefly so it sounds again. */
export function heldKeys(strikes: Strike[]): Array<{ at: number; held: number[] }> {
  const byKey = new Map<number, Strike[]>();
  for (const strike of strikes) byKey.set(strike.midi, [...byKey.get(strike.midi) ?? [], { ...strike }]);
  const changes: Array<{ at: number; midi: number; down: boolean }> = [];
  for (const [midi, list] of byKey) {
    list.sort((a, b) => a.at - b.at);
    const merged = list.filter((strike, index) => index === 0 || strike.at - list[index - 1]!.at > 45);
    merged.forEach((strike, index) => {
      const next = merged[index + 1]?.at ?? Infinity;
      changes.push({ at: strike.at, midi, down: true }, { at: Math.max(strike.at + 20, Math.min(strike.at + strike.hold, next - 30)), midi, down: false });
    });
  }
  changes.sort((a, b) => a.at - b.at || Number(a.down) - Number(b.down));
  const held = new Set<number>();
  const frames: Array<{ at: number; held: number[] }> = [];
  for (const { at, midi, down } of changes) {
    if (down) held.add(midi); else held.delete(midi);
    const last = frames.at(-1);
    if (last && at - last.at < 1) last.held = [...held]; else frames.push({ at, held: [...held] });
  }
  return frames;
}
