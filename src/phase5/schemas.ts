import { z } from "zod";
import { computerSchema } from "../input/computer.js";
import { sequenceStartSchema, sequenceStatusSchema, sequenceCancelSchema, keyPressSchema } from "../input/events.js";

const tabId = z.number().int().positive().max(2_147_483_647).optional();
const frameId = z.number().int().nonnegative().max(2_147_483_647).optional();
const id = z.string().min(1).max(128);
/** The same two ways to narrow a long text, wherever text is read. */
const pick = {
  find: z.string().min(1).max(200).optional().describe("Only the lines that contain these words, from the whole text and not just the visible part"),
  tail: z.number().int().min(1).max(400).optional().describe("Only the last N lines, for logs. With find: the last N matches"),
};
const semanticSelector = z.object({
  query: z.string().min(1).max(8_000),
  role: z.string().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(10).optional(),
}).strict();
const dragCondition = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), value: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("textGone"), value: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("url"), value: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("stable"), stableMs: z.number().int().min(50).max(30_000).optional() }).strict(),
]);
export const phase5Schemas = {
  tabs_list: z.object({}).strict(),
  debug_read: z.object({
    tabId,
    since: z.number().int().nonnegative().optional(),
    waitMs: z.number().int().min(0).max(45_000).optional(),
    includeLogs: z.boolean().optional(),
    include: z.array(z.enum(["requests", "storage", "performance", "caught", "safety", "phone", "speed", "access"])).max(8).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    /** For the safety check: addresses another account was given, to see whether this one gets them too. */
    givenToAnother: z.array(z.string().min(1).max(2_048)).max(12).optional(),
  }).strict(),
  page_reload: z.object({ tabId }).strict(),
  computer_access: z.object({}).strict(),
  rewind: z.object({ tabId, seconds: z.number().int().min(5).max(120).optional().describe("How far back, default 30") }).strict(),
  learn: z.object({ tabId, action: z.enum(["start", "stop"]) }).strict(),
  peek: z.object({ tabId: z.number().int().positive().max(2_147_483_647), text: z.string().min(1).max(500).optional(), url: z.string().min(1).max(500).optional(), reload: z.boolean().optional(), problems: z.boolean().optional(), since: z.number().int().nonnegative().optional() }).strict(),
  network: z.object({ tabId, speed: z.enum(["normal", "slow", "offline"]), fail: z.string().min(1).max(300).optional() }).strict(),
  page_inspect: z.object({ tabId, pick: z.boolean().optional().describe("true: the user clicks the element on the page, within 45 seconds"), target: z.string().min(1).max(256).optional(), within: z.string().min(1).max(200).optional(), ref: z.string().min(1).max(140).optional() }).strict(),
  computer: computerSchema,
  play_tune: z.object({
    tabId,
    tune: z.string().min(1).max(12_000).describe("Notes in order: C4 is middle C, F#5 or Bb3 for black keys, :beats for length (default 1), [C4 E4 G4]:2 for a chord, - for a rest. Example: E5:0.5 D#5:0.5 E5:0.5 B4:0.5 [A3 E4 A4]:2"),
    bass: z.string().min(1).max(12_000).optional().describe("A second part played at the same time, e.g. the left hand, in the same notation"),
    bpm: z.number().min(30).max(400).optional().describe("Beats per minute, default 120"),
  }).strict(),
  write_page: z.object({
    tabId,
    content: z.string().min(1).max(60_000).describe("The whole piece as simple HTML, e.g. <h1 style=\"color:#0b5394\">Title</h1><p>Text with <b>bold</b></p><ul><li>Item</li></ul>. Markdown also works"),
    where: z.enum(["end", "replace", "cursor"]).optional().describe("end (default) adds after what is there, replace clears the document first, cursor inserts at the cursor"),
    target: z.string().min(1).max(256).optional().describe("Visible name of the field, only when the page has several editors"),
  }).strict(),
  read_page: z.object({
    tabId,
    query: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(300).optional(),
    text: z.boolean().optional(),
    ...pick,
  }).strict(),
  fetch_page: z.object({
    tabId,
    url: z.string().min(1).max(2_048).describe("Full address or path on the same site as the tab, e.g. /api/orders?limit=5"),
    ...pick,
  }).strict(),
  target_select: z.object({ tabId: z.number().int().positive().max(2_147_483_647) }).strict(),
  action_status: z.object({ actionId: id, tabId }).strict(),
  input_sequence_start: sequenceStartSchema,
  input_sequence_status: sequenceStatusSchema,
  input_sequence_cancel: sequenceCancelSchema,
  input_key_press: keyPressSchema,
  semantic_drag: z.object({
    tabId,
    frameId,
    actionId: id,
    source: semanticSelector,
    target: semanticSelector,
    button: z.literal("left").optional(),
    durationMs: z.number().int().min(0).max(10_000).optional(),
    expected: dragCondition.optional(),
  }).strict(),
  media_state: z.object({ tabId, frameId }).strict(),
  media_control: z.object({
    tabId,
    frameId,
    control: z.enum(["setVolume", "ensureUnmuted", "ensurePlaying"]),
    volume: z.number().finite().min(0).max(1).optional(),
  }).strict(),
} as const;

export type Phase5Method = keyof typeof phase5Schemas;
export type Phase5Payloads = { [M in Phase5Method]: z.infer<(typeof phase5Schemas)[M]> };
export function isPhase5Method(method: string): method is Phase5Method {
  return Object.hasOwn(phase5Schemas, method);
}

export function parsePhase5Payload<M extends Phase5Method>(method: M, input: unknown): Phase5Payloads[M] {
  const result = phase5Schemas[method].safeParse(input);
  if (!result.success) {
    throw Object.assign(new Error(`Invalid ${method} arguments`), { code: "INVALID_FIELD" });
  }
  // Remove explicit undefined members at the transport boundary, not by weakening
  // the shared contracts. Input is JSON by the time it reaches this function.
  return JSON.parse(JSON.stringify(result.data)) as Phase5Payloads[M];
}
