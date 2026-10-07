import { z } from "zod";
import { inputEventSchema } from "../input/events.js";

const placeholderSchema = z.string().regex(/^\{\{[A-Za-z][A-Za-z0-9_]*\}\}$/);
const textOrPlaceholder = z.string().max(8_000);
const recipeWaitConditionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), value: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("textGone"), value: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("url"), value: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("stable"), stableMs: z.number().int().min(50).max(30_000).optional() }).strict(),
]);

const semanticFindSchema = z.object({
  query: textOrPlaceholder,
  role: textOrPlaceholder.optional(),
  limit: z.number().int().min(1).max(10).optional(),
}).strict();

const semanticActSchema = z.object({
  kind: z.enum(["click", "fill", "select", "press", "scroll"]),
  inputMode: z.enum(["native", "logical"]).optional(),
  value: textOrPlaceholder.optional(),
  key: textOrPlaceholder.optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: z.number().int().min(1).max(10_000).optional(),
  expected: recipeWaitConditionSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (["fill", "select"].includes(value.kind)) {
    if (value.value === undefined || !placeholderSchema.safeParse(value.value).success) {
      ctx.addIssue({ code: "custom", path: ["value"], message: "privacy-sensitive control values must be runtime parameters" });
    }
  } else if (value.value !== undefined) {
    ctx.addIssue({ code: "custom", path: ["value"], message: `${value.kind} does not accept value` });
  }
  if (value.kind === "press") {
    if (value.key === undefined || !placeholderSchema.safeParse(value.key).success) {
      ctx.addIssue({ code: "custom", path: ["key"], message: "press keys must be runtime parameters" });
    }
  } else if (value.key !== undefined) {
    ctx.addIssue({ code: "custom", path: ["key"], message: `${value.kind} does not accept key` });
  }
  if (value.kind !== "scroll" && (value.direction !== undefined || value.amount !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["direction"], message: "scroll bounds are only valid for scroll" });
  }
});

export const recipeStepSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("input_sequence"),
    events: z.union([z.array(inputEventSchema).min(1).max(128), placeholderSchema]),
  }).strict(),
  z.object({
    kind: z.literal("semantic_action"),
    find: semanticFindSchema,
    act: semanticActSchema,
  }).strict(),
  z.object({
    kind: z.literal("semantic_drag_drop"),
    source: semanticFindSchema,
    target: semanticFindSchema,
    button: z.literal("left").optional(),
    durationMs: z.number().int().min(0).max(10_000).optional(),
    expected: recipeWaitConditionSchema.optional(),
  }).strict(),
]);

export const recipeStepsSchema = z.array(recipeStepSchema).min(1).max(16);
export const recipeParametersSchema = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), z.unknown()).refine(
  (value) => Object.keys(value).length <= 32,
  "recipe parameters are limited to 32 keys",
);

export type RecipeStep = z.infer<typeof recipeStepSchema>;
export type RecipeParameters = z.infer<typeof recipeParametersSchema>;
export type RecipeExpectedCondition = z.infer<typeof recipeWaitConditionSchema>;

export function resolveParameter(value: string, parameters: RecipeParameters): unknown {
  const match = /^\{\{([A-Za-z][A-Za-z0-9_]*)\}\}$/.exec(value);
  if (!match) return value;
  const parameter = parameters[match[1]!];
  if (parameter === undefined) throw Object.assign(new Error(`Missing recipe parameter: ${match[1]}`), { code: "RECIPE_PARAMETER_MISSING" });
  return parameter;
}

export function resolveString(value: string | undefined, parameters: RecipeParameters): string | undefined {
  if (value === undefined) return undefined;
  const resolved = resolveParameter(value, parameters);
  if (typeof resolved !== "string") throw Object.assign(new Error("Recipe parameter must resolve to text"), { code: "RECIPE_PARAMETER_TYPE" });
  return resolved;
}
