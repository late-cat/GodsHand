import { z } from "zod";
import { OperationDeadline } from "../deadline.js";
import {
  MAX_INPUT_EVENTS, MAX_SEQUENCE_MS, sequenceCancelSchema, sequenceStartSchema,
  sequenceStatusSchema, type InputEvent,
} from "../input/events.js";

export interface InputContext { tabId: number; documentId: string; epoch: string }
export interface InputSequenceHost {
  resolveContext(tabId?: number): Promise<InputContext>;
  validateContext(context: InputContext): Promise<void>;
  dispatch(context: InputContext, event: InputEvent, signal: AbortSignal): Promise<void>;
  /** Cleanup must validate the pinned context and never implicitly attach. */
  release(context: InputContext): Promise<void>;
}

export const INPUT_SEQUENCE_LIMITS = Object.freeze({
  maxEvents: MAX_INPUT_EVENTS, maxDurationMs: MAX_SEQUENCE_MS, maxLatenessMs: 600,
  maxRunningTabs: 8, maxPendingPerTab: 2, maxPendingTotal: 16, maxClaims: 256,
  contextCapMs: 1_000, dispatchCapMs: 1_000, cleanupBudgetMs: 2_000,
  storageBudgetMs: 3_000, resolveBudgetMs: 5_000,
});

const safeCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const safeStageSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/);
const contextSchema = z.object({
  tabId: z.number().int().positive().max(2_147_483_647),
  documentId: z.string().min(1).max(128), epoch: z.string().min(1).max(128),
}).strict();
const stateSchema = z.enum(["queued", "preparing", "running", "completed", "cancelled", "failed_before_input", "outcome_unknown"]);
const errorSchema = z.object({ code: safeCodeSchema, stage: safeStageSchema }).strict();
const timingSchema = z.object({
  index: z.number().int().min(0).max(MAX_INPUT_EVENTS - 1),
  type: z.enum(["keyDown", "keyUp", "mouseMove", "mouseDown", "mouseUp", "wheel"]),
  scheduledAtMs: z.number().finite().nonnegative().max(MAX_SEQUENCE_MS),
  dispatchStartedAtMs: z.number().finite().nonnegative().optional(),
  dispatchFinishedAtMs: z.number().finite().nonnegative().optional(),
  latenessMs: z.number().finite().nonnegative(), durationMs: z.number().finite().nonnegative().optional(),
  status: z.enum(["dispatching", "dispatched", "possibly_dispatched", "failed_before_input", "timing_missed"]),
  error: errorSchema.optional(),
}).strict();
const cleanupSchema = z.object({
  status: z.enum(["not_required", "pending", "completed", "failed", "skipped_invalid_context", "unknown"]),
  durationMs: z.number().finite().nonnegative().optional(), error: errorSchema.optional(),
}).strict();
const metadataSchema = z.object({
  sequenceId: z.string().min(1).max(128), inputHash: z.string().regex(/^[a-f0-9]{64}$/),
  context: contextSchema, state: stateSchema,
  eventCount: z.number().int().min(1).max(MAX_INPUT_EVENTS), durationMs: z.number().int().min(0).max(MAX_SEQUENCE_MS),
  submittedAt: z.number().int().positive(), startedAt: z.number().int().positive().optional(),
  finishedAt: z.number().int().positive().optional(),
  dispatchedEvents: z.number().int().min(0).max(MAX_INPUT_EVENTS),
  inputMayHaveBeenDispatched: z.boolean(), cancellationRequested: z.boolean(),
  cancellationReason: safeCodeSchema.optional(),
  stage: safeStageSchema, error: errorSchema.optional(),
  cleanup: cleanupSchema, events: z.array(timingSchema).max(MAX_INPUT_EVENTS),
}).strict().superRefine((record, ctx) => {
  if (record.dispatchedEvents > record.eventCount || record.events.length > record.eventCount) ctx.addIssue({ code: "custom", message: "Job progress exceeds the claimed event count" });
  if (record.dispatchedEvents > 0 && !record.inputMayHaveBeenDispatched) ctx.addIssue({ code: "custom", message: "Acknowledged dispatch requires an input disposition" });
  if (record.state === "completed" && (record.dispatchedEvents !== record.eventCount || record.events.length !== record.eventCount || record.events.some((timing) => timing.status !== "dispatched"))) ctx.addIssue({ code: "custom", message: "Completed job is missing dispatch acknowledgements" });
  const indices = new Set<number>();
  let previousIndex = -1;
  for (const timing of record.events) {
    if (indices.has(timing.index) || timing.index <= previousIndex || timing.index >= record.eventCount || timing.scheduledAtMs > record.durationMs) ctx.addIssue({ code: "custom", message: "Invalid event timing metadata" });
    if (timing.dispatchStartedAtMs !== undefined && timing.dispatchFinishedAtMs !== undefined && timing.dispatchFinishedAtMs < timing.dispatchStartedAtMs) ctx.addIssue({ code: "custom", message: "Invalid event acknowledgement timing" });
    indices.add(timing.index);
    previousIndex = timing.index;
  }
});
export type InputJobMetadata = z.infer<typeof metadataSchema>;
export type InputEventTiming = z.infer<typeof timingSchema>;

/** Only this allowlisted metadata is stored; no key, text, coordinate or delta. */
export interface InputJobStore {
  load(): Promise<unknown>;
  save(records: readonly InputJobMetadata[]): Promise<void>;
}
export interface InputSequenceRunnerOptions { store?: InputJobStore }
export interface InputSequenceStartOptions { deadline?: OperationDeadline; signal?: AbortSignal }
const STORAGE_KEY = "godsHandInputJobsV1";

export class ChromeSessionInputJobStore implements InputJobStore {
  private area(): chrome.storage.SessionStorageArea {
    if (typeof chrome === "undefined" || !chrome.storage?.session) throw failure("DURABLE_STORE_UNAVAILABLE", "input.storage");
    return chrome.storage.session;
  }
  public async load(): Promise<unknown> {
    const value = (await this.area().get({ [STORAGE_KEY]: null }))[STORAGE_KEY] as unknown;
    if (value === null || value === undefined) return [];
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.records)) throw failure("INPUT_STORE_INVALID", "input.storage.load");
    return value.records;
  }
  public async save(records: readonly InputJobMetadata[]): Promise<void> {
    await this.area().set({ [STORAGE_KEY]: { version: 1, records } });
  }
}

/** Explicit smoke-check injection only; never the default durability fallback. */
export class MemoryInputJobStore implements InputJobStore {
  private records: InputJobMetadata[] = [];
  public async load(): Promise<unknown> { return clone(this.records); }
  public async save(records: readonly InputJobMetadata[]): Promise<void> { this.records = clone([...records]); }
}

interface LiveJob {
  metadata: InputJobMetadata;
  events: readonly InputEvent[];
  controller: AbortController;
  done: Promise<void>;
  finish: () => void;
  cleanupDone: Promise<void>;
  finishCleanup: () => void;
  dispatchInFlight: boolean;
}
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function failure(code: string, stage: string): Error & { code: string; stage: string; inputMayHaveBeenDispatched: false } {
  return Object.assign(new Error(code), { code, stage, inputMayHaveBeenDispatched: false as const });
}
function diagnostic(error: unknown, stage: string, fallback = "INPUT_SEQUENCE_FAILED"): { code: string; stage: string } {
  const rawCode = error instanceof Error && "code" in error ? error.code : undefined;
  const rawStage = error instanceof Error && "stage" in error ? error.stage : undefined;
  return {
    code: typeof rawCode === "string" && safeCodeSchema.safeParse(rawCode).success ? rawCode : fallback,
    stage: typeof rawStage === "string" && safeStageSchema.safeParse(rawStage).success ? rawStage : stage,
  };
}
function isTerminal(state: InputJobMetadata["state"]): boolean { return !["queued", "preparing", "running"].includes(state); }
function throwIfAborted(signal: AbortSignal | undefined, stage: string): void {
  if (signal?.aborted) throw failure("OPERATION_ABORTED", stage);
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal, stage: string): Promise<T> {
  const cancelled = (): Error => Object.assign(new Error("OPERATION_ABORTED"), { code: "OPERATION_ABORTED", stage });
  if (signal.aborted) { void promise.catch(() => undefined); return Promise.reject(cancelled()); }
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(cancelled());
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)).catch(() => undefined);
  });
}

/** Monotonic, bounded jobs. Dispatch completion is never website verification. */
export class InputSequenceRunner {
  private readonly store: InputJobStore;
  private readonly injectedStore: boolean;
  private readonly records = new Map<string, InputJobMetadata>();
  private readonly live = new Map<string, LiveJob>();
  private readonly pending = new Map<number, LiveJob[]>();
  private readonly running = new Map<number, LiveJob>();
  private ready: Promise<void> | undefined;
  private mutationTail: Promise<void> = Promise.resolve();
  private storageTail: Promise<void> = Promise.resolve();
  private storageFailure: Error | undefined;

  public constructor(private readonly host: InputSequenceHost, options: InputSequenceRunnerOptions = {}) {
    this.store = options.store ?? new ChromeSessionInputJobStore();
    this.injectedStore = options.store !== undefined;
  }

  /** Runtime can gate other mutations while this tab has queued/running work. */
  public isTabBusy(tabId: number): boolean {
    return this.running.has(tabId) || (this.pending.get(tabId)?.length ?? 0) > 0;
  }

  public async start(request: unknown, options: InputSequenceStartOptions = {}): Promise<Record<string, unknown>> {
    const parsed = sequenceStartSchema.safeParse(request);
    if (!parsed.success) throw failure("INVALID_INPUT_SEQUENCE", "input.validate");
    const input = parsed.data;
    const submissionDeadline = options.deadline ?? OperationDeadline.after(INPUT_SEQUENCE_LIMITS.resolveBudgetMs + INPUT_SEQUENCE_LIMITS.storageBudgetMs);
    await this.stage(submissionDeadline, options.signal, "input.initialize", () => this.initialize());
    return this.mutate(async () => {
      submissionDeadline.throwIfExpired("input.claim");
      throwIfAborted(options.signal, "input.claim");
      const existing = this.records.get(input.sequenceId);
      if (existing) {
        this.assertTab(existing, input.tabId);
        if (await this.hash(input.events, existing.context) !== existing.inputHash) throw failure("SEQUENCE_ID_CONFLICT", "input.claim");
        return this.receipt(existing, true);
      }
      this.assertStorage();
      if (this.records.size >= INPUT_SEQUENCE_LIMITS.maxClaims) throw failure("INPUT_CLAIM_CAPACITY", "input.claim");
      const deadline = submissionDeadline;
      const contextResult = contextSchema.safeParse(await this.stage(deadline, options.signal, "input.resolveContext", () => this.host.resolveContext(input.tabId), INPUT_SEQUENCE_LIMITS.resolveBudgetMs));
      if (!contextResult.success) throw failure("INVALID_INPUT_CONTEXT", "input.resolveContext");
      const context = Object.freeze(contextResult.data);
      if (input.tabId !== undefined && input.tabId !== context.tabId) throw failure("INPUT_CONTEXT_MISMATCH", "input.resolveContext");
      await this.stage(deadline, options.signal, "input.validateContext", () => this.host.validateContext(context), INPUT_SEQUENCE_LIMITS.contextCapMs);
      const queue = this.pending.get(context.tabId) ?? [];
      if (queue.length >= INPUT_SEQUENCE_LIMITS.maxPendingPerTab || this.pendingCount() >= INPUT_SEQUENCE_LIMITS.maxPendingTotal) throw failure("INPUT_QUEUE_FULL", "input.queue");
      // Canonical JSON comes only from strict schemas; immutable copies also
      // prevent a host from changing an event after its input hash is claimed.
      const events = input.events.map((event) => {
        const copy = clone(event);
        if (Array.isArray(copy.modifiers)) Object.freeze(copy.modifiers);
        return Object.freeze(copy);
      });
      const metadata: InputJobMetadata = {
        sequenceId: input.sequenceId, inputHash: await this.hash(events, context), context,
        state: "queued", eventCount: events.length, durationMs: events[events.length - 1]!.atMs,
        submittedAt: Date.now(), dispatchedEvents: 0, inputMayHaveBeenDispatched: false,
        cancellationRequested: false, stage: "input.queued", cleanup: { status: "not_required" }, events: [],
      };
      deadline.throwIfExpired("input.claim");
      throwIfAborted(options.signal, "input.claim");
      this.records.set(metadata.sequenceId, metadata);
      // Claim durability precedes both enqueueing and input. A failed/unknown
      // storage write poisons new work rather than enabling a memory fallback.
      try {
        await this.stage(deadline, options.signal, "input.storage.claim", () => this.persist());
        deadline.throwIfExpired("input.queue");
        throwIfAborted(options.signal, "input.queue");
      }
      catch (error) {
        metadata.state = "failed_before_input";
        metadata.error = diagnostic(error, "input.storage.claim", "INPUT_STORE_WRITE_FAILED");
        metadata.stage = metadata.error.stage;
        metadata.finishedAt = Date.now();
        void this.persist().catch(() => undefined);
        throw error;
      }
      if (isTerminal(metadata.state)) return this.receipt(metadata);
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      let finishCleanup!: () => void;
      const cleanupDone = new Promise<void>((resolve) => { finishCleanup = resolve; });
      const job: LiveJob = { metadata, events: Object.freeze(events), controller: new AbortController(), done, finish, cleanupDone, finishCleanup, dispatchInFlight: false };
      this.live.set(metadata.sequenceId, job);
      queue.push(job);
      this.pending.set(context.tabId, queue);
      const receipt = this.receipt(metadata);
      queueMicrotask(() => this.pump());
      return receipt;
    });
  }

  public async status(sequenceId: string, tabId?: number): Promise<Record<string, unknown>> {
    const request = sequenceStatusSchema.safeParse({ sequenceId, ...(tabId === undefined ? {} : { tabId }) });
    if (!request.success) throw failure("INVALID_INPUT_SEQUENCE", "input.status");
    await this.initialize();
    const record = this.requireRecord(sequenceId, tabId);
    return this.receipt(record);
  }

  public async cancel(sequenceId: string, tabId?: number): Promise<Record<string, unknown>> {
    const request = sequenceCancelSchema.safeParse({ sequenceId, ...(tabId === undefined ? {} : { tabId }) });
    if (!request.success) throw failure("INVALID_INPUT_SEQUENCE", "input.cancel");
    await this.initialize();
    // Abort synchronously before waiting for serialized metadata persistence.
    const record = this.requireRecord(sequenceId, tabId);
    this.requestCancellation(record, "USER_CANCELLED");
    await this.persist();
    this.pump();
    return this.receipt(record);
  }

  public async cancelTab(tabId: number, reason: string): Promise<void> {
    if (!Number.isInteger(tabId) || tabId <= 0) throw failure("INVALID_TAB", "input.cancelTab");
    await this.initialize();
    const code = safeCodeSchema.safeParse(reason).success ? reason : "CONTEXT_INVALIDATED";
    const completions: Promise<void>[] = [];
    for (const record of this.records.values()) {
      if (record.context.tabId !== tabId || isTerminal(record.state)) continue;
      const job = this.live.get(record.sequenceId);
      this.requestCancellation(record, code);
      if (job) completions.push(job.cleanupDone);
    }
    await this.persist();
    this.pump();
    // Independent cleanup continues after cancellation; no wait on a cancelled
    // sleep/dispatch or on the original job's exhausted execution deadline.
    if (completions.length) await this.stage(OperationDeadline.after(INPUT_SEQUENCE_LIMITS.cleanupBudgetMs + 500), undefined, "input.cancelTab.cleanup", async () => { await Promise.all(completions); });
  }

  private initialize(): Promise<void> {
    this.ready ??= this.restore();
    return this.ready;
  }
  private async restore(): Promise<void> {
    const value = await this.stage(OperationDeadline.after(INPUT_SEQUENCE_LIMITS.storageBudgetMs), undefined, "input.storage.load", () => this.store.load());
    const parsed = z.array(metadataSchema).max(INPUT_SEQUENCE_LIMITS.maxClaims).safeParse(value);
    if (!parsed.success) throw failure("INPUT_STORE_INVALID", "input.storage.load");
    let changed = false;
    for (const record of parsed.data) {
      if (this.records.has(record.sequenceId)) throw failure("INPUT_STORE_INVALID", "input.storage.load");
      Object.freeze(record.context);
      if (!isTerminal(record.state) || record.cleanup.status === "pending") {
        // A durable claim is consumed even if the previous worker crashed
        // before its first event. Never reconstruct or resume private payloads.
        record.state = "outcome_unknown";
        record.finishedAt = Date.now();
        record.stage = "input.workerRestart";
        record.error = { code: "WORKER_RESTART", stage: record.stage };
        record.cleanup = { status: "unknown" };
        for (const timing of record.events) if (timing.status === "dispatching") timing.status = "possibly_dispatched";
        changed = true;
      }
      this.records.set(record.sequenceId, record);
    }
    if (changed) await this.persist();
  }
  private mutate<T>(callback: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.catch(() => undefined).then(callback);
    this.mutationTail = result.then(() => undefined, () => undefined);
    return result;
  }
  private assertStorage(): void { if (this.storageFailure) throw this.storageFailure; }
  private persist(): Promise<void> {
    const records = clone([...this.records.values()]);
    const work = this.storageTail.then(async () => {
      this.assertStorage();
      try {
        await this.stage(OperationDeadline.after(INPUT_SEQUENCE_LIMITS.storageBudgetMs), undefined, "input.storage.save", () => this.store.save(records));
      } catch {
        // A timed-out write might still complete. Stop accepting new claims and
        // input instead of racing a newer write against that uncertain result.
        this.storageFailure = failure("INPUT_STORE_WRITE_FAILED", "input.storage.save");
        for (const job of [...this.live.values()]) this.requestCancellation(job.metadata, "DURABILITY_UNAVAILABLE");
        throw this.storageFailure;
      }
    });
    this.storageTail = work.catch(() => undefined);
    return work;
  }
  private requireRecord(sequenceId: string, tabId?: number): InputJobMetadata {
    const record = this.records.get(sequenceId);
    if (!record) throw failure("SEQUENCE_NOT_FOUND", "input.status");
    this.assertTab(record, tabId);
    return record;
  }
  private assertTab(record: InputJobMetadata, tabId?: number): void {
    if (tabId !== undefined && tabId !== record.context.tabId) throw failure("INPUT_CONTEXT_MISMATCH", "input.context");
  }
  private receipt(record: InputJobMetadata, duplicate = false): Record<string, unknown> {
    return {
      ...clone(record), status: record.state,
      tabId: record.context.tabId, documentId: record.context.documentId, epoch: record.context.epoch,
      duplicate, inputDispatched: record.dispatchedEvents > 0,
      executionCompleted: record.state === "completed", verified: false,
      websiteOutcome: "not_verified", audibleOutcome: "not_verified",
      durability: this.storageFailure ? "unavailable" : this.store instanceof MemoryInputJobStore ? "memory_only_smoke_check" : this.injectedStore ? "injected_store" : "chrome_storage_session",
      timingClock: "monotonic_offsets_from_execution_start",
      timingDefinition: "host_dispatch_invocation_and_acknowledgement",
      limits: INPUT_SEQUENCE_LIMITS,
    };
  }
  private async hash(events: readonly InputEvent[], context: InputContext): Promise<string> {
    const canonical = events.map((event) => ({ ...event, ...(event.modifiers === undefined ? {} : {
      modifiers: typeof event.modifiers === "number" ? event.modifiers : event.modifiers.reduce((mask, modifier) => mask | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 })[modifier], 0),
    }) }));
    const bytes = new TextEncoder().encode(JSON.stringify({ context: { tabId: context.tabId, documentId: context.documentId, epoch: context.epoch }, events: canonical }));
    const digest = await this.stage(OperationDeadline.after(1_000), undefined, "input.hash", () => crypto.subtle.digest("SHA-256", bytes));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  private pendingCount(): number {
    let count = 0;
    for (const jobs of this.pending.values()) count += jobs.length;
    return count;
  }
  private pump(): void {
    if (this.storageFailure) return;
    for (const [tabId, queue] of this.pending) {
      if (this.running.size >= INPUT_SEQUENCE_LIMITS.maxRunningTabs) return;
      if (this.running.has(tabId)) continue;
      const job = queue.shift();
      if (!queue.length) this.pending.delete(tabId);
      if (!job || isTerminal(job.metadata.state)) continue;
      this.running.set(tabId, job);
      job.metadata.state = "preparing";
      job.metadata.stage = "input.preparing";
      void this.execute(job).catch(() => {
        // execute has its own terminal/persistence handling. This guard must
        // never requeue or replay an unexpectedly rejected job.
        job.metadata.state = "outcome_unknown";
        job.metadata.error = { code: "INPUT_RUNNER_FAILED", stage: "input.runner" };
        job.metadata.finishedAt = Date.now();
      }).finally(() => {
        if (this.running.get(tabId) === job) this.running.delete(tabId);
        this.live.delete(job.metadata.sequenceId);
        job.finishCleanup();
        job.finish();
        queueMicrotask(() => this.pump());
      });
    }
  }
  private requestCancellation(record: InputJobMetadata, reason: string): void {
    if (isTerminal(record.state)) return;
    record.cancellationRequested = true;
    record.cancellationReason ??= reason;
    const job = this.live.get(record.sequenceId);
    job?.controller.abort();
    if (!job || this.running.get(record.context.tabId) !== job) {
      record.state = "cancelled";
      record.stage = "input.cancelled";
      record.finishedAt = Date.now();
      const queue = this.pending.get(record.context.tabId);
      if (queue) {
        const index = queue.findIndex((candidate) => candidate.metadata.sequenceId === record.sequenceId);
        if (index >= 0) queue.splice(index, 1);
        if (!queue.length) this.pending.delete(record.context.tabId);
      }
      this.live.delete(record.sequenceId);
      job?.finishCleanup();
      job?.finish();
    }
  }

  private async execute(job: LiveJob): Promise<void> {
    const record = job.metadata;
    const signal = job.controller.signal;
    let finalState: InputJobMetadata["state"] = "failed_before_input";
    try {
      throwIfAborted(signal, "input.preparing");
      this.assertStorage();
      await this.persist();
      const prepareDeadline = OperationDeadline.after(INPUT_SEQUENCE_LIMITS.resolveBudgetMs);
      record.stage = "input.prepareContext";
      await this.stage(prepareDeadline, signal, record.stage, () => this.host.validateContext(record.context), INPUT_SEQUENCE_LIMITS.contextCapMs);
      throwIfAborted(signal, "input.preparing");
      record.state = "running";
      record.stage = "input.running";
      // Persist the running intent before creating the execution timeline and
      // before any dispatch. A restarted worker reports unknown, never resumes.
      await this.persist();
      throwIfAborted(signal, "input.running");
      let base = performance.now();
      let slipped = 0;
      record.startedAt = Date.now();
      const deadline = OperationDeadline.after(record.durationMs + INPUT_SEQUENCE_LIMITS.maxLatenessMs + INPUT_SEQUENCE_LIMITS.dispatchCapMs);
      let previousOffset: number | undefined;
      let previousFinishedAt = base;
      for (const [index, event] of job.events.entries()) {
        this.assertStorage();
        throwIfAborted(signal, "input.schedule");
        deadline.throwIfExpired("input.schedule");
        // Equal offsets are ordered chord events. When a slow page overruns the next
        // onset, the rest of the timeline moves back: rushing to catch up would ruin
        // the rhythm, and stopping would lose the tune over one slow first note.
        const overrun = previousOffset !== undefined && event.atMs > previousOffset ? previousFinishedAt - (base + event.atMs) : 0;
        if (overrun > 0) {
          if (slipped + overrun > INPUT_SEQUENCE_LIMITS.maxLatenessMs) this.missedTiming(record, index, event, base);
          slipped += overrun;
          base += overrun;
        }
        const due = base + event.atMs;
        record.stage = "input.schedule";
        await this.waitUntil(due, deadline, signal);
        record.stage = "input.eventContext";
        await this.stage(deadline, signal, record.stage, () => this.host.validateContext(record.context), INPUT_SEQUENCE_LIMITS.contextCapMs);
        throwIfAborted(signal, "input.dispatch");
        deadline.throwIfExpired("input.dispatch");
        this.assertStorage();
        if (performance.now() - due > INPUT_SEQUENCE_LIMITS.maxLatenessMs) this.missedTiming(record, index, event, base);
        let began = performance.now();
        const timing: InputEventTiming = {
          index, type: event.type, scheduledAtMs: event.atMs, dispatchStartedAtMs: began - base,
          latenessMs: Math.max(0, began - due), status: "dispatching",
        };
        record.events.push(timing);
        const priorDisposition = record.inputMayHaveBeenDispatched;
        record.inputMayHaveBeenDispatched = true;
        record.stage = "input.dispatch";
        job.dispatchInFlight = true;
        try {
          await this.stage(deadline, signal, record.stage, (dispatchSignal) => {
            // Recheck at the last local boundary. The host must also honor this
            // signal immediately before sending its bounded CDP event.
            throwIfAborted(dispatchSignal, "input.dispatch");
            deadline.throwIfExpired("input.dispatch");
            began = performance.now();
            if (began - due > INPUT_SEQUENCE_LIMITS.maxLatenessMs) throw failure("INPUT_TIMING_MISSED", "input.timing");
            timing.dispatchStartedAtMs = began - base;
            timing.latenessMs = Math.max(0, began - due);
            return this.host.dispatch(record.context, event, dispatchSignal);
          }, INPUT_SEQUENCE_LIMITS.dispatchCapMs);
          record.dispatchedEvents += 1;
          timing.status = "dispatched";
        } catch (error) {
          const definitelyPreInput = error instanceof Error && "inputMayHaveBeenDispatched" in error && error.inputMayHaveBeenDispatched === false;
          record.inputMayHaveBeenDispatched = priorDisposition || !definitelyPreInput;
          timing.status = definitelyPreInput ? "failed_before_input" : "possibly_dispatched";
          timing.error = diagnostic(error, "input.dispatch");
          throw error;
        } finally {
          job.dispatchInFlight = false;
          previousFinishedAt = performance.now();
          timing.dispatchFinishedAtMs = previousFinishedAt - base;
          timing.durationMs = previousFinishedAt - began;
        }
        previousOffset = event.atMs;
      }
      finalState = "completed";
      record.stage = "input.cleanup";
    } catch (error) {
      record.error = diagnostic(error, record.stage);
      record.stage = record.error.stage;
      const uncertainDispatch = record.events.some((event) => event.status === "possibly_dispatched" || event.status === "dispatching");
      finalState = record.cancellationRequested && !uncertainDispatch ? "cancelled" : record.inputMayHaveBeenDispatched ? "outcome_unknown" : "failed_before_input";
    } finally {
      await this.cleanup(job);
      if (finalState === "completed" && (record.cleanup.status === "failed" || record.cleanup.status === "skipped_invalid_context")) {
        finalState = "outcome_unknown";
        record.error = record.cleanup.error ?? { code: "INPUT_CLEANUP_FAILED", stage: "input.cleanup" };
        record.stage = record.error.stage;
      } else if (finalState === "completed") record.stage = "input.completed";
      // A terminal snapshot always includes a settled cleanup result. Retain the
      // running/preparing state while cancellation cleanup is still in flight.
      record.state = finalState;
      job.finishCleanup();
      record.finishedAt = Date.now();
      try { await this.persist(); }
      catch (error) {
        record.error = diagnostic(error, "input.storage.complete", "INPUT_STORE_WRITE_FAILED");
        record.stage = record.error.stage;
        if (record.inputMayHaveBeenDispatched) record.state = "outcome_unknown";
      }
    }
  }

  private missedTiming(record: InputJobMetadata, index: number, event: InputEvent, base: number): never {
    record.events.push({
      index, type: event.type, scheduledAtMs: event.atMs,
      latenessMs: Math.max(0, performance.now() - base - event.atMs), status: "timing_missed",
      error: { code: "INPUT_TIMING_MISSED", stage: "input.timing" },
    });
    throw failure("INPUT_TIMING_MISSED", "input.timing");
  }
  private async cleanup(job: LiveJob): Promise<void> {
    const record = job.metadata;
    if (!record.inputMayHaveBeenDispatched) { record.cleanup = { status: "not_required" }; return; }
    const began = performance.now();
    const deadline = OperationDeadline.after(INPUT_SEQUENCE_LIMITS.cleanupBudgetMs);
    record.cleanup = { status: "pending" };
    let contextValid = false;
    try {
      // Job cancellation/deadline is intentionally not used by cleanup. The
      // context must still be valid; releasing into a replacement document is
      // not a legitimate recovery action.
      await this.stage(deadline, undefined, "input.cleanup.context", () => this.host.validateContext(record.context), Math.min(500, INPUT_SEQUENCE_LIMITS.contextCapMs));
      contextValid = true;
      await this.stage(deadline, undefined, "input.cleanup.release", () => this.host.release(record.context));
      record.cleanup.status = "completed";
    } catch (error) {
      record.cleanup.status = contextValid ? "failed" : "skipped_invalid_context";
      record.cleanup.error = diagnostic(error, contextValid ? "input.cleanup.release" : "input.cleanup.context", "INPUT_CLEANUP_FAILED");
    } finally { record.cleanup.durationMs = performance.now() - began; }
  }
  private async waitUntil(at: number, deadline: OperationDeadline, signal: AbortSignal): Promise<void> {
    while (performance.now() < at) {
      throwIfAborted(signal, "input.schedule");
      await this.stage(deadline, signal, "input.schedule", (waitSignal) => new Promise<void>((resolve, reject) => {
        const abort = (): void => { clearTimeout(timer); reject(failure("OPERATION_ABORTED", "input.schedule")); };
        const timer = setTimeout(() => { waitSignal.removeEventListener("abort", abort); resolve(); }, Math.max(1, Math.ceil(at - performance.now())));
        waitSignal.addEventListener("abort", abort, { once: true });
        if (waitSignal.aborted) abort();
      }));
    }
  }
  private async stage<T>(
    deadline: OperationDeadline, signal: AbortSignal | undefined, stage: string,
    callback: (signal: AbortSignal) => Promise<T>, capMs?: number,
  ): Promise<T> {
    deadline.throwIfExpired(stage);
    throwIfAborted(signal, stage);
    let original: unknown;
    try {
      return await deadline.run(stage, (deadlineSignal) => {
        const controller = new AbortController();
        const abort = (): void => controller.abort();
        signal?.addEventListener("abort", abort, { once: true });
        deadlineSignal.addEventListener("abort", abort, { once: true });
        if (signal?.aborted || deadlineSignal.aborted) abort();
        const work = Promise.resolve().then(() => {
          deadline.throwIfExpired(stage);
          throwIfAborted(controller.signal, stage);
          return callback(controller.signal);
        });
        return abortable(work, controller.signal, stage).catch((error: unknown) => { original = error; throw error; }).finally(() => {
          signal?.removeEventListener("abort", abort);
          deadlineSignal.removeEventListener("abort", abort);
        });
      }, capMs);
    } catch (error) {
      // Retain an explicit host pre-input disposition, while preserving the
      // deadline's own timeout when a CDP/host promise is still unresolved.
      if (original !== undefined && diagnostic(error, stage).code !== "OPERATION_TIMEOUT") throw original;
      throw error;
    }
  }
}
