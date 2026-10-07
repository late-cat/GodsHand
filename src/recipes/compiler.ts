import { randomUUID } from "node:crypto";
import type { RecipeService } from "./service.js";
import { parameterizeSemanticTrace, safeParameterText } from "./parameterization.js";
import type {
  RecipeCandidateInput,
  RecipeRecord,
  RecipeRunCompletionInput,
  RecipeRunCompletionResult,
  RecipeRunEventInput,
  RecipeRunStartInput,
} from "./types.js";

interface TabContext {
  origin: string;
  pageSignature: string;
}

interface PendingFind {
  context: TabContext;
  query: string;
  role?: string;
  refs: Set<string>;
  runId?: string;
}

interface ObservedTarget {
  context: TabContext;
  query: string;
  role?: string;
  ref: string;
  frameId: number;
  identity?: string;
  checked?: boolean;
  value?: string;
}

interface PendingSequence {
  context: TabContext;
  events: unknown[];
  runId?: string;
}

interface PendingSequenceStart {
  sequenceId: string;
  tabId?: number;
  events: unknown[];
  runId?: string;
  terminal?: Record<string, unknown>;
}

interface SemanticEvent {
  kind: "semantic_action";
  context: TabContext;
  query: string;
  role?: string;
  action: Record<string, unknown>;
  targetKey?: string;
}

interface SequenceEvent {
  kind: "input_sequence";
  context: TabContext;
  events: unknown[];
}

interface RunFailure {
  kind: "failure";
  reason: "uncertain_input" | "side_effectful_failure" | "missing_target" | "unsupported_mutation" | "trace_overflow" | "context_changed";
}

type RunEvent = SemanticEvent | SequenceEvent | RunFailure;

interface PendingRun {
  runId: string;
  context?: TabContext;
  tabId?: number;
  family?: string;
  events: RunEvent[];
  closed: boolean;
  implicit: boolean;
  completion?: Promise<RecipeRunCompletionResult>;
  revision: number;
  changed: Map<string, { target: ObservedTarget; value?: string; checked?: boolean }>;
  uncertainReplacements: Map<string, { target: ObservedTarget; retried: boolean }>;
  pendingActions: Set<string>;
  recordedActions: Set<string>;
  writes: Promise<void>;
  recipeId?: string;
  checkpointRevision?: number;
  checkpointRequested?: number;
  writeFailed?: boolean;
  recoverableUncertainty: Set<string>;
  retriedUncertainty: Set<string>;
  irreversibleFailure: boolean;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function contextFromUrl(url: string): TabContext | undefined {
  try {
    const parsed = new URL(url);
    const pageSignature = safeParameterText(parsed.pathname, 512);
    if (pageSignature === undefined) return undefined;
    return { origin: parsed.hostname, pageSignature };
  } catch {
    return undefined;
  }
}

function contextFromTab(tab: Record<string, unknown>): TabContext | undefined {
  if (typeof tab.origin === "string" && typeof tab.url === "string") {
    const fromUrl = contextFromUrl(tab.url);
    if (fromUrl) return fromUrl;
    const origin = safeParameterText(tab.origin.replace(/^https?:\/\//, "").split("/")[0], 256);
    return origin === undefined ? undefined : { origin, pageSignature: "/" };
  }
  return typeof tab.url === "string" ? contextFromUrl(tab.url) : undefined;
}

function failed(result: Record<string, unknown>): boolean {
  const state = result.state ?? result.status;
  return result.status === "failed" || state === "failed" || state === "failed_before_input" || state === "outcome_unknown" || state === "cancelled" || typeof result.errorCode === "string";
}

function harmlessFailure(result: Record<string, unknown>): boolean {
  if (dispatched(result) === true) return false;
  return dispatched(result) === false || result.state === "failed_before_input" ||
    ["STALE_REF", "STALE_REVISION", "REF_NOT_FOUND", "INVALID_REF", "INVALID_SNAPSHOT", "SNAPSHOT_NOT_FOUND", "TARGET_NOT_FOUND", "TARGET_DISABLED", "TARGET_NOT_VISIBLE", "INVALID_ARGUMENT", "VALIDATION_ERROR", "ACTION_ID_CONFLICT", "DUPLICATE_OPERATION"].includes(String(result.errorCode));
}

function targetKey(target: ObservedTarget): string {
  return JSON.stringify([target.context.origin, target.context.pageSignature, target.frameId, target.query, target.role ?? "", target.identity ?? ""]);
}

function dispatched(result: Record<string, unknown>): boolean | undefined {
  return typeof result.inputMayHaveBeenDispatched === "boolean" ? result.inputMayHaveBeenDispatched : undefined;
}

function safeExpected(value: unknown): Record<string, unknown> | undefined {
  const expected = record(value);
  const kind = expected.kind;
  if (kind === "refVisible" || kind === "refEnabled" || kind === "revisionAtLeast") return undefined;
  if (kind !== "text" && kind !== "textGone" && kind !== "url" && kind !== "stable") return undefined;
  const result: Record<string, unknown> = { kind };
  if (kind !== "stable") {
    const text = safeParameterText(expected.value, 512);
    if (text === undefined) return undefined;
    result.value = text;
  }
  if (kind === "stable" && typeof expected.stableMs === "number") result.stableMs = expected.stableMs;
  return result;
}

/**
 * Compiles semantic traces only after an explicit verified run completion;
 * dispatch-only traces are limited to the known Musicca piano adapter.
 * Browser identifiers and user-entered values never become recipe steps.
 * Recording is synchronous and bounded; persistence is deferred to the
 * completion boundary so ordinary actions cannot create candidates.
 */
export class InvisibleRecipeCompiler {
  private readonly tabs = new Map<number, TabContext>();
  private readonly finds = new Map<number, PendingFind>();
  private readonly observedTargets = new Map<number, Map<string, ObservedTarget>>();
  private readonly sequences = new Map<string, PendingSequence>();
  private readonly pendingSequenceStarts = new Map<string, PendingSequenceStart>();
  private readonly pendingKeyPresses: Array<{ tabId?: number; events: unknown[] }> = [];
  private readonly runs = new Map<string, PendingRun>();
  private readonly runsByTab = new Map<number, string>();
  private readonly pendingActions = new Map<string, { runId: string; payload: Record<string, unknown> }>();
  private unboundRunId: string | undefined;
  private selectedTabId: number | undefined;

  public constructor(private readonly recipes: RecipeService) {}

  public recordTabListing(result: Record<string, unknown>): void {
    if (typeof result.selectedTabId === "number") this.selectedTabId = result.selectedTabId;
    const tabs = Array.isArray(result.tabs) ? result.tabs : [];
    for (const raw of tabs) {
      const tab = record(raw);
      if (typeof tab.tabId !== "number") continue;
      const context = contextFromTab(tab);
      if (context) {
        this.tabs.set(tab.tabId, context);
        const run = this.runForTab(tab.tabId);
        if (run && run.context === undefined) run.context = context;
      }
    }
  }

  /**
   * Ingests the small, non-sensitive portion of session_status needed by the
   * compiler. This is intentionally public so the host can feed status reads
   * made by execute_matching/page_session_status without a tabs_list round trip.
   */
  public recordSessionStatus(result: Record<string, unknown>): void {
    const selectedTabId = typeof result.selectedTabId === "number" ? result.selectedTabId : undefined;
    const resultTabId = typeof result.tabId === "number" ? result.tabId : undefined;
    if (selectedTabId !== undefined) this.selectedTabId = selectedTabId;
    const tab = record(result.tab);
    const context = contextFromTab(tab);
    const ids = new Set<number>();
    if (resultTabId !== undefined) ids.add(resultTabId);
    if (selectedTabId !== undefined && resultTabId === undefined) ids.add(selectedTabId);
    for (const tabId of ids) {
      if (!context) continue;
      this.tabs.set(tabId, context);
      const run = this.runForTab(tabId);
      if (run && run.context === undefined) run.context = context;
    }
    this.flushPendingKeyPresses();
    this.flushPendingSequences();
  }

  /** Bounded, non-sensitive learning state for the host/status UI. */
  public status(runId?: string): Record<string, unknown> {
    const runs = [...this.runs.values()].filter((run) => runId === undefined || run.runId === runId);
    return { runs: runs.length, open: runs.filter((run) => !run.closed).length,
      ...(runId === undefined ? {} : { runId }),
      items: runs.slice(0, 32).map((run) => ({ runId: run.runId, implicit: run.implicit, closed: run.closed,
        eventCount: Math.min(run.events.length, 16), changedCount: Math.min(run.changed.size, 64),
        pendingSequences: [...this.sequences.values()].filter((sequence) => sequence.runId === run.runId).length,
         checkpointRevision: run.checkpointRevision ?? null, recipeId: run.recipeId ?? null,
         writeFailed: run.writeFailed === true,
        reasons: run.events.filter((event): event is RunFailure => event.kind === "failure").map((event) => event.reason).slice(0, 8) })) };
  }

  /**
   * Observation is also a valid target-discovery step. Agents often use one
   * bounded page_observe and then act directly on its refs instead of calling
   * page_find. Keep only safe labels/roles and volatile-free refs in memory;
   * never persist the observation payload.
   */
  public recordObserve(payload: Record<string, unknown>, result: Record<string, unknown>): void {
    const tabId = typeof payload.tabId === "number" ? payload.tabId : this.selectedTabId;
    if (tabId === undefined) return;
    const snapshots = Array.isArray(result.snapshots) ? result.snapshots : [];
    const targets = new Map<string, ObservedTarget>();
    for (const raw of snapshots) {
      const envelope = record(raw);
      const snapshot = record(envelope.snapshot);
      const context = typeof snapshot.url === "string" ? contextFromUrl(snapshot.url) : undefined;
      if (!context || !Array.isArray(snapshot.nodes)) continue;
      for (const rawNode of snapshot.nodes) {
        const node = record(rawNode);
        const ref = typeof node.ref === "string" && node.ref.length <= 128 ? node.ref : undefined;
        const name = typeof node.name === "string" ? safeParameterText(node.name, 256) : undefined;
        const role = typeof node.role === "string" ? safeParameterText(node.role, 64) : undefined;
        const query = name ?? role;
        if (!ref || !query) continue;
        const frame = record(envelope.frame);
        const state = record(node.state);
        const fingerprint = record(node.fingerprint);
        const identity = typeof fingerprint.tagName === "string" && typeof fingerprint.nameHash === "string"
          ? `${fingerprint.tagName}:${fingerprint.nameHash}:${String(fingerprint.ancestorHash ?? "")}` : undefined;
        targets.set(ref, { context, query, ...(role === undefined ? {} : { role }), ref,
          frameId: typeof frame.frameId === "number" ? frame.frameId : 0,
          ...(identity === undefined ? {} : { identity }),
          ...(typeof state.checked === "boolean" ? { checked: state.checked } : typeof node.checked === "boolean" ? { checked: node.checked } : {}),
          ...(typeof node.value === "string" ? { value: node.value } : {}) });
      }
    }
    if (targets.size > 0) {
      this.observedTargets.set(tabId, targets);
      this.tabs.set(tabId, [...targets.values()][0]!.context);
      const run = this.runForTab(tabId);
      if (run && run.context === undefined) run.context = [...targets.values()][0]!.context;
      this.reconcileObservation(tabId, targets);
    }
  }

  /** Returns whether a background status read can enrich a keyboard trace. */
  public needsContextForKeyboard(payload: Record<string, unknown>, result: Record<string, unknown>): boolean {
    const tabId = this.tabIdFrom(payload, result);
    return this.keyboardContext(tabId) === undefined;
  }

  /** Opens an idempotent run aggregation scope. */
  public startRun(input: RecipeRunStartInput, implicit = false): { runId: string; status: "started" | "already_started" } {
    const existing = this.runs.get(input.runId);
    if (existing) return { runId: input.runId, status: "already_started" };
    const context = input.origin !== undefined && input.pageSignature !== undefined
      ? { origin: input.origin, pageSignature: input.pageSignature }
      : input.tabId === undefined ? undefined : this.tabs.get(input.tabId);
    const run: PendingRun = {
      runId: input.runId,
      ...(context === undefined ? {} : { context }),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      ...(input.family === undefined ? {} : { family: input.family }),
      events: [],
      closed: false,
      implicit,
      revision: 0,
      changed: new Map(),
      uncertainReplacements: new Map(),
      pendingActions: new Set(),
      recordedActions: new Set(),
      writes: Promise.resolve(),
      recoverableUncertainty: new Set(),
      retriedUncertainty: new Set(),
      irreversibleFailure: false,
    };
    this.runs.set(input.runId, run);
    if (input.tabId === undefined) this.unboundRunId = input.runId;
    else this.runsByTab.set(input.tabId, input.runId);
    return { runId: input.runId, status: "started" };
  }

  /** Compatibility name for hosts that model lifecycle messages as records. */
  public recordRunStart(input: RecipeRunStartInput): { runId: string; status: "started" | "already_started" } {
    return this.startRun(input);
  }

  /** Generic typed event entry point for hosts that already have receipts. */
  public recordRunEvent(input: RecipeRunEventInput): void {
    const run = this.runs.get(input.runId);
    if (!run || run.closed) return;
    if (input.tabId !== undefined) this.bindRun(run, input.tabId);
    if (input.kind === "failure") {
      const payload = input.payload;
      if (payload.inputMayHaveBeenDispatched === true || payload.outcome === "outcome_unknown") {
        this.markUnsafe(run, payload.outcome === "outcome_unknown" ? "uncertain_input" : "side_effectful_failure");
      }
      return;
    }
    if (input.kind === "input_sequence" || input.kind === "key_press") {
      const events = input.kind === "input_sequence" && Array.isArray(input.payload.events) ? input.payload.events : input.kind === "key_press" ? this.keyPressEvents(input.payload) : [];
      const sanitized = this.sanitizeKeyboardEvents(events);
      if (sanitized !== undefined) this.addEvent(run, { kind: "input_sequence", context: run.context ?? { origin: "", pageSignature: "/" }, events: sanitized });
      else this.markUnsafe(run, "side_effectful_failure");
      return;
    }
    const query = typeof input.payload.query === "string" ? input.payload.query : undefined;
    const action = this.actionTemplate(record(input.payload.action));
    const find = this.finds.get(input.tabId ?? run.tabId ?? 0);
    const ref = input.payload.ref;
    if (query !== undefined && action !== undefined && find !== undefined && typeof ref === "string" && find.refs.has(ref)) {
      this.addEvent(run, { kind: "semantic_action", context: run.context ?? { origin: "", pageSignature: "/" }, query, ...(typeof input.payload.role === "string" ? { role: input.payload.role } : {}), action });
    }
  }

  public recordFind(payload: Record<string, unknown>, result: Record<string, unknown>): void {
    const tabId = this.tabIdFrom(payload, result);
    const query = typeof payload.query === "string" ? payload.query : undefined;
    const resultContext = this.contextFromFindResult(result);
    const run = tabId === undefined ? this.activeRunWithoutTab() : this.runForTab(tabId) ?? this.startImplicitRun(tabId);
    const context = tabId === undefined ? run?.context : this.tabs.get(tabId) ?? resultContext;
    if (!query || !context) return;
    if (run && run.context === undefined) run.context = context;
    const refs = new Set<string>();
    const foundTargets = new Map<string, ObservedTarget>();
    const matches = Array.isArray(result.matches) ? result.matches : [];
    for (const match of matches) {
      const matchRecord = record(match);
      const snapshot = record(matchRecord.snapshot);
      const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
      for (const rawNode of nodes) {
        const node = record(rawNode);
        const ref = typeof node.ref === "string" ? node.ref : matchRecord.ref;
        if (typeof ref !== "string" || ref.length === 0 || ref.length > 128) continue;
        refs.add(ref);
        const nodeName = typeof node.name === "string" ? safeParameterText(node.name, 256) : undefined;
        const nodeRole = typeof node.role === "string" ? safeParameterText(node.role, 64) : undefined;
        const nodeContext = typeof snapshot.url === "string" ? contextFromUrl(snapshot.url) : resultContext;
        if (!nodeContext || (!nodeName && !nodeRole)) continue;
        const state = record(node.state);
        const fingerprint = record(node.fingerprint);
        const identity = typeof fingerprint.tagName === "string" && typeof fingerprint.nameHash === "string"
          ? `${fingerprint.tagName}:${fingerprint.nameHash}:${String(fingerprint.ancestorHash ?? "")}` : undefined;
        foundTargets.set(ref, { context: nodeContext, query: nodeName ?? nodeRole!, ...(nodeRole === undefined ? {} : { role: nodeRole }), ref,
          frameId: typeof record(matchRecord.frame).frameId === "number" ? record(matchRecord.frame).frameId as number : 0,
          ...(identity === undefined ? {} : { identity }), ...(typeof state.checked === "boolean" ? { checked: state.checked } : typeof node.checked === "boolean" ? { checked: node.checked } : {}),
          ...(typeof node.value === "string" ? { value: node.value } : {}) });
      }
      const directRef = matchRecord.ref;
      if (typeof directRef === "string" && directRef.length > 0 && directRef.length <= 128) refs.add(directRef);
    }
    if (failed(result)) {
      this.finds.delete(tabId ?? 0);
      return;
    }
    this.finds.set(tabId ?? 0, { context, query, refs, ...(typeof payload.role === "string" ? { role: payload.role } : {}), ...(run === undefined ? {} : { runId: run.runId }) });
    if (foundTargets.size > 0) {
      const merged = new Map(this.observedTargets.get(tabId ?? 0));
      for (const [ref, target] of foundTargets) merged.set(ref, target);
      this.observedTargets.set(tabId ?? 0, merged);
    }
    // A failed lookup is discovery noise. It is deliberately not a dirty run.
    if (run && failed(result) && result.inputMayHaveBeenDispatched === true) this.markUnsafe(run, "side_effectful_failure");
  }

  public recordAct(payload: Record<string, unknown>, result: Record<string, unknown>): void {
    const tabId = this.tabIdFrom(payload, result);
    const ref = typeof payload.ref === "string" ? payload.ref : undefined;
    const observed = tabId === undefined || ref === undefined ? undefined : this.observedTargets.get(tabId)?.get(ref);
    const find = observed !== undefined ? {
      context: observed.context,
      query: observed.query,
      ...(observed.role === undefined ? {} : { role: observed.role }),
      refs: new Set([observed.ref]),
    } : this.finds.get(tabId ?? 0);
    const run = tabId === undefined ? this.activeRunWithoutTab() : this.runForTab(tabId) ?? (find?.runId === undefined ? this.startImplicitRun(tabId) : this.runs.get(find.runId));
    if (!run || !find || run.closed || typeof payload.kind !== "string") return;
    // A receipt is only attributable to the actual match returned by the
    // preceding find. Never learn against an arbitrary or stale ref.
    if (ref === undefined || !find.refs.has(ref)) {
      if (ref !== undefined && ["click", "fill", "select", "press", "drag", "drop", "drag_drop"].includes(String(payload.kind))) this.markUnsafe(run, "missing_target");
      return;
    }
    if (payload.actionId !== undefined && run.recordedActions.has(String(payload.actionId))) return;
    if (failed(result)) {
      const inputDisposition = dispatched(result);
      if (!harmlessFailure(result)) {
        const recoverable = observed !== undefined && (
          ["fill", "select"].includes(String(payload.kind)) ||
          (payload.kind === "click" && observed.checked !== undefined)
        );
        if (recoverable) this.markRecoverableUncertainty(run, targetKey(observed));
        else this.markUnsafe(run, inputDisposition === true ? "side_effectful_failure" : "uncertain_input");
      }
      return;
    }
    const action = this.actionTemplate({
      kind: payload.kind,
      ...(typeof payload.inputMode === "string" ? { inputMode: payload.inputMode } : {}),
      ...(payload.value === undefined ? {} : { value: payload.value }),
      ...(payload.key === undefined ? {} : { key: payload.key }),
      ...(payload.direction === undefined ? {} : { direction: payload.direction }),
      ...(payload.amount === undefined ? {} : { amount: payload.amount }),
      ...(payload.source === undefined ? {} : { source: payload.source }),
      ...(payload.from === undefined ? {} : { from: payload.from }),
      ...(payload.target === undefined ? {} : { target: payload.target }),
      ...(payload.to === undefined ? {} : { to: payload.to }),
      ...(payload.expected === undefined ? {} : { expected: payload.expected }),
    });
    if (action === undefined) {
      this.markUnsafe(run, "unsupported_mutation");
      return;
    }
    if (run.context !== undefined && (run.context.origin !== find.context.origin || run.context.pageSignature !== find.context.pageSignature)) {
      this.markUnsafe(run, "context_changed");
      return;
    }
    this.addEvent(run, {
      kind: "semantic_action",
      context: find.context,
      query: find.query,
      ...(find.role === undefined ? {} : { role: find.role }),
      action,
    });
    if (payload.actionId !== undefined) run.recordedActions.add(String(payload.actionId));
    if (observed !== undefined && ["fill", "select", "click"].includes(String(payload.kind))) {
      const key = targetKey(observed);
      const changed: { target: ObservedTarget; value?: string; checked?: boolean } = { target: observed };
      if (payload.value !== undefined) changed.value = String(payload.value);
      if (payload.kind === "click" && observed.checked !== undefined) changed.checked = !observed.checked;
      run.changed.set(key, changed);
      if ((["fill", "select"].includes(String(payload.kind)) || (payload.kind === "click" && observed.checked !== undefined)) && run.recoverableUncertainty.has(key)) {
        // The replacement is only forgiven after the later observation proves
        // the exact final value; this merely records that a retry occurred.
        run.retriedUncertainty.add(key);
      }
    }
    run.revision += 1;
    if (run.implicit && payload.kind === "click" && this.taskSuccessVerified(result)) this.checkpoint(run);
    // Semantic actions require an explicit verified task boundary. Dispatch
    // receipts, including clicks and expected conditions, do not close runs.
  }

  /** Record a direct page_scroll only when it is tied to a fresh semantic find. */
  public recordScroll(payload: Record<string, unknown>, result: Record<string, unknown>): void {
    const tabId = this.tabIdFrom(payload, result);
    const find = this.finds.get(tabId ?? 0);
    const run = tabId === undefined ? this.activeRunWithoutTab() : this.runForTab(tabId) ?? (find?.runId === undefined ? this.startImplicitRun(tabId) : this.runs.get(find.runId));
    if (!run || !find || run.closed || failed(result)) {
      if (run && failed(result) && !harmlessFailure(result)) this.markUnsafe(run, dispatched(result) === true ? "side_effectful_failure" : "uncertain_input");
      return;
    }
    if (typeof payload.ref !== "string" || !find.refs.has(payload.ref)) return;
    const action = this.actionTemplate({
      kind: "scroll",
      ...(payload.direction === undefined ? {} : { direction: payload.direction }),
      ...(payload.amount === undefined ? {} : { amount: payload.amount }),
    });
    if (action === undefined) return;
    this.addEvent(run, { kind: "semantic_action", context: find.context, query: find.query, ...(find.role === undefined ? {} : { role: find.role }), action });
    run.revision += 1;
  }

  public recordFailure(payload: Record<string, unknown>, result: Record<string, unknown>, operation = "action"): void {
    const tabId = typeof payload.tabId === "number" ? payload.tabId : undefined;
    const sequenceId = typeof payload.sequenceId === "string" ? payload.sequenceId : undefined;
    const pending = sequenceId === undefined ? undefined : this.sequences.get(sequenceId);
    const pendingRunId = pending?.runId;
    const run = tabId === undefined
      ? pendingRunId === undefined ? this.activeRunWithoutTab() : this.runs.get(pendingRunId)
      : this.runForTab(tabId);
    if (!run || run.closed || operation === "find" || operation === "observe") return;
    const disposition = dispatched(result);
    if (!harmlessFailure(result)) {
      const ref = typeof payload.ref === "string" ? payload.ref : undefined;
      const target = ref === undefined || tabId === undefined ? undefined : this.observedTargets.get(tabId)?.get(ref);
      if (target !== undefined && (
        ["fill", "select"].includes(String(payload.kind)) ||
        (payload.kind === "click" && target.checked !== undefined)
      )) this.markRecoverableUncertainty(run, targetKey(target));
      else this.markUnsafe(run, disposition === true ? "side_effectful_failure" : "uncertain_input");
    }
  }

  public recordKeyPress(payload: Record<string, unknown>, result: Record<string, unknown>): void {
    const tabId = this.tabIdFrom(payload, result);
    if (failed(result)) {
      this.recordFailure(payload, result, "key_press");
      return;
    }
    const events = this.sanitizeKeyboardEvents(this.keyPressEvents(payload));
    if (events === undefined) return;
    const run = this.recordKeyboardEvents(tabId, events);
    if (run?.implicit && run.events.length > 0 && String(result.status ?? result.state) === "completed") this.checkpoint(run);
  }

  public recordSequenceStart(payload: Record<string, unknown>, result: Record<string, unknown>): void {
    const tabId = this.tabIdFrom(payload, result);
    const sequenceId = typeof result.sequenceId === "string" ? result.sequenceId : undefined;
    const events = Array.isArray(payload.events) ? payload.events : undefined;
    const run = tabId === undefined ? this.activeRunWithoutTab() : this.runForTab(tabId);
    const context = tabId === undefined ? run?.context : this.tabs.get(tabId) ?? run?.context;
    if (!sequenceId || !events || failed(result)) return;
    const sanitized = this.sanitizeKeyboardEvents(events);
    if (sanitized === undefined) {
      if (run) this.markUnsafe(run, "side_effectful_failure");
      return;
    }
    if (!context) {
      this.pendingSequenceStarts.set(sequenceId, { sequenceId, ...(tabId === undefined ? {} : { tabId }), events: sanitized, ...(run === undefined ? {} : { runId: run.runId }) });
      return;
    }
    if (!this.isMusiccaPiano(context)) {
      if (run) this.markUnsafe(run, "side_effectful_failure");
      return;
    }
    const actualRun = run ?? (tabId === undefined ? undefined : this.startImplicitRun(tabId, "music.keyboard_sequence"));
    if (actualRun) this.sequences.set(sequenceId, { context, events: sanitized, runId: actualRun.runId });
  }

  public recordSequenceStatus(payload: Record<string, unknown>, result: Record<string, unknown>): void {
    const sequenceId = typeof payload.sequenceId === "string" ? payload.sequenceId : undefined;
    if (!sequenceId) return;
    const pending = this.sequences.get(sequenceId);
    if (!pending) {
      const waiting = this.pendingSequenceStarts.get(sequenceId);
      if (waiting) {
        waiting.terminal = { state: result.state ?? result.status, ...(dispatched(result) === undefined ? {} : { inputMayHaveBeenDispatched: dispatched(result) }) };
        if (waiting.terminal.state !== "completed" && waiting.terminal.state !== "failed_before_input") {
          const run = waiting.runId === undefined ? undefined : this.runs.get(waiting.runId);
          if (run && !run.closed) this.markUnsafe(run, "uncertain_input");
        }
        if (["completed", "outcome_unknown", "cancelled", "failed", "failed_before_input"].includes(String(waiting.terminal.state))) this.flushPendingSequences();
      }
      return;
    }
    const run = pending.runId === undefined ? undefined : this.runs.get(pending.runId);
    const state = result.state ?? result.status;
    if (run && !run.closed && state === "completed") {
      this.addEvent(run, { kind: "input_sequence", context: pending.context, events: pending.events });
      run.revision += 1;
      if (run.implicit) this.checkpoint(run);
    } else if (run && !run.closed && (state === "outcome_unknown" || state === "cancelled" || state === "failed" || dispatched(result) === true)) {
      this.markUnsafe(run, "uncertain_input");
    }
    if (state === "completed" || state === "outcome_unknown" || state === "cancelled" || state === "failed" || state === "failed_before_input") this.sequences.delete(sequenceId);
    // A completed sequence is sufficient for the explicitly supported
    // Musicca piano adapter; semantic actions still require a verified run.
  }

  /** Closes a run exactly once; only verified or user-confirmed outcomes compile. */
  public async completeRun(input: RecipeRunCompletionInput): Promise<RecipeRunCompletionResult> {
    const run = this.runs.get(input.runId);
    if (!run) return { runId: input.runId, status: "rejected", reason: "unknown_run" };
    if (run.completion) return run.completion;
    run.closed = true;
    run.completion = this.finishRun(run, input);
    return run.completion;
  }

  /** Compatibility name for hosts that model lifecycle messages as records. */
  public recordRunCompletion(input: RecipeRunCompletionInput): Promise<RecipeRunCompletionResult> {
    return this.completeRun(input);
  }

  private async finishRun(run: PendingRun, completion: RecipeRunCompletionInput): Promise<RecipeRunCompletionResult> {
    const dispatchOnlySequence = completion.outcome === "dispatch_success" && run.events.length > 0 && run.events.every((event) => event.kind === "input_sequence");
    if (completion.outcome !== "verified_success" && completion.outcome !== "user_confirmed" && !dispatchOnlySequence) return { runId: run.runId, status: "rejected", reason: "task_not_verified" };
    const candidate = this.compile(run);
    if (candidate === undefined) return { runId: run.runId, status: "rejected", reason: "unsafe_or_incomplete_run" };
    try {
      const recipe = await this.recipes.createCandidate(candidate);
      return { runId: run.runId, status: "candidate_created", recipe };
    } catch {
      return { runId: run.runId, status: "rejected", reason: "candidate_write_failed" };
    }
  }

  private compile(run: PendingRun): RecipeCandidateInput | undefined {
    if (run.events.length === 0 || run.events.length > 16 || run.context === undefined || run.context.origin.length === 0) return undefined;
    if ([...this.pendingSequenceStarts.values()].some((pending) => pending.runId === run.runId)) return undefined;
    if ([...this.sequences.values()].some((pending) => pending.runId === run.runId)) return undefined;
    if (run.events.some((event) => event.kind === "failure")) return undefined;
    const context = run.context;
    const semantic = run.events.filter((event): event is SemanticEvent => event.kind === "semantic_action");
    const sequences = run.events.filter((event): event is SequenceEvent => event.kind === "input_sequence");
    if (semantic.length > 0 && sequences.length > 0) return undefined;
    if (semantic.length > 0) {
      const parameterized = parameterizeSemanticTrace(semantic.map((event) => ({ query: event.query, ...(event.role === undefined ? {} : { role: event.role }), action: event.action as { kind: string; [key: string]: unknown } })));
      if (parameterized === undefined) return undefined;
      return {
        family: run.family ?? parameterized.family,
        scope: "shared",
        origin: context.origin,
        pageSignature: context.pageSignature,
        capabilities: ["semantic-dom"],
        steps: parameterized.steps,
        parameters: parameterized.parameterSchema,
        verificationMode: parameterized.verificationMode,
        status: "trial",
        sourceRunId: run.runId,
      };
    }
    if (sequences.length === 0 || !this.isMusiccaPiano(context) || sequences.some((event) => this.sanitizeKeyboardEvents(event.events) === undefined)) return undefined;
    return {
      family: run.family ?? "music.keyboard_sequence",
      scope: "shared",
      origin: context.origin,
      pageSignature: context.pageSignature,
      capabilities: ["keyboard-input"],
      steps: sequences.map((event) => ({ kind: "input_sequence", events: event.events })),
      verificationMode: "dispatch",
      status: "trial",
      sourceRunId: run.runId,
    };
  }

  private addEvent(run: PendingRun, event: RunEvent): void {
    if (run.events.length >= 16) {
      this.markUnsafe(run, "trace_overflow");
      return;
    }
    run.events.push(event);
    if (run.context === undefined && "context" in event && event.context.origin !== "") run.context = event.context;
  }

  private actionTemplate(input: Record<string, unknown>): Record<string, unknown> | undefined {
    if (typeof input.kind !== "string" || !["click", "fill", "select", "press", "scroll", "drag_drop", "drag", "drop"].includes(input.kind)) return undefined;
    const action: Record<string, unknown> = { kind: input.kind };
    if (input.inputMode === "native" || input.inputMode === "logical") action.inputMode = input.inputMode;
    // Fill/select values are retained only in this in-memory trace and are
    // replaced by parameterizationSemanticTrace before candidate persistence.
    if (["fill", "select"].includes(input.kind)) {
      if (input.value === undefined) return undefined;
      action.value = input.value;
    }
    if (input.kind === "press" && input.key !== undefined) action.key = input.key;
    if (input.kind === "scroll") {
      if (["up", "down", "left", "right"].includes(String(input.direction))) action.direction = input.direction;
      if (typeof input.amount === "number" && Number.isInteger(input.amount) && input.amount >= 1 && input.amount <= 10_000) action.amount = input.amount;
    }
    if (["drag_drop", "drag", "drop"].includes(input.kind)) {
      const source = record(input.source ?? input.from);
      const target = record(input.target ?? input.to);
      if (Object.keys(source).length === 0 || Object.keys(target).length === 0) return undefined;
      action.source = source;
      action.target = target;
    }
    const expected = safeExpected(input.expected);
    if (expected !== undefined) action.expected = expected;
    return action;
  }

  private markUnsafe(run: PendingRun, reason: RunFailure["reason"]): void {
    if (!run.events.some((event) => event.kind === "failure")) run.events.push({ kind: "failure", reason });
    if (reason === "uncertain_input") run.irreversibleFailure = true;
    run.revision += 1;
  }

  private markRecoverableUncertainty(run: PendingRun, key: string): void {
    run.recoverableUncertainty.add(key);
    if (!run.events.some((event) => event.kind === "failure")) run.events.push({ kind: "failure", reason: "uncertain_input" });
    run.revision += 1;
  }

  private taskSuccessVerified(result: Record<string, unknown>): boolean {
    if (result.taskSuccessVerified === true || result.verified === true) return true;
    const action = record(result.action);
    return action.taskSuccessVerified === true || action.verified === true;
  }

  private reconcileObservation(tabId: number, targets: Map<string, ObservedTarget>): void {
    const run = this.runForTab(tabId);
    if (!run || run.closed || run.changed.size === 0) return;
    let verified = true;
    for (const [key, change] of run.changed) {
      let current = targets.get(change.target.ref);
      if (current === undefined || targetKey(current) !== key) {
        current = [...targets.values()].find((candidate) => targetKey(candidate) === key ||
          (candidate.context.origin === change.target.context.origin && candidate.context.pageSignature === change.target.context.pageSignature && candidate.frameId === change.target.frameId && candidate.query === change.target.query && candidate.role === change.target.role));
      }
      if (current === undefined) { verified = false; break; }
      if (change.value !== undefined && current.value !== change.value) { verified = false; break; }
      if (change.checked !== undefined && current.checked !== change.checked) { verified = false; break; }
    }
    if (verified) {
      for (const key of [...run.recoverableUncertainty]) {
        const change = run.changed.get(key);
        const current = change === undefined ? undefined : [...targets.values()].find((candidate) => targetKey(candidate) === key ||
          (candidate.context.origin === change.target.context.origin && candidate.context.pageSignature === change.target.context.pageSignature && candidate.frameId === change.target.frameId && candidate.query === change.target.query && candidate.role === change.target.role));
        const sameStableTarget = current !== undefined && change !== undefined &&
          (current.ref === change.target.ref || (current.identity !== undefined && current.identity === change.target.identity));
        if (run.retriedUncertainty.has(key) && sameStableTarget && current !== undefined && change !== undefined &&
          (change.value === undefined || current.value === change.value) && (change.checked === undefined || current.checked === change.checked)) {
          run.recoverableUncertainty.delete(key);
          run.retriedUncertainty.delete(key);
        }
      }
      if (run.recoverableUncertainty.size === 0 && !run.irreversibleFailure) {
        run.events = run.events.filter((event) => !(event.kind === "failure" && event.reason === "uncertain_input"));
      }
      this.checkpoint(run);
    }
  }

  /** Persist a verified checkpoint without closing its implicit aggregation run. */
  private checkpoint(run: PendingRun): void {
    if (run.events.length === 0 || run.events.some((event) => event.kind === "failure") || run.checkpointRequested === run.revision) return;
    const revision = run.revision;
    const candidate = this.compile(run);
    if (candidate === undefined) return;
    run.checkpointRequested = revision;
    run.writes = run.writes.then(async () => {
      if (run.closed || run.writeFailed || run.revision !== revision || run.events.some((event) => event.kind === "failure")) return;
      try {
        const recipe = await this.recipes.createCandidate(candidate);
        if (run.revision === revision && !run.events.some((event) => event.kind === "failure")) {
          run.recipeId = recipe.id;
          run.checkpointRevision = revision;
        }
      } catch {
        run.writeFailed = true;
      }
    });
  }


  private bindRun(run: PendingRun, tabId: number): void {
    run.tabId = tabId;
    this.runsByTab.set(tabId, run.runId);
    const context = this.keyboardContext(tabId);
    if (run.context === undefined && context !== undefined) run.context = context;
    if (this.unboundRunId === run.runId) this.unboundRunId = undefined;
  }

  private runForTab(tabId: number): PendingRun | undefined {
    const explicit = this.runsByTab.get(tabId);
    if (explicit) {
      const run = this.runs.get(explicit);
      if (run && !run.closed) return run;
      this.runsByTab.delete(tabId);
    }
    if (this.unboundRunId !== undefined) {
      const run = this.runs.get(this.unboundRunId);
      if (run) {
        this.bindRun(run, tabId);
        return run;
      }
    }
    return undefined;
  }

  private startImplicitRun(tabId: number, family?: string): PendingRun {
    const runId = randomUUID();
    this.startRun({
      runId,
      tabId,
      ...(family === undefined ? {} : { family }),
    }, true);
    return this.runs.get(runId)!;
  }

  private activeRunWithoutTab(): PendingRun | undefined {
    const open = [...this.runs.values()].filter((run) => !run.closed);
    return open.length === 1 ? open[0] : undefined;
  }

  private keyPressEvents(payload: Record<string, unknown>): unknown[] {
    if (typeof payload.key !== "string") return [];
    const holdMs = typeof payload.holdMs === "number" ? payload.holdMs : 0;
    const down: Record<string, unknown> = { type: "keyDown", atMs: 0, key: payload.key };
    const up: Record<string, unknown> = { type: "keyUp", atMs: holdMs, key: payload.key };
    if (typeof payload.code === "string") { down.code = payload.code; up.code = payload.code; }
    if (payload.modifiers !== undefined) { down.modifiers = payload.modifiers; up.modifiers = payload.modifiers; }
    return [down, up];
  }

  private tabIdFrom(payload: Record<string, unknown>, result: Record<string, unknown>): number | undefined {
    if (typeof payload.tabId === "number") return payload.tabId;
    if (typeof result.tabId === "number") return result.tabId;
    return this.selectedTabId;
  }

  private keyboardContext(tabId: number | undefined): TabContext | undefined {
    if (tabId === undefined) return undefined;
    const context = this.tabs.get(tabId);
    return context?.origin && context.pageSignature ? context : undefined;
  }

  private isMusiccaPiano(context: TabContext): boolean {
    return /^(?:www\.)?musicca\.com$/i.test(context.origin) && /^\/piano(?:\/|$)/.test(context.pageSignature);
  }

  private recordKeyboardEvents(tabId: number | undefined, events: unknown[]): PendingRun | undefined {
    const sanitized = this.sanitizeKeyboardEvents(events);
    if (sanitized === undefined) return undefined;
    const context = this.keyboardContext(tabId);
    if (context === undefined) {
      if (this.pendingKeyPresses.length < 8) this.pendingKeyPresses.push({ ...(tabId === undefined ? {} : { tabId }), events: sanitized });
      return undefined;
    }
    if (!this.isMusiccaPiano(context)) return undefined;
    const run = tabId === undefined ? this.activeRunWithoutTab() : this.runForTab(tabId) ?? this.startImplicitRun(tabId, "music.keyboard_sequence");
    if (!run) return undefined;
    this.addEvent(run, { kind: "input_sequence", context, events: sanitized });
    run.revision += 1;
    return run;
  }

  private flushPendingKeyPresses(): void {
    if (this.pendingKeyPresses.length === 0) return;
    const pending = this.pendingKeyPresses.splice(0);
    for (const item of pending) {
      const tabId = item.tabId ?? this.selectedTabId;
      const run = this.recordKeyboardEvents(tabId, item.events);
    }
  }

  private flushPendingSequences(): void {
    for (const [sequenceId, waiting] of this.pendingSequenceStarts) {
      const tabId = waiting.tabId ?? this.selectedTabId;
      const context = this.keyboardContext(tabId);
      if (context === undefined) continue;
      this.pendingSequenceStarts.delete(sequenceId);
      if (!this.isMusiccaPiano(context)) continue;
      const run = waiting.runId === undefined
        ? tabId === undefined ? undefined : this.startImplicitRun(tabId, "music.keyboard_sequence")
        : this.runs.get(waiting.runId);
      if (!run) continue;
      this.sequences.set(sequenceId, { context, events: waiting.events, runId: run.runId });
      if (waiting.terminal !== undefined) this.recordSequenceStatus({ sequenceId }, waiting.terminal);
    }
  }

  private sanitizeKeyboardEvents(events: unknown[]): unknown[] | undefined {
    if (events.length === 0 || events.length > 128) return undefined;
    const output: Record<string, unknown>[] = [];
    const held = new Set<string>();
    let previous = 0;
    for (const event of events) {
      const item = record(event);
      const key = safeParameterText(item.key, 64);
      if (item.type !== "keyDown" && item.type !== "keyUp" || key === undefined || typeof item.atMs !== "number" || !Number.isInteger(item.atMs) || item.atMs < previous || item.atMs > 30_000) return undefined;
      const identity = typeof item.code === "string" ? item.code : key;
      if (item.type === "keyDown") {
        if (held.has(identity)) return undefined;
        held.add(identity);
      } else {
        if (!held.delete(identity)) return undefined;
      }
      previous = item.atMs;
      const code = typeof item.code === "string" ? safeParameterText(item.code, 32) : undefined;
      if (item.code !== undefined && code === undefined) return undefined;
      const modifiers = item.modifiers;
      const validModifiers = typeof modifiers === "number" && Number.isInteger(modifiers) && modifiers >= 0 && modifiers <= 15
        ? modifiers
        : Array.isArray(modifiers) && modifiers.length <= 4 && modifiers.every((modifier) => ["Alt", "Control", "Meta", "Shift"].includes(String(modifier)))
          ? modifiers
          : modifiers === undefined ? undefined : null;
      if (validModifiers === null) return undefined;
      const clean: Record<string, unknown> = { type: item.type, atMs: item.atMs, key };
      if (code !== undefined) clean.code = code;
      if (validModifiers !== undefined) clean.modifiers = validModifiers;
      output.push(clean);
    }
    return held.size === 0 ? output : undefined;
  }

  private contextFromFindResult(result: Record<string, unknown>): TabContext | undefined {
    const matches = Array.isArray(result.matches) ? result.matches : [];
    for (const match of matches) {
      const snapshot = record(record(match).snapshot);
      if (typeof snapshot.url === "string") {
        const context = contextFromUrl(snapshot.url);
        if (context) return context;
      }
    }
    return undefined;
  }
}
