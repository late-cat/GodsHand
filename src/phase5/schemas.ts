import { z } from "zod";
import { computerSchema } from "../input/computer.js";
import { sequenceStartSchema, sequenceStatusSchema, sequenceCancelSchema, keyPressSchema } from "../input/events.js";

const tabId = z.number().int().positive().max(2_147_483_647).optional();
const frameId = z.number().int().nonnegative().max(2_147_483_647).optional();
const id = z.string().min(1).max(128);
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
    include: z.array(z.enum(["requests", "storage", "performance"])).max(3).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict(),
  page_reload: z.object({ tabId }).strict(),
  computer_access: z.object({}).strict(),
  page_inspect: z.object({ tabId, target: z.string().min(1).max(256).optional(), ref: z.string().min(1).max(140).optional() }).strict(),
  computer: computerSchema,
  read_page: z.object({
    tabId,
    query: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(300).optional(),
    text: z.boolean().optional(),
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
