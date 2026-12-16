import { OperationDeadline } from "../deadline.js";
import {
  inputEventSchema, inputKeyIdentity, keyPressSchema, MAX_INPUT_EVENTS, MAX_INPUT_HOLD_MS,
  MAX_SEQUENCE_MS, modifierMask, modifierSchema, normalizeInputKey,
  type InputEvent, type InputModifiers, type InputMouseButton, type NormalizedInputKey,
} from "../input/events.js";
import type { NativeInputPlan } from "../observation/types.js";

export interface InputOptions { deadline?: OperationDeadline; signal?: AbortSignal }
export interface KeyInputOptions extends InputOptions { code?: string; modifiers?: InputModifiers }
export interface KeyPressOptions extends KeyInputOptions { holdMs?: number }
export interface MouseInputOptions extends InputOptions { modifiers?: InputModifiers }
export interface ClickInputOptions extends MouseInputOptions { holdMs?: number; button?: InputMouseButton }
export interface PointerPathPoint { atMs: number; x: number; y: number }
export interface DebuggerDetachEvent { tabId: number; reason: string; controllerInitiated: boolean }
export interface DebuggerControllerOptions {
  onDetach?: (event: DebuggerDetachEvent) => void;
  /** Top-level target events only; child frames have their own session. */
  onEvent?: (tabId: number, method: string, params: Record<string, unknown>) => void;
}
export interface InputCleanupResult {
  status: "completed" | "not_required" | "skipped_detached" | "failed";
  releasedKeys: number;
  releasedButtons: number;
  errorCode?: string;
}
interface DebuggerEventSource { tabId?: number; sessionId?: string }
interface DebuggerChildSession { tabId: number; sessionId: string }
interface HeldKey { key: NormalizedInputKey; modifiers: number; timer: ReturnType<typeof setTimeout> }
interface HeldButton { timer: ReturnType<typeof setTimeout> }
interface HeldState {
  generation: number;
  keys: Map<string, HeldKey>;
  buttons: Map<InputMouseButton, HeldButton>;
  x: number;
  y: number;
  uncertain: boolean;
  /** Chrome hands HTML5 drags to the operating system unless they are intercepted and replayed. */
  drag?: { data: unknown; entered: boolean };
}
interface InputOperation {
  tabId: number;
  generation: number;
  deadline: OperationDeadline;
  signal: AbortSignal;
  inputMayHaveBeenDispatched: boolean;
}

// Ordinary pages can take several seconds to acknowledge native input/capture.
// Shorter caller deadlines (notably timed jobs) always remain authoritative.
const INPUT_BUDGET_MS = 15_000;
const COMMAND_CAP_MS = 10_000;
const ATTACH_CAP_MS = 3_000;
const CLEANUP_BUDGET_MS = 2_000;
const CLEANUP_COMMAND_CAP_MS = 250;
// A last-resort bound for callers of the separate down/up primitives. Sequences
// and convenience holds have the stricter ten-second validation limit.
const HELD_SAFETY_MS = MAX_SEQUENCE_MS;
const buttonBits: Record<InputMouseButton, number> = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };

/** macOS runs editing shortcuts from the app menu, which synthetic keys bypass, so name the command. */
function macEditingCommands(code: string, modifiers: number): { commands?: string[] } {
  if (modifiers === 4) {
    const command = ({ KeyA: "selectAll", KeyC: "copy", KeyV: "paste", KeyX: "cut", KeyZ: "undo" } as Record<string, string>)[code];
    return command === undefined ? {} : { commands: [command] };
  }
  return modifiers === 12 && code === "KeyZ" ? { commands: ["redo"] } : {};
}

function safeCode(error: unknown, fallback: string): string {
  const value = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : fallback;
}
function safeStage(error: unknown, fallback: string): string {
  const value = error instanceof Error && "stage" in error ? error.stage : undefined;
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(value) ? value : fallback;
}
function abortError(stage: string): CdpInputError {
  return new CdpInputError("OPERATION_ABORTED", "Input operation was cancelled", { stage });
}
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, stage: string): Promise<T> {
  if (signal.aborted) { void promise.catch(() => undefined); return Promise.reject(abortError(stage)); }
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(abortError(stage));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)).catch(() => undefined);
  });
}
function check(deadline: OperationDeadline, signal: AbortSignal | undefined, stage: string): void {
  deadline.throwIfExpired(stage);
  if (signal?.aborted) throw abortError(stage);
}
async function bounded<T>(
  deadline: OperationDeadline, signal: AbortSignal | undefined, stage: string,
  callback: (signal: AbortSignal) => Promise<T>, capMs?: number,
): Promise<T> {
  check(deadline, signal, stage);
  let original: unknown;
  try {
    return await deadline.run(stage, (deadlineSignal) => {
      const controller = new AbortController();
      const abort = (): void => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      deadlineSignal.addEventListener("abort", abort, { once: true });
      if (signal?.aborted || deadlineSignal.aborted) abort();
      const work = Promise.resolve().then(() => {
        check(deadline, controller.signal, stage);
        return callback(controller.signal);
      });
      return raceAbort(work, controller.signal, stage).catch((error: unknown) => {
        original = error; throw error;
      }).finally(() => {
        signal?.removeEventListener("abort", abort);
        deadlineSignal.removeEventListener("abort", abort);
      });
    }, capMs);
  } catch (error) {
    // OperationDeadline intentionally sanitizes errors. Retain our local input
    // disposition when the failure was not the deadline's own timeout.
    if (original !== undefined && safeCode(error, "") !== "OPERATION_TIMEOUT") throw original;
    throw error;
  }
}
async function waitUntil(at: number, op: InputOperation, stage: string): Promise<void> {
  while (performance.now() < at) {
    check(op.deadline, op.signal, stage);
    await bounded(op.deadline, op.signal, stage, (signal) => new Promise<void>((resolve, reject) => {
      const abort = (): void => { clearTimeout(timer); reject(abortError(stage)); };
      const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, Math.max(1, Math.ceil(at - performance.now())));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    }));
  }
}

export class CdpInputError extends Error {
  public readonly code: string;
  public readonly stage: string;
  public readonly inputMayHaveBeenDispatched: boolean;
  public readonly cleanup: InputCleanupResult | undefined;

  public constructor(code: string, message: string, details: {
    stage?: string; inputMayHaveBeenDispatched?: boolean; cleanup?: InputCleanupResult;
  } = {}) {
    super(message);
    this.name = "CdpInputError";
    this.code = code;
    this.stage = details.stage ?? "cdp";
    this.inputMayHaveBeenDispatched = details.inputMayHaveBeenDispatched ?? false;
    this.cleanup = details.cleanup;
  }
}

export class DebuggerController {
  private readonly attachedTabs = new Set<number>();
  private readonly attaching = new Map<number, Promise<void>>();
  private readonly physicalAttaches = new Set<number>();
  private readonly detaching = new Set<number>();
  private readonly detachIntents = new Map<number, object>();
  private readonly revokedTabs = new Set<number>();
  private readonly generations = new Map<number, number>();
  private readonly childSessions = new Map<string, DebuggerChildSession>();
  private readonly held = new Map<number, HeldState>();
  private readonly inputQueues = new Map<number, Promise<void>>();
  private readonly cleanups = new Map<number, Promise<InputCleanupResult>>();
  // Unlike bounded waits, these entries survive timeout/abort and context loss.
  // No cleanup or newer input may overtake a command that can still execute.
  private readonly physicalInputs = new Map<number, Set<Promise<unknown>>>();
  // An alert or confirm box holds back the acknowledgement of the click that
  // opened it until someone answers, so its appearance settles that click.
  private readonly openDialogs = new Set<number>();
  private readonly dialogWaiters = new Map<number, Set<() => void>>();

  public constructor(options: DebuggerControllerOptions = {}) {
    chrome.debugger.onDetach.addListener((source, reason) => {
      if (source.tabId === undefined) return;
      const controllerInitiated = this.detachIntents.delete(source.tabId);
      this.forgetAttachment(source.tabId);
      // The host consumes this exact event, not a time-window guess in a
      // separate Chrome listener. Revocation happens even for owned detaches.
      options.onDetach?.({ tabId: source.tabId, reason, controllerInitiated });
    });
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (source.tabId !== undefined && (source as DebuggerEventSource).sessionId === undefined) options.onEvent?.(source.tabId, method, (params ?? {}) as Record<string, unknown>);
      void this.handleEvent(source, method, params as Record<string, unknown> | undefined);
    });
  }

  public isAttached(tabId: number): boolean { return this.attachedTabs.has(tabId); }
  public getHeldState(tabId: number): { keys: number; buttons: number; uncertain: boolean } {
    const state = this.held.get(tabId);
    return { keys: state?.keys.size ?? 0, buttons: state?.buttons.size ?? 0, uncertain: (state?.uncertain ?? false) || this.hasPhysicalInput(tabId) };
  }

  /** Lifecycle host calls this when a pinned document/epoch is replaced. No
   * releases are sent into the replacement document, and safety timers stop. */
  public async invalidateInputContext(tabId: number): Promise<void> {
    const wasAttached = this.attachedTabs.has(tabId);
    this.forgetAttachment(tabId);
    if (wasAttached) await this.lateDetach(tabId);
  }

  /** Same as above for a tab being debugged: input state resets, but the
   * connection survives so errors thrown while the new page loads are seen. */
  public resetInputContext(tabId: number): void {
    if (!this.attachedTabs.has(tabId)) return;
    this.forgetAttachment(tabId);
    this.attachedTabs.add(tabId);
    this.revokedTabs.delete(tabId);
  }

  /** Read-only CDP query for an attached tab. */
  public async query(tabId: number, method: string, params?: Record<string, unknown>, options: InputOptions = {}): Promise<unknown> {
    const deadline = options.deadline ?? OperationDeadline.after(INPUT_BUDGET_MS);
    return this.readCommand(tabId, this.generation(tabId), method, params, deadline, options.signal, "cdp.query");
  }

  /** Explicit attach is the caller's authorization boundary after a revocation. */
  public async attach(tabId: number, options: InputOptions = {}): Promise<void> {
    const deadline = options.deadline ?? OperationDeadline.after(INPUT_BUDGET_MS);
    check(deadline, options.signal, "cdp.attach");
    if (this.detaching.has(tabId)) throw new CdpInputError("CDP_DETACH_IN_PROGRESS", "Debugger detach is still pending", { stage: "cdp.attach" });
    if (this.hasPhysicalInput(tabId)) throw new CdpInputError("CDP_INPUT_PENDING", "An earlier native input command has not settled", { stage: "cdp.attach" });
    // A completed owned detach may not emit onDetach in every Chrome version.
    // Its intent must not classify an unrelated detach of the next attachment.
    this.detachIntents.delete(tabId);
    this.revokedTabs.delete(tabId);
    await this.ensureAttached(tabId, deadline, options.signal);
  }

  public async detach(tabId: number, options: InputOptions = {}): Promise<void> {
    this.revokedTabs.add(tabId);
    if (this.detaching.has(tabId)) throw new CdpInputError("CDP_DETACH_IN_PROGRESS", "Debugger detach is still pending", { stage: "cdp.detach" });
    if (!this.attachedTabs.has(tabId)) { this.forgetAttachment(tabId); return; }
    this.detaching.add(tabId);
    let dispatched = false;
    try {
      await this.releaseAll(tabId);
      const deadline = options.deadline ?? OperationDeadline.after(CLEANUP_BUDGET_MS);
      check(deadline, options.signal, "cdp.detach");
      const physical = this.detachCommand(tabId);
      dispatched = true;
      // Keep explicit reattachment blocked until a timed-out physical detach
      // really settles, so its late completion cannot detach a newer session.
      await bounded(deadline, options.signal, "cdp.detach", () => physical, CLEANUP_BUDGET_MS);
    } finally {
      if (!dispatched) this.detaching.delete(tabId);
      this.forgetAttachment(tabId);
    }
  }

  public async click(tabId: number, plan: NativeInputPlan, guard?: () => Promise<void>, options: ClickInputOptions = {}): Promise<void> {
    if (!plan.complete || plan.coordinateSpace !== "top-viewport-css-px") return;
    this.validateEvent({ type: "mouseDown", atMs: 0, x: plan.x, y: plan.y, button: options.button ?? "left", ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) });
    const holdMs = this.validateHold(options.holdMs);
    await this.inputOperation(tabId, "cdp.click", options, async (op) => {
      if (guard) await bounded(op.deadline, op.signal, "cdp.click.guard", () => guard());
      await this.move(op, plan.x, plan.y, options.modifiers);
      // Hover may change layout; retain the existing post-hover guard.
      if (guard) await bounded(op.deadline, op.signal, "cdp.click.guardAfterHover", () => guard());
      await this.buttonDown(op, plan.x, plan.y, options.button ?? "left", options.modifiers);
      await waitUntil(performance.now() + holdMs, op, "cdp.click.hold");
      await this.buttonUp(op, plan.x, plan.y, options.button ?? "left", options.modifiers);
    }, INPUT_BUDGET_MS + holdMs);
  }

  /** One to three clicks at a point, reported to the page as a single, double or triple click. */
  public async clickAt(tabId: number, x: number, y: number, options: MouseInputOptions & { button: InputMouseButton; count: number }): Promise<void> {
    this.validateEvent({ type: "mouseDown", atMs: 0, x, y, button: options.button });
    await this.inputOperation(tabId, "cdp.click", options, async (op) => {
      await this.move(op, x, y, options.modifiers);
      for (let click = 1; click <= options.count; click += 1) {
        await this.buttonDown(op, x, y, options.button, options.modifiers, click);
        await this.buttonUp(op, x, y, options.button, options.modifiers, click);
        if (this.openDialogs.has(tabId)) return;
      }
    });
  }

  /**
   * Holds several points at once, like fingers on a screen: the only trusted input that
   * can play a chord. Each frame lists every finger that is down from then on. A late
   * frame is sent at once rather than ending the tune.
   */
  public async touchTimeline(tabId: number, frames: ReadonlyArray<{ at: number; points: ReadonlyArray<{ id: number; x: number; y: number }> }>, options: InputOptions & { onFrame?: (index: number) => Promise<void> } = {}): Promise<{ worstLateMs: number }> {
    let worst = 0;
    await this.inputOperation(tabId, "cdp.touch", options, async (op) => {
      const touching = new Map<number, { id: number; x: number; y: number }>();
      const send = async (points: ReadonlyArray<{ id: number; x: number; y: number }>): Promise<void> => {
        const dispatch = async (type: string, list: typeof points): Promise<void> => {
          await this.sendInput(op, "Input.dispatchTouchEvent", { type, touchPoints: list.map(({ id, x, y }) => ({ id, x, y, radiusX: 4, radiusY: 4, force: 1 })) }, "cdp.touch.dispatch");
        };
        // Chrome expects touchEnd to list the fingers that lift, not those that stay.
        const wanted = new Set(points.map(({ id }) => id));
        const lifting = [...touching.values()].filter(({ id }) => !wanted.has(id));
        if (lifting.length > 0) { await dispatch("touchEnd", lifting); for (const { id } of lifting) touching.delete(id); }
        if (points.some(({ id }) => !touching.has(id))) { await dispatch("touchStart", points); for (const point of points) touching.set(point.id, point); }
      };
      try {
        const base = performance.now() + 60;
        for (const [index, frame] of frames.entries()) {
          await waitUntil(base + frame.at, op, "cdp.touch.wait");
          worst = Math.max(worst, performance.now() - base - frame.at);
          await send(frame.points);
          if (options.onFrame) void options.onFrame(index).catch(() => undefined);
        }
      } finally {
        if (touching.size > 0 && this.attachedTabs.has(tabId)) await chrome.debugger.sendCommand({ tabId }, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }).catch(() => undefined);
      }
    }, INPUT_BUDGET_MS + (frames.at(-1)?.at ?? 0));
    return { worstLateMs: Math.round(worst) };
  }

  /** Types as a keyboard would, so games, editors and autocomplete see each key. */
  public async typeKeys(tabId: number, text: string, options: InputOptions = {}): Promise<void> {
    this.validateText(text);
    await this.inputOperation(tabId, "cdp.typeKeys", options, async (op) => {
      const characters = Array.from(text.replace(/\r\n?/g, "\n"));
      if (characters.length > 400) { await this.insertText(op, text); return; }
      for (const character of characters) {
        const key = character === "\n" ? "Enter" : character === "\t" ? "Tab" : character;
        // Letters outside the keyboard map, such as é or 你, arrive as composed text.
        if (normalizeInputKey(key).code === "Unidentified") { await this.insertText(op, character); continue; }
        await this.down(op, key, {});
        await this.up(op, key, {});
      }
    });
  }

  /** A drag with intermediate moves and no timing contract, for drag libraries that need a distance and a pause. */
  public async dragSmoothly(tabId: number, from: { x: number; y: number }, to: { x: number; y: number }, options: MouseInputOptions = {}): Promise<void> {
    this.validateEvent({ type: "mouseDown", atMs: 0, ...from, button: "left" });
    this.validateEvent({ type: "mouseMove", atMs: 0, ...to });
    const steps = 12;
    await this.inputOperation(tabId, "cdp.drag", options, async (op) => {
      const pause = (ms: number): Promise<void> => waitUntil(performance.now() + ms, op, "cdp.drag.wait");
      await this.move(op, from.x, from.y, options.modifiers);
      await this.buttonDown(op, from.x, from.y, "left", options.modifiers);
      await pause(80);
      for (let step = 1; step <= steps; step += 1) {
        await this.move(op, from.x + (to.x - from.x) * step / steps, from.y + (to.y - from.y) * step / steps, options.modifiers);
        await pause(16);
      }
      await pause(80);
      await this.buttonUp(op, to.x, to.y, "left", options.modifiers);
    });
  }

  public async mouseMove(tabId: number, x: number, y: number, options: MouseInputOptions = {}): Promise<void> {
    this.validateEvent({ type: "mouseMove", atMs: 0, x, y, ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) });
    await this.inputOperation(tabId, "cdp.mouseMove", options, (op) => this.move(op, x, y, options.modifiers));
  }
  public async mouseDown(tabId: number, x: number, y: number, button: InputMouseButton = "left", options: MouseInputOptions = {}): Promise<void> {
    this.validateEvent({ type: "mouseDown", atMs: 0, x, y, button, ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) });
    await this.inputOperation(tabId, "cdp.mouseDown", options, (op) => this.buttonDown(op, x, y, button, options.modifiers));
  }
  public async mouseUp(tabId: number, x: number, y: number, button: InputMouseButton = "left", options: MouseInputOptions = {}): Promise<void> {
    this.validateEvent({ type: "mouseUp", atMs: 0, x, y, button, ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) });
    await this.inputOperation(tabId, "cdp.mouseUp", options, (op) => this.buttonUp(op, x, y, button, options.modifiers));
  }
  public async scrollWheel(tabId: number, x: number, y: number, deltaX: number, deltaY: number, options: MouseInputOptions = {}): Promise<void> {
    this.validateEvent({ type: "wheel", atMs: 0, x, y, deltaX, deltaY, ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) });
    await this.inputOperation(tabId, "cdp.wheel", options, async (op) => {
      await this.wheel(op, x, y, deltaX, deltaY, options);
    });
  }

  private async wheel(op: InputOperation, x: number, y: number, deltaX: number, deltaY: number, options: MouseInputOptions): Promise<void> {
    const state = this.state(op);
    state.x = x; state.y = y;
    await this.sendInput(op, "Input.dispatchMouseEvent", {
      type: "mouseWheel", x, y, deltaX, deltaY, buttons: this.buttons(state),
      modifiers: this.modifiers(state, options.modifiers), pointerType: "mouse",
    }, "cdp.wheel.dispatch");
  }

  /** Glides like a hand on a wheel: quick at first, then slowing down. */
  public async scrollSmoothly(tabId: number, x: number, y: number, deltaX: number, deltaY: number, options: MouseInputOptions = {}): Promise<void> {
    this.validateEvent({ type: "wheel", atMs: 0, x, y, deltaX, deltaY, ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) });
    await this.inputOperation(tabId, "cdp.wheel", options, async (op) => {
      const distance = Math.max(Math.abs(deltaX), Math.abs(deltaY));
      const duration = Math.min(650, 160 + distance * 0.35);
      const began = performance.now();
      let done = 0;
      while (done < 1) {
        // Driven by the clock, so a slow page gets fewer, larger steps and not a longer wait.
        const time = Math.min(1, (performance.now() - began + 16) / duration);
        const next = time === 1 ? 1 : 1 - (1 - time) ** 2;
        await this.wheel(op, x, y, deltaX * (next - done), deltaY * (next - done), options);
        done = next;
        if (done < 1) await waitUntil(performance.now() + 14, op, "cdp.wheel.glide");
      }
    });
  }

  public async keyDown(tabId: number, key: string, options: KeyInputOptions = {}): Promise<void> {
    this.validateEvent({ type: "keyDown", atMs: 0, key, ...(options.code === undefined ? {} : { code: options.code }), ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) });
    await this.inputOperation(tabId, "cdp.keyDown", options, (op) => this.down(op, key, options));
  }
  public async keyUp(tabId: number, key: string, options: KeyInputOptions = {}): Promise<void> {
    this.validateEvent({ type: "keyUp", atMs: 0, key, ...(options.code === undefined ? {} : { code: options.code }), ...(options.modifiers === undefined ? {} : { modifiers: options.modifiers }) });
    await this.inputOperation(tabId, "cdp.keyUp", options, (op) => this.up(op, key, options));
  }

  public async key(tabId: number, key: string, options: KeyPressOptions = {}): Promise<void> {
    this.validateModifiers(options.modifiers);
    // Retain a useful compatibility spelling for old semantic press callers.
    const chord = this.parseChord(key, options);
    const parsed = keyPressSchema.safeParse({ key: chord.key, ...(chord.code === undefined ? {} : { code: chord.code }), modifiers: chord.modifiers, ...(options.holdMs === undefined ? {} : { holdMs: options.holdMs }) });
    if (!parsed.success) throw new CdpInputError("INVALID_INPUT", "Invalid keyboard press", { stage: "cdp.key.validate" });
    const holdMs = options.holdMs ?? 0;
    await this.inputOperation(tabId, "cdp.key", options, async (op) => {
      await this.down(op, chord.key, chord);
      await waitUntil(performance.now() + holdMs, op, "cdp.key.hold");
      await this.up(op, chord.key, chord);
    }, INPUT_BUDGET_MS + holdMs);
  }

  public async typeText(tabId: number, text: string, options: InputOptions = {}): Promise<void> {
    this.validateText(text);
    await this.inputOperation(tabId, "cdp.typeText", options, (op) => this.insertText(op, text));
  }

  /** Replace the focused editor's contents using real selection/deletion input. */
  public async replaceText(tabId: number, text: string, options: InputOptions = {}): Promise<void> {
    this.validateText(text);
    await this.inputOperation(tabId, "cdp.replaceText", options, async (op) => {
      const state = this.state(op);
      if (state.keys.size || state.buttons.size) throw new CdpInputError("CDP_INPUT_BUSY", "Release held input before replacing text", { stage: "cdp.replaceText.prepare" });
      const modifier = this.isMac() ? "Meta" : "Control";
      await this.down(op, modifier, {});
      await this.down(op, "a", { code: "KeyA" });
      await this.up(op, "a", { code: "KeyA" });
      await this.up(op, modifier, {});
      await this.down(op, "Backspace", {});
      await this.up(op, "Backspace", {});
      if (text.length) await this.insertText(op, text);
    });
  }

  /** Ordered absolute-offset pointer moves; held buttons remain in every event. */
  public async pointerPath(tabId: number, points: readonly PointerPathPoint[], options: MouseInputOptions = {}): Promise<void> {
    this.validateModifiers(options.modifiers);
    this.validatePath(points);
    const duration = points[points.length - 1]?.atMs ?? 0;
    await this.inputOperation(tabId, "cdp.pointerPath", options, (op) => this.runPath(op, points, options.modifiers), INPUT_BUDGET_MS + duration);
  }
  public async drag(tabId: number, points: readonly PointerPathPoint[], button: InputMouseButton = "left", options: MouseInputOptions = {}): Promise<void> {
    this.validateModifiers(options.modifiers);
    this.validatePath(points);
    const first = points[0]!;
    const last = points[points.length - 1]!;
    if (last.atMs - first.atMs > MAX_INPUT_HOLD_MS) throw new CdpInputError("INVALID_INPUT", "Drag hold exceeds the input hold limit", { stage: "cdp.drag.validate" });
    this.validateEvent({ type: "mouseDown", atMs: 0, x: first.x, y: first.y, button });
    await this.inputOperation(tabId, "cdp.drag", options, async (op) => {
      const base = performance.now();
      await waitUntil(base + first.atMs, op, "cdp.drag.wait");
      await this.move(op, first.x, first.y, options.modifiers);
      await this.buttonDown(op, first.x, first.y, button, options.modifiers);
      await this.runPath(op, points.slice(1), options.modifiers, base);
      await this.buttonUp(op, last.x, last.y, button, options.modifiers);
    }, INPUT_BUDGET_MS + last.atMs);
  }
  public async mouseHold(tabId: number, x: number, y: number, button: InputMouseButton, holdMs: number, options: MouseInputOptions = {}): Promise<void> {
    this.validateModifiers(options.modifiers);
    this.validateHold(holdMs);
    this.validateEvent({ type: "mouseDown", atMs: 0, x, y, button });
    await this.inputOperation(tabId, "cdp.mouseHold", options, async (op) => {
      await this.buttonDown(op, x, y, button, options.modifiers);
      await waitUntil(performance.now() + holdMs, op, "cdp.mouseHold.wait");
      await this.buttonUp(op, x, y, button, options.modifiers);
    }, INPUT_BUDGET_MS + holdMs);
  }

  /** Fixed event dispatch surface suitable for InputSequenceRunner's host. */
  public async dispatchEvent(tabId: number, event: InputEvent, options: InputOptions = {}): Promise<void> {
    const parsed = this.validateEvent(event);
    const mouseOptions = { ...options, ...(parsed.modifiers === undefined ? {} : { modifiers: parsed.modifiers }) };
    switch (parsed.type) {
      case "keyDown": return this.keyDown(tabId, parsed.key, { ...mouseOptions, ...(parsed.code === undefined ? {} : { code: parsed.code }) });
      case "keyUp": return this.keyUp(tabId, parsed.key, { ...mouseOptions, ...(parsed.code === undefined ? {} : { code: parsed.code }) });
      case "mouseMove": return this.mouseMove(tabId, parsed.x, parsed.y, mouseOptions);
      case "mouseDown": return this.mouseDown(tabId, parsed.x, parsed.y, parsed.button, mouseOptions);
      case "mouseUp": return this.mouseUp(tabId, parsed.x, parsed.y, parsed.button, mouseOptions);
      case "wheel": return this.scrollWheel(tabId, parsed.x, parsed.y, parsed.deltaX, parsed.deltaY, mouseOptions);
    }
  }

  /** Independent cleanup budget, and deliberately no call to attach(). */
  public async releaseAll(tabId: number, options: InputOptions = {}): Promise<InputCleanupResult> {
    const pending = this.cleanups.get(tabId);
    if (pending) return bounded(options.deadline ?? OperationDeadline.after(CLEANUP_BUDGET_MS), options.signal, "cdp.cleanup.wait", () => pending);
    const work = this.releaseOnce(tabId, options);
    this.cleanups.set(tabId, work);
    try { return await work; }
    finally { if (this.cleanups.get(tabId) === work) this.cleanups.delete(tabId); }
  }
  private async releaseOnce(tabId: number, options: InputOptions): Promise<InputCleanupResult> {
    const state = this.held.get(tabId);
    const result: InputCleanupResult = { status: "not_required", releasedKeys: 0, releasedButtons: 0 };
    if (!this.attachedTabs.has(tabId)) return { ...result, status: "skipped_detached", errorCode: "CDP_DETACHED" };
    if (!state || (!state.keys.size && !state.buttons.size && !state.uncertain && !this.hasPhysicalInput(tabId))) return result;
    if (state.generation !== this.generation(tabId)) return { ...result, status: "skipped_detached", errorCode: "CDP_CONTEXT_CHANGED" };
    state.uncertain = true;
    const deadline = options.deadline ?? OperationDeadline.after(CLEANUP_BUDGET_MS);
    const settle = async (): Promise<boolean> => {
      try {
        await bounded(deadline, options.signal, "cdp.cleanup.pending", async () => {
          while (this.hasPhysicalInput(tabId)) {
            // Rejection still means the physical command has actually settled.
            await Promise.allSettled([...this.physicalInputs.get(tabId)!]);
          }
        });
        return true;
      } catch (error) {
        result.status = "failed";
        result.errorCode = safeCode(error, "CDP_CLEANUP_FAILED");
        return false;
      }
    };
    if (!await settle()) return result;
    if (!this.attachedTabs.has(tabId) || this.generation(tabId) !== state.generation) {
      return { ...result, status: "skipped_detached", errorCode: "CDP_CONTEXT_CHANGED" };
    }
    const release = async (method: string, params: Record<string, unknown>): Promise<boolean> => {
      try {
        // A previous release may itself have timed out; do not overtake it.
        if (!await settle()) return false;
        await bounded(deadline, options.signal, "cdp.cleanup.release", (signal) => {
          check(deadline, signal, "cdp.cleanup.release");
          if (!this.attachedTabs.has(tabId) || this.generation(tabId) !== state.generation) throw new CdpInputError("CDP_DETACHED", "Debugger is no longer attached", { stage: "cdp.cleanup.release" });
          return this.trackPhysicalInput(tabId, chrome.debugger.sendCommand({ tabId }, method, params)).then(() => undefined);
        }, CLEANUP_COMMAND_CAP_MS);
        return true;
      } catch (error) {
        result.status = "failed";
        result.errorCode = safeCode(error, "CDP_CLEANUP_FAILED");
        return false;
      }
    };
    // Reverse order releases a chord's ordinary keys before its modifiers.
    for (const [identity, held] of [...state.keys.entries()].reverse()) {
      clearTimeout(held.timer);
      const modifiers = this.modifiersExcluding(state, identity);
      if (await release("Input.dispatchKeyEvent", this.keyPayload(held.key, "keyUp", modifiers))) {
        if (state.keys.get(identity) === held) state.keys.delete(identity);
        result.releasedKeys += 1;
      }
    }
    if (state.buttons.has("left")) {
      if (state.drag) await release("Input.dispatchDragEvent", { type: "dragCancel", x: state.x, y: state.y, data: state.drag.data });
      delete state.drag;
      await release("Input.setInterceptDrags", { enabled: false });
    }
    for (const [button, held] of [...state.buttons.entries()].reverse()) {
      clearTimeout(held.timer);
      if (await release("Input.dispatchMouseEvent", {
        type: "mouseReleased", x: state.x, y: state.y, button,
        buttons: this.buttons(state) & ~buttonBits[button], modifiers: this.modifiers(state),
        clickCount: 1, pointerType: "mouse",
      })) {
        if (state.buttons.get(button) === held) state.buttons.delete(button);
        result.releasedButtons += 1;
      }
    }
    if (result.status !== "failed" && !this.hasPhysicalInput(tabId)) { state.uncertain = false; result.status = "completed"; }
    else state.uncertain = true;
    return result;
  }
  public async release(tabId: number, options: InputOptions = {}): Promise<void> {
    const cleanup = await this.releaseAll(tabId, options);
    if (cleanup.status === "failed" || cleanup.status === "skipped_detached") {
      throw new CdpInputError(cleanup.errorCode ?? "CDP_CLEANUP_FAILED", "Held input cleanup did not complete", { stage: "cdp.cleanup", cleanup });
    }
  }

  private generation(tabId: number): number { return this.generations.get(tabId) ?? 0; }
  private forgetAttachment(tabId: number): void {
    this.attachedTabs.delete(tabId);
    this.revokedTabs.add(tabId);
    this.generations.set(tabId, this.generation(tabId) + 1);
    const state = this.held.get(tabId);
    for (const held of state?.keys.values() ?? []) clearTimeout(held.timer);
    for (const held of state?.buttons.values() ?? []) clearTimeout(held.timer);
    this.held.delete(tabId);
    this.openDialogs.delete(tabId);
    for (const [id, child] of this.childSessions) if (child.tabId === tabId) this.childSessions.delete(id);
  }

  private async ensureAttached(tabId: number, deadline: OperationDeadline, signal?: AbortSignal): Promise<void> {
    check(deadline, signal, "cdp.attach");
    if (this.revokedTabs.has(tabId) || this.detaching.has(tabId)) throw new CdpInputError("CDP_REVOKED", "Debugger authorization was revoked; explicit attach is required", { stage: "cdp.attach" });
    const pending = this.attaching.get(tabId);
    if (pending) return bounded(deadline, signal, "cdp.attach.wait", () => pending, ATTACH_CAP_MS);
    if (this.attachedTabs.has(tabId)) return;
    if (this.physicalAttaches.has(tabId)) throw new CdpInputError("CDP_ATTACH_PENDING", "An earlier debugger attach has not settled", { stage: "cdp.attach" });
    const work = this.attachOnce(tabId, deadline, signal);
    this.attaching.set(tabId, work);
    try { await work; }
    finally { if (this.attaching.get(tabId) === work) this.attaching.delete(tabId); }
  }
  private async attachOnce(tabId: number, deadline: OperationDeadline, signal?: AbortSignal): Promise<void> {
    const generation = this.generation(tabId);
    let didAttach = false;
    try {
      await bounded(deadline, signal, "cdp.attach", (stageSignal) => {
        check(deadline, stageSignal, "cdp.attach");
        this.physicalAttaches.add(tabId);
        const physical = chrome.debugger.attach({ tabId }, "1.3");
        void physical.then(async () => {
          didAttach = true;
          let invalid = stageSignal.aborted || signal?.aborted || this.generation(tabId) !== generation || this.revokedTabs.has(tabId);
          try { deadline.throwIfExpired("cdp.attach"); } catch { invalid = true; }
          if (invalid) await this.lateDetach(tabId);
        }, () => undefined).finally(() => this.physicalAttaches.delete(tabId)).catch(() => undefined);
        return physical;
      }, ATTACH_CAP_MS);
      check(deadline, signal, "cdp.attach.configure");
      if (this.generation(tabId) !== generation || this.revokedTabs.has(tabId)) throw new CdpInputError("CDP_REVOKED", "Debugger authorization changed during attach", { stage: "cdp.attach.configure" });
      this.attachedTabs.add(tabId);
      await this.readCommand(tabId, generation, "Target.setAutoAttach", {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
        filter: [{ type: "iframe", exclude: false }],
      }, deadline, signal, "cdp.attach.configure");
      // Chrome stalls the first mouse event by five seconds on a page it considers
      // hidden, which includes any window covered by the user's editor.
      await this.readCommand(tabId, generation, "Emulation.setFocusEmulationEnabled", { enabled: true }, deadline, signal, "cdp.attach.configure").catch(() => undefined);
    } catch (error) {
      this.revokedTabs.add(tabId);
      if (didAttach && !this.detaching.has(tabId)) await this.lateDetach(tabId);
      throw new CdpInputError(safeCode(error, "CDP_ATTACH_FAILED"), "Debugger attach did not complete", { stage: safeStage(error, "cdp.attach") });
    }
  }
  private async lateDetach(tabId: number): Promise<void> {
    if (this.detaching.has(tabId)) return;
    this.detaching.add(tabId);
    this.forgetAttachment(tabId);
    const deadline = OperationDeadline.after(CLEANUP_BUDGET_MS);
    try {
      const physical = this.detachCommand(tabId);
      await bounded(deadline, undefined, "cdp.attach.cleanup", () => physical, CLEANUP_BUDGET_MS);
    } catch { /* Still blocked; no implicit attach or retry. */ }
  }

  private detachCommand(tabId: number): Promise<void> {
    const intent = {};
    this.detachIntents.set(tabId, intent);
    const clearIntent = (): void => { if (this.detachIntents.get(tabId) === intent) this.detachIntents.delete(tabId); };
    let physical: Promise<void>;
    try { physical = chrome.debugger.detach({ tabId }); }
    catch (error) { clearIntent(); this.detaching.delete(tabId); throw error; }
    void physical.catch(clearIntent).finally(() => this.detaching.delete(tabId));
    return physical;
  }

  private hasPhysicalInput(tabId: number): boolean { return Boolean(this.physicalInputs.get(tabId)?.size); }
  private trackPhysicalInput(tabId: number, command: Promise<unknown>): Promise<unknown> {
    const waiters = this.dialogWaiters.get(tabId) ?? new Set();
    this.dialogWaiters.set(tabId, waiters);
    let opened: () => void = () => undefined;
    const dialog = new Promise<void>((resolve) => { opened = resolve; waiters.add(resolve); });
    const physical = Promise.race([command, dialog]).finally(() => waiters.delete(opened));
    void command.catch(() => undefined);
    let pending = this.physicalInputs.get(tabId);
    if (!pending) { pending = new Set(); this.physicalInputs.set(tabId, pending); }
    pending.add(physical);
    const settled = (): void => {
      pending.delete(physical);
      if (!pending.size && this.physicalInputs.get(tabId) === pending) this.physicalInputs.delete(tabId);
    };
    void physical.then(settled, settled);
    return physical;
  }

  private async readCommand(tabId: number, generation: number, method: string, params: Record<string, unknown> | undefined, deadline: OperationDeadline, signal: AbortSignal | undefined, stage: string): Promise<unknown> {
    return bounded(deadline, signal, stage, (stageSignal) => {
      check(deadline, stageSignal, stage);
      if (!this.attachedTabs.has(tabId) || this.revokedTabs.has(tabId) || this.generation(tabId) !== generation) throw new CdpInputError("CDP_REVOKED", "Debugger context changed", { stage });
      return chrome.debugger.sendCommand({ tabId }, method, params);
    }, COMMAND_CAP_MS);
  }

  private async inputOperation(tabId: number, stage: string, options: InputOptions, callback: (op: InputOperation) => Promise<void>, defaultBudget = INPUT_BUDGET_MS): Promise<void> {
    const deadline = options.deadline ?? OperationDeadline.after(defaultBudget);
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const op: InputOperation = { tabId, generation: this.generation(tabId), deadline, signal: controller.signal, inputMayHaveBeenDispatched: false };
    const quarantine = (): void => {
      if (op.inputMayHaveBeenDispatched && this.generation(tabId) === op.generation) { const state = this.held.get(tabId); if (state) state.uncertain = true; }
    };
    controller.signal.addEventListener("abort", quarantine, { once: true });
    try {
      await bounded(deadline, controller.signal, stage, (stageSignal) => {
        const timeout = (): void => controller.abort();
        stageSignal.addEventListener("abort", timeout, { once: true });
        const previous = this.inputQueues.get(tabId) ?? Promise.resolve();
        const work = previous.catch(() => undefined).then(async () => {
          this.assertOperation(op, `${stage}.prepare`, false);
          const cleanup = this.cleanups.get(tabId);
          if (cleanup) await bounded(deadline, op.signal, `${stage}.cleanupWait`, () => cleanup);
          await this.ensureAttached(tabId, deadline, op.signal);
          this.assertOperation(op, `${stage}.prepare`);
          if (this.hasPhysicalInput(tabId) || this.held.get(tabId)?.uncertain) throw new CdpInputError("CDP_INPUT_STATE_UNKNOWN", "Release uncertain held input before continuing", { stage: `${stage}.prepare` });
          await callback(op);
        }).finally(() => stageSignal.removeEventListener("abort", timeout));
        const tail = work.catch(() => undefined);
        this.inputQueues.set(tabId, tail);
        void tail.finally(() => { if (this.inputQueues.get(tabId) === tail) this.inputQueues.delete(tabId); });
        return work;
      });
    } catch (error) {
      controller.abort();
      let cleanup: InputCleanupResult | undefined;
      if (op.inputMayHaveBeenDispatched) {
        try {
          cleanup = this.generation(tabId) === op.generation
            ? await this.releaseAll(tabId)
            : { status: "skipped_detached", releasedKeys: 0, releasedButtons: 0, errorCode: "CDP_CONTEXT_CHANGED" };
        }
        catch (cleanupError) { cleanup = { status: "failed", releasedKeys: 0, releasedButtons: 0, errorCode: safeCode(cleanupError, "CDP_CLEANUP_FAILED") }; }
      }
      throw new CdpInputError(safeCode(error, "CDP_INPUT_FAILED"), "Native input operation did not complete", {
        stage: safeStage(error, stage), inputMayHaveBeenDispatched: op.inputMayHaveBeenDispatched,
        ...(cleanup === undefined ? {} : { cleanup }),
      });
    } finally {
      controller.signal.removeEventListener("abort", quarantine);
      options.signal?.removeEventListener("abort", abort);
    }
  }
  private assertOperation(op: InputOperation, stage: string, requireAttached = true): void {
    check(op.deadline, op.signal, stage);
    if (this.generation(op.tabId) !== op.generation || this.revokedTabs.has(op.tabId) || (requireAttached && !this.attachedTabs.has(op.tabId))) {
      throw new CdpInputError("CDP_REVOKED", "Debugger context was revoked", { stage });
    }
  }
  private state(op: InputOperation): HeldState {
    this.assertOperation(op, "cdp.input.state");
    let state = this.held.get(op.tabId);
    if (!state) {
      state = { generation: op.generation, keys: new Map(), buttons: new Map(), x: 0, y: 0, uncertain: false };
      this.held.set(op.tabId, state);
    }
    return state;
  }
  private buttons(state: HeldState): number {
    let bits = 0;
    for (const button of state.buttons.keys()) bits |= buttonBits[button];
    return bits;
  }
  private modifiers(state: HeldState, explicit?: InputModifiers): number {
    let bits = modifierMask(explicit);
    for (const held of state.keys.values()) bits |= held.key.modifierBit;
    return bits;
  }
  private modifiersExcluding(state: HeldState, identity: string, explicit = 0): number {
    const released = state.keys.get(identity);
    let bits = explicit & ~(released?.key.modifierBit ?? 0);
    for (const [other, held] of state.keys) if (other !== identity) bits |= held.key.modifierBit;
    return bits;
  }
  private async sendInput(op: InputOperation, method: string, params: Record<string, unknown>, stage: string): Promise<void> {
    let invoked = false;
    try {
      await bounded(op.deadline, op.signal, stage, async (signal) => {
        this.assertOperation(op, stage);
        check(op.deadline, signal, stage);
        if (this.hasPhysicalInput(op.tabId) || this.held.get(op.tabId)?.uncertain || this.cleanups.has(op.tabId)) throw new CdpInputError("CDP_INPUT_STATE_UNKNOWN", "Held input cleanup must settle before dispatch", { stage });
        // insertText also needs persistent uncertainty, despite holding no key.
        this.state(op);
        invoked = true;
        op.inputMayHaveBeenDispatched = true;
        await this.trackPhysicalInput(op.tabId, chrome.debugger.sendCommand({ tabId: op.tabId }, method, params));
      }, COMMAND_CAP_MS);
    } catch (error) {
      if (invoked && this.generation(op.tabId) === op.generation) { const state = this.held.get(op.tabId); if (state) state.uncertain = true; }
      throw new CdpInputError(safeCode(error, "CDP_INPUT_FAILED"), "Native input dispatch did not complete", { stage: safeStage(error, stage), inputMayHaveBeenDispatched: invoked });
    }
  }

  private safetyTimer(tabId: number, generation: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (this.generation(tabId) !== generation || !this.attachedTabs.has(tabId)) return;
      const state = this.held.get(tabId);
      if (state) state.uncertain = true;
      void this.releaseAll(tabId).catch(() => undefined);
    }, HELD_SAFETY_MS);
  }
  private async down(op: InputOperation, key: string, options: KeyInputOptions): Promise<void> {
    const state = this.state(op);
    const identity = inputKeyIdentity(key, options.code);
    if (state.keys.has(identity)) throw new CdpInputError("CDP_KEY_ALREADY_HELD", "Key is already held", { stage: "cdp.keyDown.prepare" });
    if (state.keys.size + state.buttons.size >= 16) throw new CdpInputError("CDP_HELD_INPUT_LIMIT", "Too many held inputs", { stage: "cdp.keyDown.prepare" });
    const normalized = normalizeInputKey(key, options.code, this.isMac(), this.isLinux());
    const explicit = modifierMask(options.modifiers) | (options.modifiers === undefined ? normalized.implicitModifiers : 0);
    const held: HeldKey = { key: normalized, modifiers: explicit, timer: this.safetyTimer(op.tabId, op.generation) };
    state.keys.set(identity, held);
    try {
      await this.sendInput(op, "Input.dispatchKeyEvent", this.keyPayload(normalized, "keyDown", this.modifiers(state, explicit)), "cdp.keyDown.dispatch");
    } catch (error) {
      if (error instanceof CdpInputError && !error.inputMayHaveBeenDispatched) { clearTimeout(held.timer); state.keys.delete(identity); }
      throw error;
    }
  }
  private async up(op: InputOperation, key: string, options: KeyInputOptions): Promise<void> {
    const state = this.state(op);
    const identity = inputKeyIdentity(key, options.code);
    const held = state.keys.get(identity);
    if (!held) throw new CdpInputError("CDP_KEY_NOT_HELD", "Key release has no matching down", { stage: "cdp.keyUp.prepare" });
    const explicit = options.modifiers === undefined ? held.modifiers : modifierMask(options.modifiers);
    const modifiers = this.modifiersExcluding(state, identity, explicit);
    await this.sendInput(op, "Input.dispatchKeyEvent", this.keyPayload(held.key, "keyUp", modifiers), "cdp.keyUp.dispatch");
    clearTimeout(held.timer);
    if (state.keys.get(identity) === held) state.keys.delete(identity);
  }
  private keyPayload(key: NormalizedInputKey, direction: "keyDown" | "keyUp", modifiers: number): Record<string, unknown> {
    let effective = key.key;
    if ((modifiers & 8) && /^[a-z]$/.test(effective)) effective = effective.toUpperCase();
    if ((modifiers & 8) && /^[0-9]$/.test(effective)) effective = ")!@#$%^&*("[Number(effective)]!;
    if (modifiers & 8) effective = ({ "-": "_", "=": "+", "[": "{", "]": "}", "\\": "|", ";": ":", "'": "\"", "`": "~", ",": "<", ".": ">", "/": "?" } as Record<string, string>)[effective] ?? effective;
    const printable = Array.from(effective).length === 1;
    const text = (modifiers & 7) ? undefined : printable ? effective : effective === "Enter" ? "\r" : undefined;
    return {
      type: direction === "keyUp" ? "keyUp" : text === undefined ? "rawKeyDown" : "keyDown",
      key: effective, code: key.code, windowsVirtualKeyCode: key.windowsVirtualKeyCode,
      nativeVirtualKeyCode: key.nativeVirtualKeyCode, modifiers, location: key.location,
      isKeypad: key.isKeypad, autoRepeat: false,
      ...(direction === "keyDown" && this.isMac() ? macEditingCommands(key.code, modifiers) : {}),
      ...(direction === "keyDown" && text !== undefined ? { text, unmodifiedText: key.key === "Enter" ? "\r" : key.unmodifiedKey } : {}),
    };
  }
  private async move(op: InputOperation, x: number, y: number, modifiers?: InputModifiers): Promise<void> {
    const state = this.state(op);
    state.x = x; state.y = y;
    if (state.drag) { await this.dragOver(op, state, x, y, modifiers); return; }
    await this.sendInput(op, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y, buttons: this.buttons(state),
      button: state.buttons.keys().next().value ?? "none",
      modifiers: this.modifiers(state, modifiers), pointerType: "mouse",
    }, "cdp.mouseMove.dispatch");
  }
  private async dragOver(op: InputOperation, state: HeldState, x: number, y: number, modifiers?: InputModifiers): Promise<void> {
    const drag = state.drag!;
    const event = { x, y, data: drag.data, modifiers: this.modifiers(state, modifiers) };
    if (!drag.entered) { drag.entered = true; await this.sendInput(op, "Input.dispatchDragEvent", { type: "dragEnter", ...event }, "cdp.drag.enter"); }
    await this.sendInput(op, "Input.dispatchDragEvent", { type: "dragOver", ...event }, "cdp.drag.over");
  }
  /** Only while this tool holds the button, so the user's own drags stay untouched. */
  private async interceptDrags(op: InputOperation, enabled: boolean): Promise<void> {
    await this.readCommand(op.tabId, op.generation, "Input.setInterceptDrags", { enabled }, op.deadline, op.signal, "cdp.drag.intercept").catch(() => undefined);
  }
  private async buttonDown(op: InputOperation, x: number, y: number, button: InputMouseButton, modifiers?: InputModifiers, clickCount = 1): Promise<void> {
    const state = this.state(op);
    if (state.buttons.has(button)) throw new CdpInputError("CDP_BUTTON_ALREADY_HELD", "Mouse button is already held", { stage: "cdp.mouseDown.prepare" });
    if (state.keys.size + state.buttons.size >= 16) throw new CdpInputError("CDP_HELD_INPUT_LIMIT", "Too many held inputs", { stage: "cdp.mouseDown.prepare" });
    state.x = x; state.y = y;
    if (button === "left") await this.interceptDrags(op, true);
    const held = { timer: this.safetyTimer(op.tabId, op.generation) };
    state.buttons.set(button, held);
    try {
      await this.sendInput(op, "Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button, buttons: this.buttons(state),
        modifiers: this.modifiers(state, modifiers), clickCount, pointerType: "mouse",
      }, "cdp.mouseDown.dispatch");
    } catch (error) {
      if (error instanceof CdpInputError && !error.inputMayHaveBeenDispatched) { clearTimeout(held.timer); state.buttons.delete(button); }
      throw error;
    }
  }
  private async buttonUp(op: InputOperation, x: number, y: number, button: InputMouseButton, modifiers?: InputModifiers, clickCount = 1): Promise<void> {
    const state = this.state(op);
    const held = state.buttons.get(button);
    if (!held) throw new CdpInputError("CDP_BUTTON_NOT_HELD", "Mouse release has no matching down", { stage: "cdp.mouseUp.prepare" });
    state.x = x; state.y = y;
    if (button === "left" && state.drag) {
      const { data } = state.drag;
      await this.dragOver(op, state, x, y, modifiers);
      delete state.drag;
      await this.sendInput(op, "Input.dispatchDragEvent", { type: "drop", x, y, data, modifiers: this.modifiers(state, modifiers) }, "cdp.drag.drop");
    }
    await this.sendInput(op, "Input.dispatchMouseEvent", {
      type: "mouseReleased", x, y, button, buttons: this.buttons(state) & ~buttonBits[button],
      modifiers: this.modifiers(state, modifiers), clickCount, pointerType: "mouse",
    }, "cdp.mouseUp.dispatch");
    if (button === "left" && !this.openDialogs.has(op.tabId)) await this.interceptDrags(op, false);
    clearTimeout(held.timer);
    if (state.buttons.get(button) === held) state.buttons.delete(button);
  }
  private async insertText(op: InputOperation, text: string): Promise<void> {
    await this.sendInput(op, "Input.insertText", { text }, "cdp.text.dispatch");
  }
  private validateEvent(event: unknown): InputEvent {
    const result = inputEventSchema.safeParse(event);
    if (!result.success) throw new CdpInputError("INVALID_INPUT", "Invalid typed input event", { stage: "cdp.input.validate" });
    return result.data;
  }
  private validateHold(holdMs: number | undefined): number {
    const value = holdMs ?? 0;
    if (!Number.isInteger(value) || value < 0 || value > MAX_INPUT_HOLD_MS) throw new CdpInputError("INVALID_INPUT", "Input hold is outside the bounded range", { stage: "cdp.input.validateHold" });
    return value;
  }
  private validateModifiers(modifiers: InputModifiers | undefined): void {
    if (modifiers !== undefined && !modifierSchema.safeParse(modifiers).success) throw new CdpInputError("INVALID_INPUT", "Invalid input modifiers", { stage: "cdp.input.validate" });
  }
  private validateText(text: string): void {
    if (typeof text !== "string" || text.length > 1_000_000) throw new CdpInputError("INVALID_INPUT", "Text exceeds the local input limit", { stage: "cdp.text.validate" });
  }
  private parseChord(key: string, options: KeyInputOptions): { key: string; code?: string; modifiers: number } {
    let modifiers = modifierMask(options.modifiers);
    let character = key;
    if (key.length > 1 && key.includes("+")) {
      const parts = key.split("+");
      character = parts.pop()!;
      for (const part of parts) {
        const normalized = normalizeInputKey(part);
        if (!normalized.modifierBit) throw new CdpInputError("INVALID_INPUT", "Unsupported keyboard chord", { stage: "cdp.key.validate" });
        modifiers |= normalized.modifierBit;
      }
    } else if (options.modifiers === undefined) modifiers |= normalizeInputKey(key, options.code).implicitModifiers;
    return { key: character, ...(options.code === undefined ? {} : { code: options.code }), modifiers };
  }
  private validatePath(points: readonly PointerPathPoint[]): void {
    if (!Array.isArray(points) || !points.length || points.length > MAX_INPUT_EVENTS) throw new CdpInputError("INVALID_INPUT", "Pointer path must contain 1 to 128 points", { stage: "cdp.path.validate" });
    let previous = 0;
    for (const point of points) {
      this.validateEvent({ type: "mouseMove", ...point });
      if (point.atMs < previous) throw new CdpInputError("INVALID_INPUT", "Pointer path offsets must be ordered", { stage: "cdp.path.validate" });
      previous = point.atMs;
    }
  }
  private async runPath(op: InputOperation, points: readonly PointerPathPoint[], modifiers?: InputModifiers, base = performance.now()): Promise<void> {
    let previousOffset: number | undefined;
    let previousEnd = base;
    let slipped = 0;
    for (const point of points) {
      // A slow page moves the rest of the path back. It must not abandon a drag halfway.
      const overrun = previousOffset !== undefined && point.atMs > previousOffset ? Math.max(0, previousEnd - (base + point.atMs)) : 0;
      slipped += overrun;
      base += overrun;
      const due = base + point.atMs;
      if (slipped > 600) throw new CdpInputError("INPUT_TIMING_MISSED", "Pointer path cannot catch up overdue moves", { stage: "cdp.path.timing" });
      await waitUntil(due, op, "cdp.path.wait");
      if (performance.now() - due > 150) throw new CdpInputError("INPUT_TIMING_MISSED", "Pointer path missed its timing bound", { stage: "cdp.path.timing" });
      await this.move(op, point.x, point.y, modifiers);
      previousOffset = point.atMs;
      previousEnd = performance.now();
    }
  }
  private isMac(): boolean { return typeof navigator !== "undefined" && /Mac/i.test(navigator.platform); }
  private isLinux(): boolean { return typeof navigator !== "undefined" && /Linux|X11/i.test(navigator.platform); }

  private async handleEvent(source: DebuggerEventSource, method: string, params?: Record<string, unknown>): Promise<void> {
    if (source.tabId === undefined || !params) return;
    if (method === "Page.javascriptDialogOpening") {
      this.openDialogs.add(source.tabId);
      for (const opened of this.dialogWaiters.get(source.tabId) ?? []) opened();
      return;
    }
    if (method === "Page.javascriptDialogClosed") { this.openDialogs.delete(source.tabId); return; }
    if (method === "Input.dragIntercepted") {
      const state = this.held.get(source.tabId);
      if (state?.buttons.has("left")) state.drag = { data: params.data, entered: false };
      return;
    }
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (!sessionId) return;
    if (method === "Target.detachedFromTarget") { this.childSessions.delete(sessionId); return; }
    if (method !== "Target.attachedToTarget" || !this.attachedTabs.has(source.tabId) || this.revokedTabs.has(source.tabId)) return;
    const tabId = source.tabId;
    const generation = this.generation(tabId);
    this.childSessions.set(sessionId, { tabId, sessionId });
    const deadline = OperationDeadline.after(COMMAND_CAP_MS);
    try {
      await bounded(deadline, undefined, "cdp.child.configure", (signal) => {
        check(deadline, signal, "cdp.child.configure");
        if (!this.attachedTabs.has(tabId) || this.revokedTabs.has(tabId) || this.generation(tabId) !== generation) throw new CdpInputError("CDP_REVOKED", "Debugger context changed", { stage: "cdp.child.configure" });
        return chrome.debugger.sendCommand({ tabId, sessionId }, "Target.setAutoAttach", {
          autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
          filter: [{ type: "iframe", exclude: false }],
        });
      });
    } catch { this.childSessions.delete(sessionId); }
  }
}
