import { z } from "zod";
import { MAX_INPUT_EVENTS, MAX_INPUT_HOLD_MS, MAX_SEQUENCE_MS, normalizeInputKey, type InputEvent, type InputMouseButton } from "./events.js";

export const computerActions = [
  "screenshot", "zoom", "left_click", "right_click", "middle_click", "double_click", "triple_click",
  "mouse_move", "left_click_drag", "left_mouse_down", "left_mouse_up", "scroll", "type", "key", "hold_key",
  "fill", "select", "play", "wait", "cursor_position", "navigate", "go_back", "go_forward", "open_tab", "close_tab", "accept_dialog", "dismiss_dialog",
] as const;
export type ComputerAction = (typeof computerActions)[number];

const point = z.array(z.number().finite().min(0).max(32_768)).length(2);
export const computerSchema = z.object({
  tabId: z.number().int().positive().max(2_147_483_647).optional(),
  action: z.enum(computerActions),
  coordinate: point.optional().describe("[x, y] in pixels of the latest screenshot"),
  target: z.string().min(1).max(256).optional().describe("Instead of coordinate: the visible name of a button, link or field, e.g. \"Save order\""),
  within: z.string().min(1).max(200).optional().describe("With target, when several things share a name: words that appear next to the right one, e.g. target \"Play\" within \"Sorry\""),
  ref: z.string().min(1).max(140).optional().describe("Instead of coordinate: a ref from page_read"),
  start_coordinate: point.optional().describe("[x, y] where left_click_drag starts"),
  region: z.array(z.number().finite().min(0).max(32_768)).length(4).optional().describe("[x0, y0, x1, y1] to enlarge with zoom"),
  text: z.string().max(20_000).optional().describe("Text for type; the new value for fill; the option for select; keys for key/hold_key, e.g. \"cmd+a\" or \"Tab Tab Enter\"; held modifiers for clicks and scroll, e.g. \"shift\"; reply for accept_dialog; for wait, the words to wait for"),
  gone: z.boolean().optional().describe("With wait and text: true waits until the words are gone, e.g. \"Loading\""),
  scroll_direction: z.enum(["up", "down", "left", "right"]).optional(),
  scroll_amount: z.number().int().min(1).max(50).optional().describe("Wheel ticks, default 3; about 8 is one screen"),
  duration: z.number().min(0).max(50).optional().describe("Seconds, for wait and hold_key (hold_key at most 10). With something to wait for it is the limit, default 20"),
  url: z.string().max(2_048).optional().describe("For navigate and open_tab; for wait, a part of the address to wait for"),
  notes: z.array(z.object({
    at: z.number().int().min(0).max(MAX_SEQUENCE_MS).describe("Start, in ms from the beginning"),
    hold: z.number().int().min(10).max(MAX_INPUT_HOLD_MS).optional().describe("ms held, default 150"),
    key: z.string().min(1).max(64).optional(),
    coordinate: point.optional(),
  }).strict()).min(1).max(MAX_INPUT_EVENTS / 2).optional().describe("For play: keys or on-screen points pressed on an exact timeline; equal `at` values make a chord"),
  screenshot: z.boolean().optional().describe("Return a screenshot after the action. Defaults to true for clicks, drag, scroll, type and navigation"),
}).strict();
export type ComputerRequest = z.infer<typeof computerSchema>;

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "INVALID_INPUT", inputMayHaveBeenDispatched: false });
}

// Spellings models use for computer control (xdotool style) that differ from browser key names.
const spellings: Record<string, string> = {
  ctrl: "Control", control: "Control", control_l: "Control", control_r: "Control", shift: "Shift", shift_l: "Shift", shift_r: "Shift",
  alt: "Alt", alt_l: "Alt", option: "Alt", opt: "Alt", cmd: "Meta", command: "Meta", super: "Meta", super_l: "Meta", win: "Meta", windows: "Meta", meta: "Meta",
  return: "Enter", enter: "Enter", kp_enter: "Enter", esc: "Escape", escape: "Escape", tab: "Tab", space: " ", backspace: "Backspace", back_space: "Backspace",
  delete: "Delete", del: "Delete", insert: "Insert", home: "Home", end: "End", page_up: "PageUp", pageup: "PageUp", prior: "PageUp",
  page_down: "PageDown", pagedown: "PageDown", next: "PageDown", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
  arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft", arrowright: "ArrowRight", caps_lock: "CapsLock", capslock: "CapsLock", menu: "ContextMenu",
  minus: "-", plus: "+", equal: "=", comma: ",", period: ".", slash: "/", semicolon: ";",
};
const modifierNames = new Set(["Control", "Shift", "Alt", "Meta"]);
export type ModifierName = "Alt" | "Control" | "Meta" | "Shift";

function keyName(raw: string): string {
  if (Array.from(raw).length === 1) return raw;
  const known = spellings[raw.toLowerCase()];
  if (known) return known;
  if (/^f([1-9]|1\d|2[0-4])$/i.test(raw)) return raw.toUpperCase();
  return invalid(`Unknown key "${raw}". Use names such as Enter, Tab, ArrowLeft, F5 or a single character, joined with + for shortcuts`);
}

/** "cmd+shift+p" → one press; "q w e" → three. */
export function parseKeys(text: string): Array<{ key: string; modifiers: ModifierName[] }> {
  if (text === " ") return [{ key: " ", modifiers: [] }];
  const presses = text.trim().split(/\s+/).filter(Boolean).map((chord) => {
    const parts = chord.length > 1 ? chord.replace(/\+\+$/, "+plus").split("+") : [chord];
    const names = parts.map((part) => (part === "" ? invalid(`Malformed shortcut "${chord}"`) : keyName(part)));
    const key = names.pop()!;
    const modifiers = names.map((name) => (modifierNames.has(name) ? name as ModifierName : invalid(`"${name}" cannot be held as a modifier in "${chord}"`)));
    return { key: modifiers.length > 0 && /^[A-Z]$/.test(key) ? key.toLowerCase() : key, modifiers: [...new Set(modifiers)] };
  });
  return presses.length > 0 && presses.length <= 100 ? presses : invalid("Provide between 1 and 100 keys");
}

export function parseModifiers(text: string | undefined): ModifierName[] {
  if (!text?.trim()) return [];
  return [...new Set(text.trim().split(/[\s+]+/).map((part) => {
    const name = keyName(part);
    return modifierNames.has(name) ? name as ModifierName : invalid(`"${part}" is not a modifier key`);
  }))];
}

/** Turns notes into ordered press/release events; a repeated note is released before it is struck again. */
export function notesToEvents(notes: NonNullable<ComputerRequest["notes"]>, toPage: (coordinate: number[]) => { x: number; y: number }): InputEvent[] {
  const strikes = [...notes].sort((a, b) => a.at - b.at).map((note) => {
    if ((note.key === undefined) === (note.coordinate === undefined)) invalid("Each note needs either key or coordinate");
    const key = note.key === undefined ? undefined : keyName(note.key);
    // One mouse cannot press two places, so every on-screen note shares an identity.
    const identity = key === undefined ? "mouse" : normalizeInputKey(key).code === "Unidentified" ? key : normalizeInputKey(key).code;
    return { at: note.at, end: Math.min(note.at + (note.hold ?? 150), MAX_SEQUENCE_MS), key, identity, at2: note.coordinate };
  });
  strikes.forEach((strike, index) => {
    const again = strikes.slice(index + 1).find((later) => later.identity === strike.identity);
    if (!again) return;
    if (again.at - strike.at < 20) invalid(strike.identity === "mouse" ? "On-screen notes cannot overlap; use keyboard keys for chords" : `Key "${strike.key}" is struck twice within 20ms`);
    strike.end = Math.min(strike.end, again.at - 10);
  });
  const events: Array<{ order: number; event: InputEvent }> = [];
  for (const strike of strikes) {
    if (strike.key !== undefined) {
      events.push({ order: 1, event: { type: "keyDown", atMs: strike.at, key: strike.key } }, { order: 0, event: { type: "keyUp", atMs: strike.end, key: strike.key } });
    } else {
      const button: InputMouseButton = "left";
      const target = toPage(strike.at2!);
      events.push({ order: 1, event: { type: "mouseDown", atMs: strike.at, ...target, button } }, { order: 0, event: { type: "mouseUp", atMs: strike.end, ...target, button } });
    }
  }
  return events.sort((a, b) => a.event.atMs - b.event.atMs || a.order - b.order).map(({ event }) => event);
}
