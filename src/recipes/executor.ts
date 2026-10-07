import { randomUUID } from "node:crypto";
import type { BridgeServer } from "../bridge.js";
import { parsePhase5Payload } from "../phase5/schemas.js";
import { recipeParametersSchema, recipeStepsSchema, resolveParameter, resolveString, type RecipeExpectedCondition, type RecipeParameters, type RecipeStep } from "./definition.js";
import { RecipeService } from "./service.js";
import type { RecipeRunInput } from "./types.js";

const MAX_RECIPE_STEPS = 16;
const STATUS_POLL_MS = 100;
const STATUS_READ_TIMEOUT_MS = 5_000;
const SEQUENCE_MONITOR_TIMEOUT_MS = 120_000;
const PENDING_SEQUENCE_STATES = new Set(["queued", "preparing", "running"]);

interface InputProgress {
  mutationSubmitted: boolean;
  uncertainOutcome: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function fail(code: string, message: string, stage: string): Error & { code: string; stage: string } {
  return Object.assign(new Error(message), { code, stage });
}

function normalisePath(path: string): string {
  if (path.length > 1 && path.endsWith("/")) return path.slice(0, -1);
  return path || "/";
}

function contextMatches(url: string, origin: string, pageSignature: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === origin && (pageSignature === "*" || normalisePath(parsed.pathname) === normalisePath(pageSignature));
  } catch {
    return false;
  }
}

function currentTabId(status: Record<string, unknown>, requested?: number): number | undefined {
  if (requested !== undefined) return requested;
  for (const value of [status.selectedTabId, status.tabId]) {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  }
  return undefined;
}

function currentUrl(status: Record<string, unknown>): string | undefined {
  const tab = asRecord(status.tab);
  return typeof tab.url === "string" ? tab.url : undefined;
}

function safeStepResult(kind: string, result: Record<string, unknown>): Record<string, unknown> {
  if (kind === "input_sequence") {
    return {
      kind,
      status: result.status,
      state: result.state,
      sequenceId: result.sequenceId,
      eventCount: result.eventCount,
      dispatchedEvents: result.dispatchedEvents,
      inputMayHaveBeenDispatched: result.inputMayHaveBeenDispatched,
      cleanup: result.cleanup,
      durationMs: result.durationMs,
      errorCode: asRecord(result.error).code,
      taskSuccessVerified: result.taskSuccessVerified,
      verified: result.verified,
    };
  }
  const action = asRecord(result.action);
  return {
    kind,
    status: result.status ?? action.status ?? (result.snapshot !== undefined ? "ok" : undefined),
    actionStatus: action.status,
    actionId: action.actionId,
    actionKind: action.kind,
    execution: action.execution,
    verificationState: action.verificationState ?? result.verificationState,
    taskSuccessVerified: action.taskSuccessVerified ?? result.taskSuccessVerified,
    verified: action.verified === true || result.verified === true,
    inputMayHaveBeenDispatched: action.inputMayHaveBeenDispatched ?? result.inputMayHaveBeenDispatched,
    beforeRevision: action.beforeRevision,
    afterRevision: action.afterRevision,
    errorCode: action.errorCode,
  };
}

function pending(result: Record<string, unknown>): boolean {
  return result.kind === "input_sequence" && PENDING_SEQUENCE_STATES.has(String(result.state ?? result.status));
}

/** A returned failure is just as significant as a thrown bridge error. */
function assertStepSuccess(result: Record<string, unknown>): void {
  const states = [result.status, result.actionStatus, result.state].filter((value): value is string => typeof value === "string");
  const failures = new Set(["failed", "error", "cancelled", "failed_before_input", "outcome_unknown", "unknown", "timeout"]);
  const failedState = states.find((state) => failures.has(state));
  const accepted = result.kind === "input_sequence"
    ? result.state === "completed" || (result.state === undefined && result.status === "completed") || pending(result)
    : states.some((state) => ["ok", "completed", "dispatched"].includes(state));
  if (failedState || !accepted) {
    const uncertain = failedState === "outcome_unknown" || failedState === "unknown" || failedState === "timeout" || !failedState;
    throw Object.assign(fail("RECIPE_STEP_FAILED", `Recipe step did not complete successfully (${failedState ?? "unknown"})`, "recipe.step"), {
      ...(uncertain ? { inputMayHaveBeenDispatched: true } : typeof result.inputMayHaveBeenDispatched === "boolean" ? { inputMayHaveBeenDispatched: result.inputMayHaveBeenDispatched } : {}),
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

export interface RecipeExecutionRequest {
  recipeId: string;
  tabId?: number;
  parameters?: Record<string, unknown>;
}

export class RecipeExecutor {
  public constructor(private readonly bridge: BridgeServer, private readonly recipes: RecipeService) {}

  public async execute(request: RecipeExecutionRequest): Promise<Record<string, unknown>> {
    return this.executeInternal(request, { allowRetired: false, allowFallback: true });
  }

  private async executeInternal(request: RecipeExecutionRequest, options: { allowRetired: boolean; allowFallback: boolean }): Promise<Record<string, unknown>> {
    const startedAt = performance.now();
    const parametersResult = recipeParametersSchema.safeParse(request.parameters ?? {});
    if (!parametersResult.success) throw fail("INVALID_RECIPE_PARAMETERS", "Invalid recipe parameters", "recipe.parameters");
    const recipe = await this.recipes.get(request.recipeId);
    if (!recipe) throw fail("RECIPE_NOT_FOUND", "Recipe was not found in the live registry", "recipe.lookup");
    const allowedStatuses = options.allowRetired ? ["approved", "trial", "champion", "retired"] : ["approved", "trial", "champion"];
    if (!allowedStatuses.includes(recipe.status)) throw fail("RECIPE_NOT_APPROVED", "Only approved, trial, or champion recipes can execute on the fast path", "recipe.status");
    const stepsResult = recipeStepsSchema.safeParse(recipe.steps);
    if (!stepsResult.success || stepsResult.data.length > MAX_RECIPE_STEPS) throw fail("INVALID_RECIPE_DEFINITION", "Recipe steps are invalid or exceed the execution limit", "recipe.validate");
    // Sequence starts return before input finishes. Only a final sequence can
    // be submitted without racing subsequent recipe mutations.
    if (stepsResult.data.slice(0, -1).some((step) => step.kind === "input_sequence")) {
      throw fail("UNSUPPORTED_ASYNC_RECIPE", "An input sequence must be the final recipe step", "recipe.validate");
    }
    const parameters = parametersResult.data;
    const status = asRecord(await this.bridge.requestExtension("session_status", request.tabId === undefined ? {} : { tabId: request.tabId }));
    const tabId = currentTabId(status, request.tabId);
    if (tabId === undefined) throw fail("RECIPE_TARGET_UNAVAILABLE", "No selected or requested browser tab is available", "recipe.context");
    const url = currentUrl(status);
    if (!url || !contextMatches(url, recipe.origin, recipe.pageSignature)) throw fail("RECIPE_CONTEXT_MISMATCH", "Recipe does not match the current tab page", "recipe.context");

    const results: Record<string, unknown>[] = [];
    const progress: InputProgress = { mutationSubmitted: false, uncertainOutcome: false };
    const run = { recipeId: recipe.id, measuredReplay: true, stepCount: stepsResult.data.length, fallbackUsed: options.allowRetired };
    const elapsed = (): number => Math.max(0, Math.round(performance.now() - startedAt));
    try {
      for (const step of stepsResult.data) {
        results.push(await this.executeStep(step, tabId, parameters, recipe.verificationMode, progress));
      }
      const submitted = results.find(pending);
      const receipt = {
        status: submitted ? "submitted" : "completed",
        recipeId: recipe.id,
        family: recipe.family,
        tabId,
        steps: results,
        totalMs: elapsed(),
      };
      if (submitted) {
        // Monitoring and registry writes stay off the user-facing critical path.
        // There is exactly one terminal metric for this executor invocation.
        void this.monitorSequence(tabId, submitted).then((terminal) => {
          const completed = results.map((step) => step === submitted ? terminal : step);
          this.recordOutcome({ ...run, success: true, executionTimeMs: elapsed(), verifiedSuccess: this.verified(completed) });
        }, (error: unknown) => {
          this.recordOutcome({ ...run, success: false, executionTimeMs: elapsed(), verifiedSuccess: false,
            uncertainOutcome: asRecord(error).inputMayHaveBeenDispatched !== false,
            errorMessage: error instanceof Error ? error.message : "Recipe sequence outcome unknown" });
        });
      } else {
        this.recordOutcome({ ...run, success: true, executionTimeMs: elapsed(), verifiedSuccess: this.verified(results) });
      }
      return receipt;
    } catch (error) {
      this.recordOutcome({
        ...run,
        success: false,
        executionTimeMs: elapsed(),
        errorMessage: error instanceof Error ? error.message : "recipe execution failed",
        uncertainOutcome: progress.uncertainOutcome,
        verifiedSuccess: false,
      });
      // A read/validation failure or affirmative pre-input rejection is safe
      // only when no earlier step submitted or dispatched any mutation.
      if (!progress.mutationSubmitted && options.allowFallback && recipe.status === "champion" && recipe.fallbackRecipeId) {
        await this.recipes.degrade(recipe.id).catch(() => undefined);
        try {
          const fallback = await this.executeInternal({ ...request, recipeId: recipe.fallbackRecipeId }, { allowRetired: true, allowFallback: false });
          return { status: fallback.status === "submitted" ? "fallback_submitted" : "fallback_completed", degradedRecipeId: recipe.id, fallbackRecipeId: recipe.fallbackRecipeId, fallback };
        } catch (fallbackError) {
          throw Object.assign(fallbackError instanceof Error ? fallbackError : new Error("Recipe fallback failed"), {
            code: "RECIPE_FALLBACK_FAILED",
            degradedRecipeId: recipe.id,
            fallbackRecipeId: recipe.fallbackRecipeId,
          });
        }
      }
      throw error;
    }
  }

  private recordOutcome(input: RecipeRunInput): void {
    void Promise.resolve().then(async () => {
      await this.recipes.recordRun(input);
      if (input.success) await this.recipes.promote(input.recipeId);
    }).catch(() => undefined);
  }

  private verified(results: Record<string, unknown>[]): boolean {
    return results.every((step) => step.taskSuccessVerified === true || step.verified === true);
  }

  private async monitorSequence(tabId: number, submitted: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof submitted.sequenceId !== "string") throw fail("RECIPE_SEQUENCE_UNKNOWN", "Submitted sequence has no durable identifier", "recipe.monitor");
    const deadline = performance.now() + SEQUENCE_MONITOR_TIMEOUT_MS;
    while (performance.now() < deadline) {
      await delay(STATUS_POLL_MS);
      const result = safeStepResult("input_sequence", asRecord(await this.readSequenceStatus(tabId, submitted.sequenceId, Math.min(STATUS_READ_TIMEOUT_MS, Math.max(1, deadline - performance.now())))));
      assertStepSuccess(result);
      if (!pending(result)) return result;
    }
    throw fail("RECIPE_SEQUENCE_UNKNOWN", "Sequence did not reach a terminal state within the monitoring budget", "recipe.monitor");
  }

  private async readSequenceStatus(tabId: number, sequenceId: string, timeoutMs: number): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.bridge.requestExtension("input_sequence_status", { tabId, sequenceId }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(fail("RECIPE_SEQUENCE_UNKNOWN", "Sequence status read timed out", "recipe.monitor")), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  private async mutate(kind: string, method: "input_sequence_start" | "act" | "scroll" | "semantic_drag", payload: Record<string, unknown>, progress: InputProgress): Promise<Record<string, unknown>> {
    const priorMutation = progress.mutationSubmitted;
    progress.mutationSubmitted = true;
    try {
      const result = safeStepResult(kind, asRecord(await this.bridge.requestExtension(method, payload as never)));
      assertStepSuccess(result);
      return result;
    } catch (error) {
      const disposition = asRecord(error).inputMayHaveBeenDispatched;
      if (disposition === false) progress.mutationSubmitted = priorMutation;
      else progress.uncertainOutcome = true;
      throw error;
    }
  }

  private async executeStep(step: RecipeStep, tabId: number, parameters: RecipeParameters, verificationMode: string | null, progress: InputProgress): Promise<Record<string, unknown>> {
    if (step.kind === "input_sequence") {
      const events = typeof step.events === "string" ? resolveParameter(step.events, parameters) : step.events;
      const payload = parsePhase5Payload("input_sequence_start", { tabId, sequenceId: randomUUID(), events });
      return this.mutate(step.kind, "input_sequence_start", payload, progress);
    }

    if (step.kind === "semantic_drag_drop") {
      // Reads are deliberately separate from the mutation and are only a
      // bounded availability check. The drag bridge resolves both selectors
      // again from one fresh page snapshot immediately before input.
      await this.findSemantic(tabId, step.source, parameters);
      await this.findSemantic(tabId, step.target, parameters);
      const source = this.selectorPayload(step.source, parameters);
      const target = this.selectorPayload(step.target, parameters);
      const expected = this.expectedPayload(step.expected);
      return this.mutate(step.kind, "semantic_drag", {
        tabId,
        actionId: randomUUID(),
        source,
        target,
        ...(step.button === undefined ? {} : { button: step.button }),
        ...(step.durationMs === undefined ? {} : { durationMs: step.durationMs }),
        ...(expected === undefined ? {} : { expected }),
      }, progress);
    }

    const found = await this.findSemantic(tabId, step.find, parameters);
    const value = resolveString(step.act.value, parameters);
    const key = resolveString(step.act.key, parameters);
    const expected = this.expectedPayload(step.act.expected);
    const frame = found.frame;
    const snapshot = found.snapshot;
    const node = found.node;
    if (step.act.kind === "scroll") {
      return this.mutate(step.kind, "scroll", {
        tabId,
        ...(typeof frame.frameId === "number" ? { frameId: frame.frameId } : {}),
        ref: node.ref,
        snapshotId: snapshot.snapshotId,
        revision: snapshot.revision,
        ...(step.act.direction === undefined ? {} : { direction: step.act.direction }),
        ...(step.act.amount === undefined ? {} : { amount: step.act.amount }),
        ...(expected === undefined ? {} : { expected }),
      }, progress);
    }
    const actPayload = {
      tabId,
      ...(typeof frame.frameId === "number" ? { frameId: frame.frameId } : {}),
      actionId: randomUUID(),
      ref: node.ref,
      kind: step.act.kind,
      snapshotId: snapshot.snapshotId,
      revision: snapshot.revision,
      ...(step.act.inputMode === undefined ? {} : { inputMode: step.act.inputMode }),
      ...(value === undefined ? {} : { value }),
      ...(key === undefined ? {} : { key }),
      ...(expected === undefined ? {} : { expected }),
      ...(this.isVerificationMode(verificationMode) ? { verificationMode } : {}),
    };
    return this.mutate(step.kind, "act", actPayload, progress);
  }

  private selectorPayload(find: { query: string; role?: string | undefined; limit?: number | undefined }, parameters: RecipeParameters): Record<string, unknown> {
    const query = resolveString(find.query, parameters);
    if (!query) throw fail("INVALID_RECIPE_DEFINITION", "Semantic recipe query is empty", "recipe.semantic.find");
    const role = resolveString(find.role, parameters);
    return { query, ...(role === undefined ? {} : { role }), limit: find.limit ?? 1 };
  }

  private async findSemantic(tabId: number, find: { query: string; role?: string | undefined; limit?: number | undefined }, parameters: RecipeParameters): Promise<{
    frame: Record<string, unknown>;
    snapshot: Record<string, unknown>;
    node: Record<string, unknown>;
  }> {
    const selector = this.selectorPayload(find, parameters);
    const found = asRecord(await this.bridge.requestExtension("find", { tabId, ...selector, includeOffscreen: false }));
    const matches = Array.isArray(found.matches) ? found.matches : [];
    const envelope = matches.find((value) => asRecord(value).snapshot && Array.isArray(asRecord(asRecord(value).snapshot).nodes));
    if (!envelope) throw fail("RECIPE_TARGET_NOT_FOUND", "Recipe semantic target was not found", "recipe.semantic.find");
    const envelopeRecord = asRecord(envelope);
    const snapshot = asRecord(envelopeRecord.snapshot);
    const nodes = snapshot.nodes as unknown[];
    const node = asRecord(nodes[0]);
    if (typeof node.ref !== "string" || typeof snapshot.snapshotId !== "string" || typeof snapshot.revision !== "number") throw fail("RECIPE_TARGET_INVALID", "Recipe semantic target snapshot is invalid", "recipe.semantic.find");
    return { frame: asRecord(envelopeRecord.frame), snapshot, node };
  }

  private expectedPayload(expected: RecipeExpectedCondition | undefined): Record<string, unknown> | undefined {
    if (expected === undefined) return undefined;
    if (expected.kind === "stable") return { kind: expected.kind, ...(expected.stableMs === undefined ? {} : { stableMs: expected.stableMs }) };
    return { kind: expected.kind, value: expected.value };
  }

  private isVerificationMode(value: string | null): value is "lightweight" | "strict" {
    return value === "lightweight" || value === "strict";
  }
}
