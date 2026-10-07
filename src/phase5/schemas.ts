import { z } from "zod";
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
export const rectSchema = z.object({
  x: z.number().finite().min(0).max(32_768),
  y: z.number().finite().min(0).max(32_768),
  width: z.number().finite().positive().max(32_768),
  height: z.number().finite().positive().max(32_768),
}).strict();

export const phase5Schemas = {
  tabs_list: z.object({}).strict(),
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
  visual_regions: z.object({ tabId }).strict(),
  visual_capture: z.object({
    tabId,
    reason: z.enum(["non_semantic_surface", "ambiguous_layout", "verification"]),
    crop: rectSchema.optional(),
    maxWidth: z.number().int().min(320).max(2048).optional(),
    quality: z.number().int().min(40).max(90).optional(),
    annotate: z.boolean().optional(),
    masks: z.array(rectSchema).max(64).optional(),
  }).strict(),
  visual_click: z.object({
    tabId, captureId: id.optional(), actionId: id,
    x: z.number().finite().min(0).max(32_768),
    y: z.number().finite().min(0).max(32_768),
  }).strict(),
  visual_mouse_move: z.object({
    tabId, x: z.number().finite().min(0).max(32_768), y: z.number().finite().min(0).max(32_768),
  }).strict(),
  visual_mouse_wheel: z.object({
    tabId, x: z.number().finite().min(0).max(32_768), y: z.number().finite().min(0).max(32_768),
    deltaX: z.number().finite(), deltaY: z.number().finite(),
  }).strict(),
  native_tools: z.object({ tabId, frameId }).strict(),
  native_call: z.object({ tabId, frameId, toolId: id, invocationId: id, input: z.record(z.string(), z.unknown()) }).strict(),
  native_result: z.object({ receiptId: id }).strict(),
  media_state: z.object({ tabId, frameId }).strict(),
  media_control: z.object({
    tabId,
    frameId,
    control: z.enum(["setVolume", "ensureUnmuted", "ensurePlaying"]),
    volume: z.number().finite().min(0).max(1).optional(),
  }).strict(),
  batch_read: z.object({
    tabId,
    operations: z.array(z.discriminatedUnion("method", [
      z.object({ method: z.literal("observe"), frameId, query: z.string().max(256).optional(), role: z.string().max(64).optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
      z.object({ method: z.literal("find"), frameId, query: z.string().min(1).max(256), role: z.string().max(64).optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
      z.object({ method: z.literal("native_tools"), frameId }).strict(),
    ])).min(1).max(3),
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
