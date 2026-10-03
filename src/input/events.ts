import { z } from "zod";

export const MAX_INPUT_EVENTS = 128;
export const MAX_SEQUENCE_MS = 30_000;
export const MAX_INPUT_HOLD_MS = 10_000;
export const MAX_POINTER_COORDINATE = 32_768;

/** CDP's modifier bits: Alt=1, Control=2, Meta=4, Shift=8. */
export const modifierSchema = z.union([
  z.number().int().min(0).max(15),
  z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).refine(
    (values) => new Set(values).size === values.length,
    "Modifiers must be unique",
  ),
]);
export type InputModifiers = z.infer<typeof modifierSchema>;
export const mouseButtonSchema = z.enum(["left", "middle", "right", "back", "forward"]);
export type InputMouseButton = z.infer<typeof mouseButtonSchema>;

const modifierBits = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}
export function modifierMask(modifiers?: InputModifiers): number {
  if (modifiers === undefined) return 0;
  if (typeof modifiers === "number") return modifiers;
  return modifiers.reduce((mask, modifier) => mask | modifierBits[modifier], 0);
}

const aliases: Record<string, string> = {
  Esc: "Escape", Return: "Enter", Space: " ", Spacebar: " ", Ctrl: "Control",
  Cmd: "Meta", Command: "Meta", Option: "Alt", OS: "Meta", Del: "Delete",
  Left: "ArrowLeft", Right: "ArrowRight", Up: "ArrowUp", Down: "ArrowDown",
};
const namedKeys: Record<string, { code: string; vk: number }> = {
  Backspace: { code: "Backspace", vk: 8 }, Tab: { code: "Tab", vk: 9 },
  Enter: { code: "Enter", vk: 13 }, Shift: { code: "ShiftLeft", vk: 16 },
  Control: { code: "ControlLeft", vk: 17 }, Alt: { code: "AltLeft", vk: 18 },
  Pause: { code: "Pause", vk: 19 }, CapsLock: { code: "CapsLock", vk: 20 },
  Escape: { code: "Escape", vk: 27 }, PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 }, End: { code: "End", vk: 35 },
  Home: { code: "Home", vk: 36 }, ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowUp: { code: "ArrowUp", vk: 38 }, ArrowRight: { code: "ArrowRight", vk: 39 },
  ArrowDown: { code: "ArrowDown", vk: 40 }, PrintScreen: { code: "PrintScreen", vk: 44 },
  Insert: { code: "Insert", vk: 45 }, Delete: { code: "Delete", vk: 46 },
  Meta: { code: "MetaLeft", vk: 91 }, ContextMenu: { code: "ContextMenu", vk: 93 },
  NumLock: { code: "NumLock", vk: 144 }, ScrollLock: { code: "ScrollLock", vk: 145 },
};
const punctuation: Record<string, { code: string; vk: number; shifted?: boolean }> = {};
for (const [plain, shifted, code, vk] of [
  ["-", "_", "Minus", 189], ["=", "+", "Equal", 187], ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221], ["\\", "|", "Backslash", 220], [";", ":", "Semicolon", 186],
  ["'", "\"", "Quote", 222], ["`", "~", "Backquote", 192], [",", "<", "Comma", 188],
  [".", ">", "Period", 190], ["/", "?", "Slash", 191],
] as const) {
  punctuation[plain] = { code, vk };
  punctuation[shifted] = { code, vk, shifted: true };
}
for (const [index, value] of Array.from(")!@#$%^&*(").entries()) {
  punctuation[value] = { code: `Digit${index}`, vk: 48 + index, shifted: true };
}

// Native macOS virtual key codes for the standard physical keyboard positions.
const macCodes: Record<string, number> = {
  KeyA: 0, KeyS: 1, KeyD: 2, KeyF: 3, KeyH: 4, KeyG: 5, KeyZ: 6, KeyX: 7,
  KeyC: 8, KeyV: 9, KeyB: 11, KeyQ: 12, KeyW: 13, KeyE: 14, KeyR: 15,
  KeyY: 16, KeyT: 17, Digit1: 18, Digit2: 19, Digit3: 20, Digit4: 21, Digit6: 22,
  Digit5: 23, Equal: 24, Digit9: 25, Digit7: 26, Minus: 27, Digit8: 28, Digit0: 29,
  BracketRight: 30, KeyO: 31, KeyU: 32, BracketLeft: 33, KeyI: 34, KeyP: 35,
  Enter: 36, KeyL: 37, KeyJ: 38, Quote: 39, KeyK: 40, Semicolon: 41, Backslash: 42,
  Comma: 43, Slash: 44, KeyN: 45, KeyM: 46, Period: 47, Tab: 48, Space: 49,
  Backquote: 50, Backspace: 51, Escape: 53, MetaRight: 54, MetaLeft: 55,
  ShiftLeft: 56, CapsLock: 57, AltLeft: 58, ControlLeft: 59, ShiftRight: 60,
  AltRight: 61, ControlRight: 62, NumpadDecimal: 65, NumpadMultiply: 67,
  NumpadAdd: 69, NumLock: 71, NumpadDivide: 75, NumpadEnter: 76,
  NumpadSubtract: 78, NumpadEqual: 81, Numpad0: 82, Numpad1: 83, Numpad2: 84,
  Numpad3: 85, Numpad4: 86, Numpad5: 87, Numpad6: 88, Numpad7: 89,
  Numpad8: 91, Numpad9: 92, F5: 96, F6: 97, F7: 98, F3: 99, F8: 100,
  F9: 101, F11: 103, F13: 105, F16: 106, F14: 107, F10: 109, F12: 111,
  F15: 113, F17: 64, F18: 79, F19: 80, F20: 90, Insert: 114, Home: 115, PageUp: 116, Delete: 117, F4: 118,
  End: 119, F2: 120, PageDown: 121, F1: 122, ArrowLeft: 123,
  ArrowRight: 124, ArrowDown: 125, ArrowUp: 126,
};
const linuxCodes: Record<string, number> = {
  Escape: 9, Digit1: 10, Digit2: 11, Digit3: 12, Digit4: 13, Digit5: 14,
  Digit6: 15, Digit7: 16, Digit8: 17, Digit9: 18, Digit0: 19, Minus: 20,
  Equal: 21, Backspace: 22, Tab: 23, KeyQ: 24, KeyW: 25, KeyE: 26,
  KeyR: 27, KeyT: 28, KeyY: 29, KeyU: 30, KeyI: 31, KeyO: 32,
  KeyP: 33, BracketLeft: 34, BracketRight: 35, Enter: 36, ControlLeft: 37,
  KeyA: 38, KeyS: 39, KeyD: 40, KeyF: 41, KeyG: 42, KeyH: 43,
  KeyJ: 44, KeyK: 45, KeyL: 46, Semicolon: 47, Quote: 48, Backquote: 49,
  ShiftLeft: 50, Backslash: 51, KeyZ: 52, KeyX: 53, KeyC: 54, KeyV: 55,
  KeyB: 56, KeyN: 57, KeyM: 58, Comma: 59, Period: 60, Slash: 61,
  ShiftRight: 62, NumpadMultiply: 63, AltLeft: 64, Space: 65, CapsLock: 66,
  NumLock: 77, ScrollLock: 78, Numpad7: 79, Numpad8: 80, Numpad9: 81,
  NumpadSubtract: 82, Numpad4: 83, Numpad5: 84, Numpad6: 85, NumpadAdd: 86,
  Numpad1: 87, Numpad2: 88, Numpad3: 89, Numpad0: 90, NumpadDecimal: 91,
  F11: 95, F12: 96, NumpadEnter: 104, ControlRight: 105, NumpadDivide: 106,
  PrintScreen: 107, AltRight: 108, Home: 110, ArrowUp: 111, PageUp: 112,
  ArrowLeft: 113, ArrowRight: 114, End: 115, ArrowDown: 116, PageDown: 117,
  Insert: 118, Delete: 119, Pause: 127, MetaLeft: 133, MetaRight: 134, ContextMenu: 135,
};
for (let index = 1; index <= 10; index += 1) linuxCodes[`F${index}`] = 66 + index;
for (let index = 13; index <= 24; index += 1) linuxCodes[`F${index}`] = 178 + index;

const codePattern = /^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-9]|2[0-4])|(?:Shift|Control|Alt|Meta)(?:Left|Right)|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter|Equal)|Backspace|Tab|Enter|Pause|CapsLock|Escape|Space|PageUp|PageDown|End|Home|Arrow(?:Left|Up|Right|Down)|PrintScreen|Insert|Delete|ContextMenu|NumLock|ScrollLock|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash|Unidentified)$/;
const keySchema = z.string().min(1).max(64).refine((value) => {
  const key = own(aliases, value) ?? value;
  return own(namedKeys, key) !== undefined || /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key)
    || (Array.from(key).length === 1 && !/[\u0000-\u001f\u007f]/.test(key));
}, "Use one printable character or a supported keyboard key");
const codeSchema = z.string().max(32).regex(codePattern);

export interface NormalizedInputKey {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  location: number;
  isKeypad: boolean;
  implicitModifiers: number;
  modifierBit: number;
  unmodifiedKey: string;
}

/** A finite key map, shared with validation; never an arbitrary CDP payload. */
export function normalizeInputKey(keyValue: string, codeValue?: string, mac = false, linux = false): NormalizedInputKey {
  const key = own(aliases, keyValue) ?? keyValue;
  let code = own(namedKeys, key)?.code ?? "Unidentified";
  let vk = own(namedKeys, key)?.vk ?? 0;
  let implicitModifiers = 0;
  if (/^[a-zA-Z]$/.test(key)) {
    code = `Key${key.toUpperCase()}`;
    vk = key.toUpperCase().charCodeAt(0);
    if (key === key.toUpperCase()) implicitModifiers = 8;
  } else if (/^[0-9]$/.test(key)) {
    code = `Digit${key}`; vk = key.charCodeAt(0);
  } else if (key === " ") {
    code = "Space"; vk = 32;
  } else if (own(punctuation, key)) {
    ({ code, vk } = own(punctuation, key)!);
    if (own(punctuation, key)?.shifted) implicitModifiers = 8;
  } else if (/^F\d+$/.test(key)) {
    code = key; vk = 111 + Number(key.slice(1));
  }
  if (codeValue !== undefined) {
    code = codeValue;
    if (vk === 0 && /^Key[A-Z]$/.test(code)) vk = code.charCodeAt(3);
    else if (vk === 0 && /^Digit[0-9]$/.test(code)) vk = code.charCodeAt(5);
    else if (/^Numpad[0-9]$/.test(code)) vk = 96 + Number(code.slice(6));
    else if (/^F\d+$/.test(code)) vk = 111 + Number(code.slice(1));
    else if (code === "NumpadEnter") vk = 13;
    else if (code.startsWith("Numpad")) vk = ({ NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111, NumpadEqual: 187 } as Record<string, number>)[code] ?? 0;
    else if (code === "MetaRight") vk = 92;
  }
  let unmodifiedKey = key;
  if (/^[A-Z]$/.test(key)) unmodifiedKey = key.toLowerCase();
  else if (own(punctuation, key)?.shifted) {
    const physical = own(punctuation, key)!.code;
    unmodifiedKey = Object.entries(punctuation).find(([, value]) => value.code === physical && !value.shifted)?.[0] ?? physical.slice(5);
  }
  return {
    key, code, windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: mac ? (macCodes[code] ?? 0) : linux ? (linuxCodes[code] ?? 0) : vk,
    location: code.startsWith("Numpad") ? 3 : /^(Shift|Control|Alt|Meta)Right$/.test(code) ? 2 : /^(Shift|Control|Alt|Meta)Left$/.test(code) ? 1 : 0,
    isKeypad: code.startsWith("Numpad"), implicitModifiers,
    modifierBit: own(modifierBits, key) ?? 0, unmodifiedKey,
  };
}

export function inputKeyIdentity(key: string, code?: string): string {
  const normalized = normalizeInputKey(key, code);
  return normalized.code === "Unidentified" ? `character:${normalized.key}` : normalized.code;
}

const keyFields = { key: keySchema, code: codeSchema.optional(), modifiers: modifierSchema.optional() };
function compatibleCode(keyValue: string, code?: string): boolean {
  if (code === undefined || code === "Unidentified") return true;
  const key = own(aliases, keyValue) ?? keyValue;
  const named = own(namedKeys, key);
  if (!named && !/^F\d+$/.test(key)) {
    return /^(Key[A-Z]|Digit[0-9]|Numpad([0-9]|Add|Subtract|Multiply|Divide|Decimal|Equal)|Space|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash)$/.test(code);
  }
  if (own(modifierBits, key) !== undefined) return code === `${key}Left` || code === `${key}Right`;
  if (key === "Enter") return code === "Enter" || code === "NumpadEnter";
  return code === (named?.code ?? key);
}
const keyboardEvent = <T extends "keyDown" | "keyUp">(type: T) => z.object({ type: z.literal(type), atMs: z.number().int().min(0).max(MAX_SEQUENCE_MS), ...keyFields }).strict().refine(
  (event) => compatibleCode(event.key, event.code), { message: "Keyboard code is incompatible with the key", path: ["code"] },
);
const coordinates = {
  x: z.number().finite().min(0).max(MAX_POINTER_COORDINATE),
  y: z.number().finite().min(0).max(MAX_POINTER_COORDINATE),
};
const atMs = z.number().int().min(0).max(MAX_SEQUENCE_MS);
export const inputEventSchema = z.discriminatedUnion("type", [
  keyboardEvent("keyDown"), keyboardEvent("keyUp"),
  z.object({ type: z.literal("mouseMove"), atMs, ...coordinates, modifiers: modifierSchema.optional() }).strict(),
  z.object({ type: z.literal("mouseDown"), atMs, ...coordinates, button: mouseButtonSchema, modifiers: modifierSchema.optional() }).strict(),
  z.object({ type: z.literal("mouseUp"), atMs, ...coordinates, button: mouseButtonSchema, modifiers: modifierSchema.optional() }).strict(),
  z.object({ type: z.literal("wheel"), atMs, ...coordinates, deltaX: z.number().finite().min(-100_000).max(100_000), deltaY: z.number().finite().min(-100_000).max(100_000), modifiers: modifierSchema.optional() }).strict(),
]);
export type InputEvent = z.infer<typeof inputEventSchema>;

const tabId = z.number().int().positive().max(2_147_483_647).optional();
const sequenceId = z.string().min(1).max(128);
export const sequenceStartSchema = z.object({
  tabId, sequenceId, events: z.array(inputEventSchema).min(1).max(MAX_INPUT_EVENTS),
}).strict().superRefine(({ events }, ctx) => {
  const held = new Map<string, { atMs: number; index: number }>();
  let previous = 0;
  for (const [index, event] of events.entries()) {
    if (event.atMs < previous) ctx.addIssue({ code: "custom", path: ["events", index, "atMs"], message: "Events must be ordered by atMs; equal offsets are allowed for chords" });
    previous = event.atMs;
    let identity: string | undefined;
    if (event.type === "keyDown" || event.type === "keyUp") identity = `key:${inputKeyIdentity(event.key, event.code)}`;
    if (event.type === "mouseDown" || event.type === "mouseUp") identity = `button:${event.button}`;
    if (identity === undefined) continue;
    if (event.type === "keyDown" || event.type === "mouseDown") {
      if (held.has(identity)) ctx.addIssue({ code: "custom", path: ["events", index], message: "Input is already held; repeated downs are not supported" });
      else held.set(identity, { atMs: event.atMs, index });
      if (held.size > 16) ctx.addIssue({ code: "custom", path: ["events", index], message: "At most 16 inputs may be held at once" });
    } else {
      const down = held.get(identity);
      if (!down) ctx.addIssue({ code: "custom", path: ["events", index], message: "Release requires an earlier matching down event" });
      else if (event.atMs - down.atMs > MAX_INPUT_HOLD_MS) ctx.addIssue({ code: "custom", path: ["events", index], message: `Input holds may not exceed ${MAX_INPUT_HOLD_MS} ms` });
      held.delete(identity);
    }
  }
  for (const down of held.values()) ctx.addIssue({ code: "custom", path: ["events", down.index], message: "Every down event requires a matching release within the sequence" });
});
export type InputSequenceRequest = z.infer<typeof sequenceStartSchema>;
export const sequenceStatusSchema = z.object({ sequenceId, tabId }).strict();
export const sequenceCancelSchema = z.object({ sequenceId, tabId }).strict();
export const keyPressSchema = z.object({
  tabId, ...keyFields, holdMs: z.number().int().min(0).max(MAX_INPUT_HOLD_MS).optional(),
}).strict().refine((event) => compatibleCode(event.key, event.code), { message: "Keyboard code is incompatible with the key", path: ["code"] });
export type KeyPressRequest = z.infer<typeof keyPressSchema>;
