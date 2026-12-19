import { describeControl, isEditableElement, SemanticCollector, SemanticResolutionError } from "../observation/semantic.js";
import { OperationDeadline } from "../deadline.js";
import { findPianoKeys, pressedKeys } from "../observation/piano.js";
import { editorText, insertContent, lostFormatting, offerEditor, prepareEditor, readText, searchText } from "../observation/write.js";
import { inspectElement, readPerformance, readStorage } from "../observation/inspect.js";
import { PopupWatch } from "../observation/popups.js";
import { auditPage } from "../observation/audit.js";
import { asksToSignIn, readPageProblems } from "../observation/problems.js";
import { fetchHere } from "../observation/fetch.js";
import { hideGhost, showGhost } from "../observation/ghost.js";
import { letUserPick } from "../observation/pick.js";
import { writtenAt } from "./source-places.js";
import { givenToAnotherToo, lookAtPage, openWithoutSignIn } from "../observation/safety.js";
import { phoneProblems } from "../observation/phone.js";
import { speedLook } from "../observation/speed.js";
import { accessProblems } from "../observation/access.js";
import type {
  ActionRequest,
  ActionResult,
  FindOptions,
  ObserveOptions,
  SemanticSnapshot,
  WaitCondition,
} from "../observation/types.js";
import type {
  AgentActPayload,
  AgentErrorResponse,
  AgentFindPayload,
  AgentObservePayload,
  AgentRequest,
  AgentResponse,
  AgentScrollPayload,
  AgentWaitPayload,
} from "./agent-protocol.js";
import type { MediaControl, MediaState } from "../observation/types.js";

const GLOBAL_KEY = "__godsHandPageAgentV6";

interface NativePoint {
  x: number;
  y: number;
  complete: boolean;
  framePath: number[];
  /** The same point measured inside this frame, for checks against its own document. */
  local: { x: number; y: number };
}

interface AgentGlobalState {
  reconnect: () => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function settleDom(): Promise<void> {
  // Background tabs can throttle or pause requestAnimationFrame. A page
  // action must not depend on a future paint; layout reads force geometry when
  // needed and a microtask lets synchronous event handlers finish.
  await Promise.resolve();
  document.documentElement?.getBoundingClientRect();
}

function safeString(value: unknown, limit = 256): string | undefined {
  return typeof value === "string" && value.length <= limit ? value : undefined;
}

function safeInteger(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

function safeNumber(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseObservePayload(value: unknown): ObserveOptions {
  if (!isRecord(value)) return {};
  const result: ObserveOptions = {};
  const query = safeString(value.query, 256);
  const role = safeString(value.role, 64);
  const limit = safeInteger(value.limit, 1, 500);
  if (query !== undefined) result.query = query;
  if (role !== undefined) result.role = role;
  if (limit !== undefined) result.limit = limit;
  if (typeof value.includeOffscreen === "boolean") result.includeOffscreen = value.includeOffscreen;
  if (typeof value.includeValues === "boolean") result.includeValues = value.includeValues;
  return result;
}

function parseFindPayload(value: unknown): FindOptions {
  const base = parseObservePayload(value);
  return {
    query: base.query ?? "",
    ...(base.role === undefined ? {} : { role: base.role }),
    ...(base.limit === undefined ? {} : { limit: base.limit }),
    ...(base.includeOffscreen === undefined ? {} : { includeOffscreen: base.includeOffscreen }),
  };
}

function parseAction(value: unknown): ActionRequest {
  if (!isRecord(value)) throw new AgentInputError("INVALID_ACTION", "action payload must be an object");
  const actionId = safeString(value.actionId, 128);
  const ref = safeString(value.ref, 128);
  const kind = value.kind;
  if (!actionId || !ref || !["click", "fill", "select", "press", "scroll"].includes(String(kind))) {
    throw new AgentInputError("INVALID_ACTION", "actionId, ref, and a supported kind are required");
  }
  const snapshotId = safeString(value.snapshotId, 128);
  const revision = safeInteger(value.revision, 0, Number.MAX_SAFE_INTEGER);
  const inputMode = value.inputMode === "logical" || value.inputMode === "native" ? value.inputMode : undefined;
  const verificationMode = value.verificationMode === "none" || value.verificationMode === "lightweight" || value.verificationMode === "strict" ? value.verificationMode : undefined;
  const verificationTimeoutMs = safeInteger(value.verificationTimeoutMs, 50, 10_000);
  const action: ActionRequest = {
    actionId,
    ref,
    kind: kind as ActionRequest["kind"],
    ...(snapshotId === undefined ? {} : { snapshotId }),
    ...(revision === undefined ? {} : { revision }),
    ...(inputMode === undefined ? {} : { inputMode }),
    ...(verificationMode === undefined ? {} : { verificationMode }),
    ...(verificationTimeoutMs === undefined ? {} : { verificationTimeoutMs }),
  };
  const inputValue = safeString(value.value, 8_000);
  const key = safeString(value.key, 128);
  const expected = value.expected === undefined ? undefined : parseCondition(value.expected);
  if (inputValue !== undefined) action.value = inputValue;
  if (key !== undefined) action.key = key;
  if (expected !== undefined) action.expected = expected;
  return action;
}

function parseCondition(value: unknown): WaitCondition {
  if (!isRecord(value)) throw new AgentInputError("INVALID_CONDITION", "condition must be an object");
  const kind = value.kind;
  if (![
    "text",
    "textGone",
    "url",
    "refVisible",
    "refEnabled",
    "revisionAtLeast",
    "stable",
  ].includes(String(kind))) {
    throw new AgentInputError("INVALID_CONDITION", "condition kind is unsupported");
  }
  const condition: WaitCondition = { kind: kind as WaitCondition["kind"] };
  const conditionValue = safeString(value.value, 512);
  const ref = safeString(value.ref, 128);
  const revision = safeInteger(value.revision, 0, Number.MAX_SAFE_INTEGER);
  const stableMs = safeInteger(value.stableMs, 50, 30_000);
  if (conditionValue !== undefined) condition.value = conditionValue;
  if (ref !== undefined) condition.ref = ref;
  if (revision !== undefined) condition.revision = revision;
  if (stableMs !== undefined) condition.stableMs = stableMs;
  return condition;
}

function nativePointForElement(element: Element): NativePoint {
  const rects = Array.from(element.getClientRects());
  const viewportRect = rects.find((rect) => rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0);
  const rect = viewportRect ?? element.getBoundingClientRect();
  const localX = Math.min(Math.max(rect.left + Math.min(Math.max(rect.width / 2, 4), Math.max(rect.width - 4, 4)), 1), window.innerWidth - 1);
  const localY = Math.min(Math.max(rect.top + Math.min(Math.max(rect.height / 2, 4), Math.max(rect.height - 4, 4)), 1), window.innerHeight - 1);
  let x = localX;
  let y = localY;
  const framePath: number[] = [];
  let currentWindow: Window = window;
  let complete = true;
  // Frames from another site cannot be measured from inside; the worker adds their offsets.

  try {
    while (currentWindow !== currentWindow.top) {
      const frameElement = currentWindow.frameElement;
      // `instanceof` fails here: the element belongs to the parent page's own classes.
      if (frameElement?.nodeType !== 1) {
        complete = false;
        break;
      }
      const frameRect = frameElement.getBoundingClientRect();
      x += frameRect.left + frameElement.clientLeft;
      y += frameRect.top + frameElement.clientTop;
      const frameIdAttribute = frameElement.getAttribute("data-gods-hand-frame-id");
      const frameId = frameIdAttribute ? Number(frameIdAttribute) : -1;
      framePath.push(Number.isInteger(frameId) && frameId >= 0 ? frameId : -1);
      currentWindow = currentWindow.parent;
    }
  } catch {
    complete = false;
  }

  return { x, y, complete, framePath: framePath.reverse(), local: { x: localX, y: localY } };
}

/** This frame's position in each ancestor's `frames` list, outermost first. Readable across sites. */
function framePosition(): number[] {
  const path: number[] = [];
  for (let current: Window = window; current !== current.parent; current = current.parent) {
    const siblings = current.parent.frames;
    let index = 0;
    while (index < siblings.length && siblings[index] !== current) index += 1;
    path.unshift(index);
  }
  return path;
}

function allElements(root: Document | ShadowRoot = document): Element[] {
  return [...root.querySelectorAll("*")].flatMap((element) => (element.shadowRoot ? [element, ...allElements(element.shadowRoot)] : [element]));
}

const popups = new PopupWatch();
/** The field a fill clicked into, to see afterwards whether the words arrived there. */
let fillTarget: Element | undefined;

/** For words that are not a control, such as a menu title that reacts to hovering. */
function findText(wanted: string): { x: number; y: number; name: string } | undefined {
  const needle = wanted.trim().toLowerCase();
  const saying = (test: (words: string) => boolean): Element[] => allElements().filter((element) => {
    if (["SCRIPT", "STYLE", "NOSCRIPT", "OPTION", "TITLE"].includes(element.tagName)) return false;
    return [...element.childNodes].some((node) => node.nodeType === 3 && test(node.textContent!.replace(/\s+/g, " ").trim().toLowerCase()));
  }).filter((element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden");
  let matches = saying((words) => words === needle);
  // Part of a sentence is enough to find a passage again, when it is too long to be a coincidence.
  if (matches.length === 0 && needle.length >= 20) matches = saying((words) => words.includes(needle)).slice(0, 1);
  if (matches.length !== 1) return undefined;
  bringIntoView(matches[0]!);
  const { x, y } = nativePointForElement(matches[0]!);
  return { x, y, name: wanted };
}

/** What typed keys would reach. Space or Enter on a focused button presses it. */
function focusedControl(): { kind: "editable" | "frame" | "button" | "none"; name: string } {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  if (!element || element === document.body || element === document.documentElement) return { kind: "none", name: "" };
  const name = (element.getAttribute("aria-label") || element.textContent || element.tagName).replace(/\s+/g, " ").trim().slice(0, 60);
  if (["IFRAME", "FRAME"].includes(element.tagName)) return { kind: "frame", name };
  if (isEditableElement(element)) return { kind: "editable", name };
  return element.matches("button, a[href], summary, input, [role=button], [role=link], [role=menuitem], [role=tab], [role=checkbox], [role=switch]") ? { kind: "button", name } : { kind: "none", name };
}

/** Moving a page that already shows the control would push an open menu out of reach. */
function bringIntoView(element: Element): void {
  const { top, left, bottom, right } = element.getBoundingClientRect();
  // Inside a frame this cannot see whether the frame itself is on screen.
  if (window === window.top && top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth) {
    const { local } = nativePointForElement(element);
    if (hitTestMatches(element, local.x, local.y)) return;
  }
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
}

/** Not when the click would land on a link inside the label, such as the terms next to "I agree". */
function worksByLabel(element: Element, hit: Element): boolean {
  if (!(element instanceof HTMLInputElement) || !element.labels) return false;
  const label = [...element.labels].find((candidate) => candidate.contains(hit));
  const inside = hit.closest("a[href], button, input, select, textarea, [role=button], [role=link]");
  return label !== undefined && (inside === null || !label.contains(inside));
}

/** Where to click: the control itself, or its label when the control is hidden behind or beside it. */
function clickPoint(element: Element): NativePoint | undefined {
  const own = nativePointForElement(element);
  if (hitTestMatches(element, own.local.x, own.local.y)) return own;
  if (!(element instanceof HTMLInputElement) || !["radio", "checkbox"].includes(element.type)) return undefined;
  for (const label of element.labels ?? []) {
    const { width, height } = label.getBoundingClientRect();
    if (width === 0 || height === 0) continue;
    const point = nativePointForElement(label);
    if (hitTestMatches(element, point.local.x, point.local.y)) return point;
  }
  return undefined;
}

function hitTestMatches(element: Element, x: number, y: number): boolean {
  const hit = document.elementFromPoint(x, y);
  if (!hit) return false;
  if (hit === element || element.contains(hit)) return true;
  // Styled radio buttons and checkboxes sit under their own label, and a click on it works them.
  if (worksByLabel(element, hit)) return true;
  let root = element.getRootNode();
  while (root instanceof ShadowRoot) {
    if (root.host === hit || root.host.contains(hit)) return true;
    root = root.host.getRootNode();
  }
  return false;
}

function dispatchInputEvents(element: Element, inputType = "insertText"): void {
  element.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType }));
  element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
}

function assertFillable(element: Element): void {
  if (!(element instanceof HTMLSelectElement) && !isEditableElement(element)) {
    throw new AgentInputError("NOT_EDITABLE", "target is not an editable control");
  }
}

function setEditableValue(element: Element, value: string): void {
  assertFillable(element);
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    dispatchInputEvents(element);
    return;
  }
  if (element instanceof HTMLSelectElement) {
    element.value = value;
    dispatchInputEvents(element, "insertReplacementText");
    return;
  }
  if (element instanceof HTMLElement && element.isContentEditable) {
    element.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection?.removeAllRanges();
    selection?.addRange(range);
    if (!document.execCommand("insertText", false, value)) {
      throw new AgentInputError("EDIT_FAILED", "editable control did not accept text insertion");
    }
    dispatchInputEvents(element);
    return;
  }
  throw new AgentInputError("NOT_EDITABLE", "target is not an editable control");
}

function logicalPress(element: Element, key: string): void {
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true }));
  if (key.length === 1) {
    element.dispatchEvent(new KeyboardEvent("keypress", { key, bubbles: true, composed: true }));
  }
  element.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, composed: true }));
}

function scrollContainerFor(element: Element | null, horizontal: boolean): Element | null {
  let current = element;
  while (current) {
    if (current === document.scrollingElement) return current;
    const style = getComputedStyle(current);
    const overflow = horizontal ? style.overflowX : style.overflowY;
    const hasRange = horizontal ? current.scrollWidth > current.clientWidth : current.scrollHeight > current.clientHeight;
    if (hasRange && ["auto", "scroll", "overlay"].includes(overflow)) return current;
    if (current.parentElement) {
      current = current.parentElement;
    } else {
      const root = current.getRootNode();
      current = root instanceof ShadowRoot ? root.host : null;
    }
  }
  return document.scrollingElement;
}

let scrolling: { area: Element; from: number; sideways: boolean } | undefined;
const position = (area: Element, sideways: boolean): number => Math.round(sideways ? area.scrollLeft : area.scrollTop);

/**
 * Where to turn the wheel. With no point given, that is the part of the page a person
 * would mean: what fills the middle, not a menu at the side that also scrolls.
 */
function scrollSpot(sideways: boolean, given?: { x: number; y: number }): { x: number; y: number } {
  const under = (x: number, y: number): Element | null => { const hit = deepElementFromPoint(x, y); return hit && scrollContainerFor(hit, sideways); };
  if (given) {
    const area = under(given.x, given.y);
    scrolling = area ? { area, from: position(area, sideways), sideways } : undefined;
    return given;
  }
  const range = (area: Element): number => (sideways ? area.scrollWidth - area.clientWidth : area.scrollHeight - area.clientHeight);
  const votes = new Map<Element, Array<{ x: number; y: number }>>();
  // The middle first, then outwards. Frames and canvases would take the wheel for themselves.
  for (const [across, down] of [[.5, .5], [.5, .35], [.5, .65], [.4, .5], [.6, .5], [.35, .75], [.65, .75], [.5, .85], [.3, .3], [.7, .3]] as const) {
    const point = { x: Math.round(innerWidth * across), y: Math.round(innerHeight * down) };
    const hit = deepElementFromPoint(point.x, point.y);
    const area = hit && scrollContainerFor(hit, sideways);
    if (!area || range(area) < 2 || hit.matches("iframe, canvas, object, embed")) continue;
    votes.set(area, [...votes.get(area) ?? [], point]);
  }
  const [area, points] = [...votes].sort((a, b) => b[1].length - a[1].length)[0] ?? [document.scrollingElement ?? document.documentElement, [{ x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2) }]];
  scrolling = { area, from: position(area, sideways), sideways };
  return points[0]!;
}

function deepElementFromPoint(x: number, y: number): Element | null {
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

/** What the wheel did. "ok" with nothing moved would send an agent round in circles. */
async function scrollOutcome(): Promise<Record<string, unknown>> {
  if (!scrolling?.area.isConnected) return {};
  const { area, from, sideways } = scrolling;
  let now = position(area, sideways);
  for (let attempt = 0, steady = 0; attempt < 12 && steady < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const next = position(area, sideways);
    steady = next === now ? steady + 1 : 0;
    now = next;
  }
  const range = (): number => Math.max(0, sideways ? area.scrollWidth - area.clientWidth : area.scrollHeight - area.clientHeight);
  let last = range();
  // Feeds load more once their end comes near. Calling that the end would make an agent stop too soon.
  for (const until = Date.now() + 1_600, reached = last; now > from && now >= last - 2 && last === reached && Date.now() < until; last = range()) await new Promise((resolve) => setTimeout(resolve, 60));
  return { moved: now - from, ...(now <= 1 ? { at: "start" } : now >= last - 2 ? { at: "end" } : { at: `${Math.round(now / last * 100)}%` }),
    ...(now === from ? { note: "Nothing moved. This part cannot scroll further that way. To scroll another part, give a coordinate or target inside it" } : {}) };
}

function toAgentError(error: unknown): AgentErrorResponse["error"] {
  if (error instanceof SemanticResolutionError) return { code: error.code, message: error.message };
  if (error instanceof AgentInputError) return { code: error.code, message: error.message };
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return { code: error.code.slice(0, 64), message: error.message.slice(0, 256) };
  }
  return { code: "AGENT_ERROR", message: error instanceof Error ? error.message : "page agent failed" };
}

export class AgentInputError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "AgentInputError";
    this.code = code;
  }
}

class PageAgentRuntime {
  private readonly collector = new SemanticCollector();
  private port: chrome.runtime.Port | null = null;
  private connectionGeneration = 0;

  public connect(): void {
    // Reinjection is only discovery/recovery, not a reason to replace a live port
    // and cancel operations already using it.
    if (this.port !== null) return;
    const generation = ++this.connectionGeneration;
    try {
      const port = chrome.runtime.connect({ name: "gods-hand-page-agent" });
      this.port = port;
      port.onMessage.addListener((message: unknown) => {
        void this.handleMessage(port, generation, message);
      });
      port.onDisconnect.addListener(() => {
        if (this.port === port) {
          this.port = null;
        }
      });
      port.postMessage({
        type: "ready",
        url: location.href,
        title: document.title.slice(0, 200),
        readyAt: new Date().toISOString(),
        agentVersion: 6,
        framePosition: framePosition(),
      });
    } catch {
      this.port = null;
    }
  }

  public disconnect(): void {
    this.port?.disconnect();
    this.port = null;
  }

  private async handleMessage(port: chrome.runtime.Port, generation: number, message: unknown): Promise<void> {
    if (generation !== this.connectionGeneration || this.port !== port || !isRecord(message)) return;
    if (message.type !== "request" || typeof message.id !== "string" || typeof message.method !== "string") return;
    const request = message as unknown as AgentRequest;
    // The deadline wrapper replaces error text; keep ours, which tells the model what to do.
    let original: unknown;
    const run = async (deadline?: OperationDeadline): Promise<Record<string, unknown>> => {
      try { return await this.dispatch(request, deadline); } catch (error) { original = error; throw error; }
    };
    try {
      const deadline = request.deadlineAt === undefined ? undefined : new OperationDeadline(request.deadlineAt);
      const payload = deadline ? await deadline.run(`agent.${request.method}`, () => run(deadline)) : await run();
      this.send(port, {
        type: "response",
        id: request.id,
        ok: true,
        payload: asRecord(payload),
        ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
      });
    } catch (caught) {
      const timedOut = caught instanceof Error && "code" in caught && caught.code === "OPERATION_TIMEOUT";
      const error = timedOut ? caught : original ?? caught;
      const details = toAgentError(error);
      const stage = error instanceof Error && "stage" in error ? error.stage : undefined;
      const preInputFailure = ["STALE_SNAPSHOT", "REF_NOT_FOUND", "NOT_ACTIONABLE", "INVALID_ACTION", "INVALID_SCROLL", "NOT_EDITABLE", "OPTION_NOT_FOUND"].includes(details.code);
      const inputMayHaveBeenDispatched = (request.method === "act_logical" || request.method === "scroll") && !preInputFailure;
      this.send(port, { type: "response", id: request.id, ok: false, error: {
        ...details,
        ...(typeof stage === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(stage) ? { stage } : {}),
        ...(["act_logical", "scroll"].includes(request.method) ? { inputMayHaveBeenDispatched } : {}),
      }, ...(request.traceId === undefined ? {} : { traceId: request.traceId }) });
    }
  }

  private send(port: chrome.runtime.Port, message: AgentResponse): void {
    try {
      port.postMessage(message);
    } catch {
      if (this.port === port) this.port = null;
    }
  }

  private async dispatch(request: AgentRequest, deadline?: OperationDeadline): Promise<Record<string, unknown>> {
    deadline?.throwIfExpired(`agent.${request.method}`);
    switch (request.method) {
      case "find_text":
        return { match: isRecord(request.payload) && typeof request.payload.text === "string" ? findText(request.payload.text) ?? null : null };
      case "scroll_spot": {
        const { sideways, x, y } = isRecord(request.payload) ? request.payload : {};
        return { ...scrollSpot(sideways === true, typeof x === "number" && typeof y === "number" ? { x, y } : undefined) };
      }
      case "scroll_outcome":
        return scrollOutcome();
      case "opened":
        return { ...await popups.opened() };
      case "focus_info":
        return focusedControl();
      case "frame_offset": {
        const child = isRecord(request.payload) ? window.frames[Number(request.payload.index)] : undefined;
        const frame = allElements().find((element) => "contentWindow" in element && (element as HTMLIFrameElement).contentWindow === child);
        if (!child || !frame) throw new AgentInputError("FRAME_NOT_FOUND", "the embedded frame is no longer on the page");
        const before = frame.getBoundingClientRect();
        if (before.bottom <= 0 || before.top >= innerHeight) frame.scrollIntoView({ block: "center", behavior: "instant" });
        const rect = frame.getBoundingClientRect();
        return { x: rect.left + frame.clientLeft, y: rect.top + frame.clientTop };
      }
      case "page_facts":
        return { storage: readStorage(), performance: readPerformance() };
      case "element_inspect": {
        const ref = isRecord(request.payload) ? safeString(request.payload.ref, 128) : undefined;
        if (!ref) throw new AgentInputError("INVALID_ACTION", "ref is required");
        return inspectElement(this.collector.resolve(ref).element);
      }
      case "audit":
        return { silent: await auditPage() };
      case "page_text": {
        const { find, tail } = isRecord(request.payload) ? request.payload : {};
        const wanted = { find: typeof find === "string" ? find : undefined, tail: typeof tail === "number" ? tail : undefined };
        const signIn = asksToSignIn();
        return asRecord({ ...wanted.find === undefined && wanted.tail === undefined ? await readText() : await searchText(wanted), ...(signIn === undefined ? {} : { signIn }) });
      }
      case "page_fetch": {
        if (!isRecord(request.payload) || typeof request.payload.url !== "string") throw new AgentInputError("INVALID_INPUT", "url is required");
        const { url, find, tail } = request.payload;
        const stop = AbortSignal.timeout(Math.max(1_000, (request.deadlineAt ?? Date.now() + 20_000) - Date.now() - 500));
        try { return await fetchHere(url, { find: typeof find === "string" ? find : undefined, tail: typeof tail === "number" ? tail : undefined }, stop); }
        catch (error) {
          if (stop.aborted) throw new AgentInputError("FETCH_TIMED_OUT", "The server did not answer in time");
          const { code, message } = error as Error & { code?: unknown };
          throw new AgentInputError(typeof code === "string" ? code : "FETCH_FAILED", message.slice(0, 250));
        }
      }
      case "ghost": {
        const { x, y, words, click, hidden } = isRecord(request.payload) ? request.payload : {};
        if (typeof hidden === "boolean") hideGhost(hidden);
        else if (typeof x === "number" && typeof y === "number") showGhost(x, y, safeString(words, 80) ?? "", click === true);
        return {};
      }
      case "written_at": {
        const texts = isRecord(request.payload) && Array.isArray(request.payload.texts) ? request.payload.texts.slice(0, 60).map((words) => String(words).slice(0, 2_000)) : [];
        return { places: Object.fromEntries(await writtenAt(texts, location.href)) };
      }
      case "fill_check": {
        // Around typing: did the click land in a field, and did the words arrive there? Only yes or no leaves the page, never the value.
        const { text: wanted = "", phase } = (isRecord(request.payload) ? request.payload : {}) as { text?: string; phase?: string };
        const dialog = (inside: Element | null): string | undefined => {
          const box = [...document.querySelectorAll<HTMLElement>("[role=dialog], [role=alertdialog], dialog[open]")].find((one) => one.getClientRects().length > 0 && !(inside && one.contains(inside) && isEditableElement(inside)));
          return box && (box.getAttribute("aria-label") || box.querySelector("h1, h2, h3, [role=heading]")?.textContent || box.innerText || "a dialog").replace(/\s+/g, " ").trim().slice(0, 80);
        };
        if (phase === "dialog") {
          // Asked when a control could not be used: is something open over the page, and how does one get rid of it?
          const area = (one: Element): number => one.getBoundingClientRect().width * one.getBoundingClientRect().height;
          const open = [...document.querySelectorAll<HTMLElement>("[role=dialog], [role=alertdialog], dialog[open]")].filter((one) => one.getClientRects().length > 0 && area(one) > 20_000);
          // Of several, the one over the middle of the page is the one in the way; a banner at the edge is not.
          const middle = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
          const box = open.find((one) => one.contains(middle)) ?? open.sort((a, b) => area(b) - area(a))[0];
          const called = box && (box.getAttribute("aria-label") || box.querySelector("h1, h2, h3, [role=heading]")?.textContent || box.innerText || "a dialog").replace(/\s+/g, " ").trim().slice(0, 80);
          return { arrived: true, cursorIn: "", ...(box ? { dialog: called, offers: [...box.querySelectorAll("button, [role=button], a[href]")].filter((one) => one.getClientRects().length > 0).map((one) => describeControl(one).name.slice(0, 40)).filter(Boolean).slice(0, 4) } : {}) };
        }
        if (phase === "before") {
          let field = document.activeElement;
          while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
          const typable = field !== null && (isEditableElement(field) || field instanceof HTMLSelectElement || ["IFRAME", "FRAME"].includes(field.tagName));
          fillTarget = typable && field !== null && !["IFRAME", "FRAME"].includes(field.tagName) ? field : undefined;
          const covering = typable ? undefined : dialog(field);
          // Editors that draw themselves take keys on an ordinary element, so only a clear obstacle counts.
          return { arrived: typable || (covering === undefined && field !== null && field !== document.body), cursorIn: field && field !== document.body ? describeControl(field).name.slice(0, 60) : "", ...(covering ? { dialog: covering } : {}) };
        }
        const field = fillTarget?.isConnected ? fillTarget : undefined;
        fillTarget = undefined;
        const holds = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : field instanceof HTMLElement && field.isContentEditable ? field.innerText : undefined;
        const covering = dialog(field ?? null);
        return { arrived: wanted === "" || holds === undefined || holds.trim() !== "", cursorIn: "", ...(covering ? { dialog: covering } : {}) };
      }
      case "speed_look":
        return asRecord(await speedLook());
      case "access_look":
        return { problems: accessProblems() };
      case "phone_look":
        return { problems: phoneProblems() };
      case "another_look": {
        const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
        return { findings: await givenToAnotherToo(list(isRecord(request.payload) ? request.payload.urls : []), list(isRecord(request.payload) ? request.payload.ownNow : [])) };
      }
      case "unsigned_look":
        return { findings: await openWithoutSignIn(isRecord(request.payload) && Array.isArray(request.payload.urls) ? request.payload.urls.map(String) : []) };
      case "safety_look":
        return asRecord(await lookAtPage());
      case "pick": {
        const picked = await letUserPick(45_000);
        if (!picked) throw new AgentInputError("NOTHING_PICKED", "The user did not click anything on the page. Ask them to try again, or to describe it");
        return { ...inspectElement(picked), name: describeControl(picked).name.slice(0, 100) };
      }
      case "has_text": {
        const wanted = isRecord(request.payload) ? String(request.payload.text ?? "").replace(/\s+/g, " ").trim().toLowerCase() : "";
        const says = (value: string): boolean => value.replace(/\s+/g, " ").toLowerCase().includes(wanted);
        return { shown: wanted !== "" && (says(document.body?.innerText ?? "") || [...document.querySelectorAll("input")].some((input) => !["password", "hidden"].includes(input.type) && input.offsetParent !== null && says(input.value))) };
      }
      case "nearby": {
        // How far up the page one must go from each control to meet the given words:
        // the control in the right card is always closer than the same one in another card.
        if (!isRecord(request.payload) || !Array.isArray(request.payload.refs) || typeof request.payload.within !== "string") throw new AgentInputError("INVALID_ACTION", "refs and within are required");
        const words = request.payload.within.replace(/\s+/g, " ").trim().toLowerCase();
        const says = (element: Element): boolean => `${element.getAttribute("aria-label") ?? ""} ${element.textContent ?? ""}`.replace(/\s+/g, " ").toLowerCase().includes(words);
        const distance: Record<string, number> = {};
        for (const ref of request.payload.refs.slice(0, 60).map(String)) {
          let element: Element | null = this.collector.elementFor(ref);
          for (let steps = 0; element && element !== document.body && steps < 30; steps += 1) {
            if (says(element)) { distance[ref] = steps; break; }
            element = element.parentElement ?? (element.getRootNode() instanceof ShadowRoot ? (element.getRootNode() as ShadowRoot).host : null);
          }
        }
        return { distance };
      }
      case "link_at": {
        const at = isRecord(request.payload) ? document.elementFromPoint(Number(request.payload.x), Number(request.payload.y)) : null;
        popups.mark(at);
        const link = at?.closest<HTMLAnchorElement>("a[href]");
        return { href: link?.href ?? null, newTab: link?.target === "_blank" };
      }
      case "piano_keys":
        return asRecord(findPianoKeys());
      case "piano_pressed":
        return asRecord(pressedKeys());
      case "write_offer":
        return asRecord(offerEditor());
      case "write_prepare": {
        const where = isRecord(request.payload) ? request.payload.where : undefined;
        return asRecord(prepareEditor(where === "replace" || where === "cursor" ? where : "end"));
      }
      case "write_insert":
        if (!isRecord(request.payload) || typeof request.payload.content !== "string") throw new AgentInputError("INVALID_INPUT", "content is required");
        return asRecord(insertContent(request.payload.content));
      case "write_read":
        return { text: await editorText(isRecord(request.payload) && typeof request.payload.content === "string" ? request.payload.content : ""), lost: isRecord(request.payload) && typeof request.payload.content === "string" ? lostFormatting(request.payload.content) : [] };
      case "page_problems":
        return asRecord(readPageProblems());
      case "media_state":
        return { media: this.readMediaState() };
      case "media_control":
        return { media: await this.controlMedia(request.payload, deadline) };
      case "observe": {
        const snapshot = this.collector.observe(parseObservePayload(request.payload));
        return { snapshot };
      }
      case "find": {
        const snapshot = this.collector.find(parseFindPayload(request.payload));
        return { matches: snapshot };
      }
      case "scroll":
        return this.scroll(request.payload);
      case "drag_prepare":
        return this.prepareDrag(request.payload);
      case "act_prepare":
        return this.prepareAction(request.payload);
      case "act_logical":
        return this.executeLogicalAction(request.payload, deadline);
      case "act_verify":
        return this.verifyAction(request.payload, deadline);
      case "wait":
        return this.wait(request.payload, deadline);
      default:
        throw new AgentInputError("UNKNOWN_METHOD", "page agent method is unsupported");
    }
  }

  private async scroll(payload: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(payload)) throw new AgentInputError("INVALID_SCROLL", "scroll payload must be an object");
    const request = payload as AgentScrollPayload;
    const ref = safeString(request.ref, 128);
    const snapshotId = safeString(request.snapshotId, 128);
    const revision = safeInteger(request.revision, 0, Number.MAX_SAFE_INTEGER);
    const direction = request.direction;
    if (direction !== undefined && !["up", "down", "left", "right"].includes(direction)) {
      throw new AgentInputError("INVALID_SCROLL", "scroll direction is unsupported");
    }
    await settleDom();
    const element = ref ? this.collector.resolve(ref, snapshotId, revision).element : null;
    if (element && !direction) {
      element.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
    } else {
      const amount = safeInteger(request.amount, 1, 10_000) ?? 600;
      if (!direction) throw new AgentInputError("INVALID_SCROLL", "direction or ref is required");
      // A reference plus direction targets its nearest scrolling container;
      // ref-only retains the existing bring-into-view behavior. Without a ref,
      // honor a focused control's container before falling back to the document.
      const container = scrollContainerFor(element ?? document.activeElement, direction === "left" || direction === "right");
      const offset: ScrollToOptions = {
        top: direction === "down" ? amount : direction === "up" ? -amount : 0,
        left: direction === "right" ? amount : direction === "left" ? -amount : 0,
        behavior: "auto",
      };
      if (container && container !== document.scrollingElement) container.scrollBy(offset);
      else window.scrollBy(offset);
    }
    await settleDom();
    this.collector.markDirty();
    const snapshot = this.collector.observe({ includeOffscreen: false, limit: 300 });
    return { snapshot };
  }

  private async prepareDrag(payload: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(payload) || !isRecord(payload.source) || !isRecord(payload.target)) {
      throw new AgentInputError("INVALID_DRAG", "drag source and target selectors are required");
    }
    const selector = (value: Record<string, unknown>): { query: string; role?: string; limit?: number } => {
      const query = safeString(value.query, 8_000);
      const role = safeString(value.role, 64);
      const limit = safeInteger(value.limit, 1, 10);
      if (!query) throw new AgentInputError("INVALID_DRAG", "drag selectors require a non-empty query");
      return { query, ...(role === undefined ? {} : { role }), ...(limit === undefined ? {} : { limit }) };
    };
    await settleDom();
    const pair = this.collector.findPair(selector(payload.source), selector(payload.target));
    const sourcePoint = nativePointForElement(pair.source.element);
    const targetPoint = nativePointForElement(pair.target.element);
    if (!sourcePoint.complete || !targetPoint.complete) {
      throw new AgentInputError("UNSUPPORTED_FRAME_INPUT", "drag targets must be in the top frame");
    }
    if (!hitTestMatches(pair.source.element, sourcePoint.local.x, sourcePoint.local.y) || !hitTestMatches(pair.target.element, targetPoint.local.x, targetPoint.local.y)) {
      throw new AgentInputError("TARGET_OCCLUDED", "drag target is not the hit-tested element at its action point");
    }
    return {
      snapshotId: pair.snapshot.snapshotId,
      revision: pair.snapshot.revision,
      source: { ref: pair.source.node.ref, x: sourcePoint.x, y: sourcePoint.y, coordinateSpace: "top-viewport-css-px" },
      target: { ref: pair.target.node.ref, x: targetPoint.x, y: targetPoint.y, coordinateSpace: "top-viewport-css-px" },
    };
  }

/**
   * A ref from an earlier answer still means the same control if its role and name are the
   * same, even when a menu opened or a counter moved since. A control that now says
   * something else is refused: lists reuse their rows.
   */
  private resolveAgain(request: { ref: string; snapshotId?: string | undefined; revision?: number | undefined }): ReturnType<SemanticCollector["resolve"]> {
    try { return this.collector.resolve(request.ref, request.snapshotId, request.revision); }
    catch (error) {
      if (!(error instanceof SemanticResolutionError) || !["STALE_SNAPSHOT", "REF_NOT_FOUND"].includes(error.code) || request.snapshotId !== undefined || request.revision !== undefined) throw error;
      const before = this.collector.known(request.ref);
      this.collector.markDirty();
      this.collector.observe({ includeOffscreen: true, limit: 500 });
      if (before === undefined || this.collector.known(request.ref) !== before) throw new SemanticResolutionError("STALE_SNAPSHOT", "The page changed and this ref no longer means the same thing. Use the visible name, or page_read for new refs");
      return this.collector.resolve(request.ref);
    }
  }

  private async prepareAction(payload: unknown): Promise<Record<string, unknown>> {
    const request = parseAction(payload);
    await settleDom();
    const resolved = this.resolveAgain(request);
    const beforeRevision = resolved.snapshot.revision;
    if (request.kind === "fill") {
      if (request.value === undefined) throw new AgentInputError("INVALID_ACTION", "fill requires value");
      assertFillable(resolved.element);
    }

    if ((request.kind !== "click" && request.kind !== "fill" && request.kind !== "press") || request.inputMode === "logical") {
      return { action: { status: "prepared", actionId: request.actionId, kind: request.kind, ref: request.ref, execution: "logical", beforeRevision, afterRevision: beforeRevision } satisfies ActionResult };
    }

    bringIntoView(resolved.element);
    if (resolved.element instanceof HTMLElement) {
      resolved.element.focus({ preventScroll: true });
    }
    await settleDom();
    const point = clickPoint(resolved.element);
    if (!point) {
      throw new AgentInputError("TARGET_OCCLUDED", "target is not the hit-tested element at its click point");
    }
    this.collector.markDirty();
    const snapshot = this.collector.observe({ includeOffscreen: true, limit: 500 });
    return {
      action: {
        status: "prepared",
        actionId: request.actionId,
        kind: request.kind,
        ref: request.ref,
        execution: "native",
        nativeInput: {
          coordinateSpace: point.complete ? "top-viewport-css-px" : "frame-viewport-css-px",
          complete: point.complete,
          x: point.x,
          y: point.y,
          ...(request.kind === "fill" && request.value !== undefined ? { text: request.value } : {}),
          ...(request.kind === "press" && request.key !== undefined ? { key: request.key } : {}),
          framePath: point.framePath,
        },
        beforeRevision,
        afterRevision: snapshot.revision,
        snapshot,
      } satisfies ActionResult,
    };
  }

  private async executeLogicalAction(payload: unknown, deadline?: OperationDeadline): Promise<Record<string, unknown>> {
    const request = parseAction(payload);
    await settleDom();
    const resolved = this.collector.resolve(request.ref, request.snapshotId, request.revision);
    const beforeRevision = resolved.snapshot.revision;
    const element = resolved.element as HTMLElement;
    if (request.kind === "fill") assertFillable(element);
    // Logical execution does not go through the native prepare path, so keep
    // the same visible-target occlusion guard when a dirty snapshot is
    // revalidated rather than rejected for an unrelated mutation. Stable
    // logical actions retain their existing offscreen behavior.
    if (this.collector.isDirty() && resolved.node.state.visible) {
      const point = nativePointForElement(element);
      if (!hitTestMatches(element, point.local.x, point.local.y)) {
        throw new AgentInputError("TARGET_OCCLUDED", "target is not the hit-tested element at its action point");
      }
    }
    element.focus({ preventScroll: true });

    deadline?.throwIfExpired("agent.act_logical.input");
    switch (request.kind) {
      case "click":
        element.click();
        break;
      case "fill":
        if (request.value === undefined) throw new AgentInputError("INVALID_ACTION", "fill requires value");
        setEditableValue(element, request.value);
        break;
      case "select": {
        if (request.value === undefined || !(element instanceof HTMLSelectElement)) {
          throw new AgentInputError("INVALID_ACTION", "select requires a select element and value");
        }
        const wanted = request.value.trim().toLowerCase();
        const options = Array.from(element.options);
        const choice = options.find((option) => option.value === request.value)
          ?? options.find((option) => option.label.trim().toLowerCase() === wanted);
        if (!choice) throw new AgentInputError("OPTION_NOT_FOUND", `No such option. Available: ${options.map((option) => option.label.trim()).join(", ")}`);
        choice.selected = true;
        dispatchInputEvents(element, "insertReplacementText");
        break;
      }
      case "press":
        if (!request.key) throw new AgentInputError("INVALID_ACTION", "press requires key");
        logicalPress(element, request.key);
        break;
      case "scroll":
        element.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
        break;
    }

    await settleDom();
    this.collector.markDirty();
    const snapshot = this.collector.observe({ includeOffscreen: false, limit: 300 });
    const verificationMode = request.verificationMode ?? (request.expected ? "strict" : "none");
    if (verificationMode === "strict" && request.expected) {
      const verified = await this.waitForCondition(request.expected, request.verificationTimeoutMs ?? 2_000, deadline);
      if (!verified) throw new AgentInputError("POSTCONDITION_FAILED", "action postcondition was not observed");
    } else if (verificationMode === "lightweight" && request.expected) {
      const verified = await this.waitForCondition(request.expected, request.verificationTimeoutMs ?? 250, deadline);
      if (!verified) throw new AgentInputError("POSTCONDITION_NOT_OBSERVED", "action postcondition was not observed within the lightweight budget");
    }
    return {
      action: {
        status: "ok",
        actionId: request.actionId,
        kind: request.kind,
        ref: request.ref,
        execution: "logical",
        beforeRevision,
        afterRevision: snapshot.revision,
        snapshot,
      } satisfies ActionResult,
    };
  }

  private async verifyAction(payload: unknown, deadline?: OperationDeadline): Promise<Record<string, unknown>> {
    if (!isRecord(payload)) throw new AgentInputError("INVALID_ACTION", "verification payload must be an object");
    const actionId = safeString(payload.actionId, 128) ?? "unknown";
    const kind = safeString(payload.kind, 32) as ActionRequest["kind"] | undefined;
    const ref = safeString(payload.ref, 128) ?? "unknown";
    const expected = payload.expected === undefined ? undefined : parseCondition(payload.expected);
    const verificationMode = payload.verificationMode === "lightweight" || payload.verificationMode === "strict" ? payload.verificationMode : expected ? "strict" : "none";
    const verificationTimeoutMs = safeInteger(payload.verificationTimeoutMs, 50, 10_000) ?? (verificationMode === "lightweight" ? 250 : 2_000);
    if (verificationMode !== "none" && expected && !(await this.waitForCondition(expected, verificationTimeoutMs, deadline))) {
      throw new AgentInputError(verificationMode === "lightweight" ? "POSTCONDITION_NOT_OBSERVED" : "POSTCONDITION_FAILED", "action postcondition was not observed");
    }
    const snapshot = this.collector.observe({ includeOffscreen: false, limit: 300 });
    return {
      action: {
        status: "ok",
        actionId,
        kind: kind ?? "click",
        ref,
        execution: "native",
        beforeRevision: snapshot.revision,
        afterRevision: snapshot.revision,
        snapshot,
      } satisfies ActionResult,
    };
  }

  private async wait(payload: unknown, deadline?: OperationDeadline): Promise<Record<string, unknown>> {
    if (!isRecord(payload)) throw new AgentInputError("INVALID_WAIT", "wait payload must be an object");
    const condition = parseCondition(payload.condition);
    const timeoutMs = safeInteger(payload.timeoutMs, 50, 30_000) ?? 10_000;
    const satisfied = await this.waitForCondition(condition, timeoutMs, deadline);
    const snapshot = this.collector.observe({ includeOffscreen: false, limit: 300 });
    return { condition, satisfied, snapshot };
  }

  private findMedia(): HTMLMediaElement | null {
    const media = Array.from(document.querySelectorAll("audio,video")) as HTMLMediaElement[];
    return media.find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && !candidate.ended;
    }) ?? media[0] ?? null;
  }

  private readMediaState(): MediaState {
    const media = this.findMedia();
    if (!media) return { found: false };
    const state: MediaState = {
      found: true,
      kind: media instanceof HTMLVideoElement ? "video" : "audio",
      paused: media.paused,
      muted: media.muted,
      volume: media.volume,
      currentTime: media.currentTime,
      readyState: media.readyState,
      ended: media.ended,
      playbackRate: media.playbackRate,
    };
    if (Number.isFinite(media.duration)) state.duration = media.duration;
    return state;
  }

  private async controlMedia(payload: unknown, deadline?: OperationDeadline): Promise<MediaState> {
    if (!isRecord(payload)) throw new AgentInputError("INVALID_MEDIA_CONTROL", "media control payload must be an object");
    const control = payload.control;
    if (!["setVolume", "ensureUnmuted", "ensurePlaying"].includes(String(control))) {
      throw new AgentInputError("INVALID_MEDIA_CONTROL", "unsupported media control");
    }
    const media = this.findMedia();
    if (!media) throw new AgentInputError("MEDIA_NOT_FOUND", "no audio or video element is present");
    const typedControl = control as MediaControl;
    if (typedControl === "setVolume") {
      const volume = safeNumber(payload.volume, 0, 1);
      if (volume === undefined) throw new AgentInputError("INVALID_MEDIA_CONTROL", "setVolume requires a number from 0 to 1");
      media.volume = volume;
      media.muted = volume === 0;
    } else if (typedControl === "ensureUnmuted") {
      media.muted = false;
      if (media.volume === 0) media.volume = 0.5;
    } else {
      deadline?.throwIfExpired("agent.media.play");
      if (media.ended) media.currentTime = 0;
      if (media.paused) {
        try { await media.play(); }
        catch { throw new AgentInputError("MEDIA_PLAY_FAILED", "media playback was rejected by the page"); }
      }
    }
    await settleDom();
    return this.readMediaState();
  }

  private async waitForCondition(condition: WaitCondition, timeoutMs: number, deadline?: OperationDeadline): Promise<boolean> {
    const started = Date.now();
    while (Date.now() - started <= timeoutMs) {
      deadline?.throwIfExpired("agent.wait");
      if (this.conditionSatisfied(condition)) return true;
      await sleep(50);
    }
    return this.conditionSatisfied(condition);
  }

  private conditionSatisfied(condition: WaitCondition): boolean {
    switch (condition.kind) {
      case "text":
        return Boolean(condition.value && (document.body?.innerText ?? "").includes(condition.value));
      case "textGone":
        return Boolean(condition.value && !(document.body?.innerText ?? "").includes(condition.value));
      case "url":
        return Boolean(condition.value && location.href.includes(condition.value));
      case "refVisible":
      case "refEnabled": {
        if (!condition.ref) return false;
        try {
          if (this.collector.isDirty()) this.collector.observe({ includeOffscreen: true, limit: 500 });
          const target = this.collector.resolve(condition.ref);
          return condition.kind === "refVisible" ? target.node.state.visible : target.node.state.enabled;
        } catch {
          return false;
        }
      }
      case "revisionAtLeast":
        if (this.collector.isDirty()) this.collector.observe({ includeOffscreen: true, limit: 500 });
        return (this.collector.getCurrentSnapshot()?.revision ?? 0) >= (condition.revision ?? Number.MAX_SAFE_INTEGER);
      case "stable":
        return this.collector.stableFor(condition.stableMs ?? 250);
    }
  }
}

const scope = globalThis as unknown as Record<string, unknown>;
const existing = scope[GLOBAL_KEY] as AgentGlobalState | undefined;
if (existing) {
  existing.reconnect();
} else {
  const runtime = new PageAgentRuntime();
  const state: AgentGlobalState = { reconnect: () => runtime.connect() };
  // Chrome closes the port of a page it keeps for Back and Forward, without telling
  // the page. Dropping it first lets the restored page connect again.
  window.addEventListener("pagehide", () => runtime.disconnect());
  window.addEventListener("pageshow", (event) => { if (event.persisted) runtime.connect(); });
  scope[GLOBAL_KEY] = state;
  runtime.connect();
}
