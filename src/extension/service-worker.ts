import {
  createErrorResponse,
  createRequest,
  createSuccessResponse,
  encodeBridgeMessage,
  parseBridgeMessage,
  unreadableRequest,
  type BridgeMessage,
  type BridgeRequest,
} from "../protocol.js";
import { DebuggerController, CdpInputError } from "./debugger-controller.js";
import type { AgentMethod, AgentRequest, AgentResponse, AgentReadyMessage } from "./agent-protocol.js";
import type {
  ActRequest,
  FindRequest,
  FindResult,
  FrameReference,
  ObservationEnvelope,
  ObservationResult,
  ObserveRequest,
  ScrollRequest,
  SemanticSnapshot,
  WaitRequest,
} from "../observation/types.js";
import { AGENT_REQUEST_TIMEOUTS, BRIDGE_REQUEST_TIMEOUTS, type AgentRequestTimeoutMethod } from "../timeouts.js";
import { ACTIVITY_KEY, readSettings, type Activity } from "./settings.js";
import { fitToKeys, heldKeys, parseTune, pitchName } from "../input/tune.js";
import { TabGate } from "./tab-gate.js";
import { OperationDeadline } from "../deadline.js";
import { RequestContext, requestStage } from "./request-context.js";
import { inspectCode } from "./inspect.js";
import { ComputerTool } from "./computer.js";
import { showAccess, type TabAccess } from "./icon.js";
import { DebugCapture, isAdHost } from "./debug-capture.js";
import { reloadIfUpdated } from "./self-update.js";
import { listenToRecorders, readMoments, startLearning, stopLearning, syncRecorders } from "./recorder-host.js";
import { tellStory } from "../observation/rewind.js";
import { cookieFindings, sortFindings, type SafetyFinding } from "../observation/safety.js";
import { access, covered, denied, isBlocked, isOwnSite, loadAccess, refuse, siteName } from "./access.js";
import { addAgentTab, cameFrom, forgetAgentTab, isAgentTab, openAgentTab } from "./agent-tabs.js";
import { isLocalUrl, TabSessionManager } from "./session-manager.js";
import { InputSequenceRunner, type InputContext } from "./input-runner.js";
import type { KeyPressRequest } from "../input/events.js";
import { ActionJournal } from "./action-journal.js";
import type { Phase5Payloads } from "../phase5/schemas.js";
import { redactUrl } from "../observation/redaction.js";

const MIN_RECONNECT_DELAY_MS = 250;
// Poll briskly while an editor is likely to start, then let the worker sleep;
// the 30-second alarm keeps trying after that.
const MAX_RECONNECT_DELAY_MS = 5_000;
const MAX_QUICK_RECONNECTS = 60;
const HEARTBEAT_INTERVAL_MS = 20_000;
const AGENT_CONNECTION_TIMEOUT_MS = 10_000;
const FRAME_PATIENCE_MS = 800;

interface AgentConnection {
  port: chrome.runtime.Port;
  tabId: number;
  frameId: number;
  documentId: string | null;
  url: string;
  title: string;
  epoch: string;
  ready: boolean;
  framePosition: number[];
}

interface PendingAgentRequest {
  connection: AgentConnection;
  resolve: (payload: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface AgentWaiter {
  tabId: number;
  frameId?: number;
  documentId?: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (connections: AgentConnection[]) => void;
}

let socket: WebSocket | null = null;
let handshakeRequestId: string | null = null;
let authenticated = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let connectInFlight = false;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let authBlocked = false;
let transportGeneration = 0;
let debuggerController: DebuggerController | null = null;
/** Set when the files on disk are newer than this running worker, as after a rebuild. */
let outdated = false;
const RELOAD_NEEDED = { message: "The Gods Hand extension was updated. Ask the user to click the reload arrow on it at chrome://extensions", code: "EXTENSION_RELOAD_NEEDED" };

const agentConnections = new Map<string, AgentConnection>();
const pendingAgentRequests = new Map<string, PendingAgentRequest>();
const agentWaiters: AgentWaiter[] = [];
const lastDetaches = new Map<number, { reason: string; controllerInitiated: boolean; at: string }>();
const documentVersions = new Map<number, number>();
const navigatingTabs = new Set<number>();
const activeRequests = new Map<RequestContext, WebSocket>();
let lastRequestAt = 0;
const actionJournal = new ActionJournal();
const sessions = new TabSessionManager({
  ready: loadAccess, denied, covered,
  onChange: (tabId) => refreshIcon(tabId),
  onRevoke: (session, reason) => {
    debugCapture.stop(session.tabId);
    void inputRunner.cancelTab(session.tabId, reason).catch(() => undefined);
    closeAgentsForTab(session.tabId);
    // Slow physical cleanup must not hold the registry's transition lock or
    // block unrelated tabs. The grant is already removed synchronously.
    void detachManaged(session.tabId);
  },
});
const debugCapture = new DebugCapture({ send: (tabId, method, params) => getDebuggerController().query(tabId, method, params) });
const inputRunner = new InputSequenceRunner({
  resolveContext: (tabId) => resolveInputContext(tabId),
  validateContext: (context) => validateInputContext(context),
  dispatch: async (context, event, signal) => {
    await validateInputContext(context);
    await getDebuggerController().dispatchEvent(context.tabId, event, { signal });
  },
  release: async (context) => {
    await validateInputContext(context);
    await getDebuggerController().release(context.tabId);
  },
});
const tabGate = new TabGate((tabId) => inputRunner.isTabBusy(tabId));
const computer = new ComputerTool({
  controller: () => getDebuggerController(),
  // Capture starts with the first action, so errors an action causes are already recorded.
  attach: async (tabId, context) => { await attachAuthorizedInput(tabId, context); await debugCapture.start(tabId); },
  exclusive: (tabId, operation) => tabGate.exclusive(tabId, operation),
  play: async (tabId, events, context) => {
    const sequenceId = crypto.randomUUID();
    await tabGate.submitInput(tabId, async () => {
      await resolveInputContext(tabId, context);
      return inputRunner.start({ tabId, sequenceId, events }, { deadline: context.deadline, signal: context.signal });
    });
    for (;;) {
      const status = await inputRunner.status(sequenceId, tabId) as unknown as Record<string, unknown>;
      const state = String(status.state ?? status.status);
      if (!["queued", "preparing", "running"].includes(state)) {
        if (state !== "completed") throw Object.assign(new Error(`Playing stopped early: ${(status.error as { code?: string } | undefined)?.code ?? state} at ${String(status.stage)}`), { code: "PLAY_INTERRUPTED", inputMayHaveBeenDispatched: true });
        return { played: events.length / 2, durationMs: events.at(-1)?.atMs ?? 0 };
      }
      await context.run("computer.play", () => new Promise((resolve) => setTimeout(resolve, 50)));
    }
  },
  navigate: (tabId, request, context) => navigateTab(tabId, request, context),
  dialog: (tabId) => debugCapture.dialog(tabId),
  locate: (tabId, request, kind, context) => locateTarget(tabId, request, kind, context),
  select: async (tabId, request, context) => {
    if (request.text === undefined) throw Object.assign(new Error("select needs text: the option to choose"), { code: "INVALID_INPUT" });
    const { agent, node } = await resolveTarget(tabId, request, "select", context);
    await scheduleAgentRequest(agent, "act_logical", { actionId: crypto.randomUUID(), ref: node.ref, kind: "select", value: request.text }, context);
    return node.name;
  },
  ghost: async (tabId, at, words, click) => {
    // Only where the page is already connected: showing a cursor must never slow the work down.
    const agent = findAgent(tabId, 0);
    if (!agent || navigatingTabs.has(tabId) || ("x" in at && !(await readSettings()).ghostCursor)) return;
    try { await scheduleAgentRequest(agent, "ghost", { ...at, words, click }); } catch { /* It is only for show. */ }
  },
  arrived: (tabId, since) => debugCapture.arrived(tabId, since),
  filled: async (tabId, phase, text, context) => await scheduleAgentRequest(await currentAgent(tabId, 0, context), "fill_check", { phase, text }, context) as unknown as { arrived: boolean; cursorIn: string; dialog?: string },
  waitFor: (tabId, request, context) => waitFor(tabId, request, context),
  openedTabs: (tabId, since) => adoptOpenedTabs(tabId, since),
  noteLink: async (tabId, at, context) => {
    lastClick.set(tabId, Date.now());
    const { href, newTab } = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "link_at", at, context) as { href: string | null; newTab?: boolean };
    if (href) clickedLinks.set(tabId, { href, newTab: newTab === true }); else clickedLinks.delete(tabId);
  },
  scrollSpot: async (tabId, sideways, at, context) => await scheduleAgentRequest(await currentAgent(tabId, 0, context), "scroll_spot", { sideways, ...at }, context) as { x: number; y: number },
  scrollOutcome: async (tabId, context) => scheduleAgentRequest(await currentAgent(tabId, 0, context), "scroll_outcome", {}, context),
  quiet: (tabId, since, limitMs) => debugCapture.quiet(tabId, since, limitMs),
  describe: async (tabId, context) => {
    const tab = await chrome.tabs.get(tabId);
    const agent = await currentAgent(tabId, 0, context);
    const [focus, problems, opened] = await Promise.all([
      scheduleAgentRequest(agent, "focus_info", {}, context), scheduleAgentRequest(agent, "page_problems", {}, context),
      scheduleAgentRequest(agent, "opened", {}, context).catch(() => ({})),
    ]) as unknown as [{ kind: string; name: string }, { visibleErrors: Array<{ text: string }>; signIn?: string; errorPage?: string }, Record<string, unknown>];
    return {
      title: (tab.title ?? "").slice(0, 120), url: redactUrl(tab.url ?? ""),
      ...opened,
      ...(problems.signIn ? { signIn: problems.signIn } : {}),
      ...(problems.errorPage ? { errorPage: problems.errorPage } : {}),
      ...(focus.name ? { cursorIn: focus.name } : {}),
      ...(problems.visibleErrors.length ? { messages: problems.visibleErrors.slice(0, 4).map(({ text }) => text.slice(0, 160)) } : {}),
    };
  },
  focused: async (tabId, context) => await scheduleAgentRequest(await currentAgent(tabId, 0, context), "focus_info", {}, context) as { kind: string; name: string },
  screenshotsAllowed: async () => (await readSettings()).screenshotsEnabled,
});

/** True only if a request sent now would be allowed, so the icon never overpromises. */
async function tabAccess(tab: chrome.tabs.Tab): Promise<TabAccess> {
  if (tab.id === undefined) return "off";
  await sessions.initialise();
  // With one switch for everything, the agent can open a page from any tab, even an empty one.
  if (access.mode === "all" || isBlocked(tab.url)) return denied(tab.url) ? "off" : authenticated ? "ready" : "waiting";
  if (!/^https?:/.test(tab.url ?? "")) return "off";
  const allowed = sessions.get(tab.id) !== undefined || (isLocalUrl(tab.url) && await autoLocalhost() && !await sessions.blockedByUser(tab.id));
  return !allowed ? "off" : authenticated ? "ready" : "waiting";
}

async function refreshIcon(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (tab) await showAccess(await tabAccess(tab), tabId);
}

async function refreshAllIcons(): Promise<void> {
  await showAccess(access.mode !== "all" || !access.on ? "off" : authenticated ? "ready" : "waiting");
  for (const tab of await chrome.tabs.query({})) if (tab.id !== undefined) void refreshIcon(tab.id).catch(() => undefined);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string {
  if (error instanceof CdpInputError) return error.code;
  if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
  return "EXTENSION_ERROR";
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : "extension operation failed").slice(0, 256);
}

function isSafeBridgeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "ws:" &&
      url.hostname === "127.0.0.1" &&
      url.pathname === "/bridge" &&
      url.search === "" &&
      url.hash === "" &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

function stage<T>(context: RequestContext | undefined, name: string, operation: () => Promise<T>, capMs?: number): Promise<T> {
  return context ? context.run(name, operation, capMs) : OperationDeadline.after(capMs ?? 15_000).run(name, operation);
}

function inputOptions(context?: RequestContext) {
  return context ? { deadline: context.deadline, signal: context.signal } : {};
}

/**
 * Chrome calls a tab "loading" until every advert in it has finished, which may be
 * never. The page is usable as soon as its own document answers.
 */
async function settleDocument(tabId: number, context?: RequestContext): Promise<void> {
  if (!navigatingTabs.has(tabId)) return;
  await currentAgent(tabId, 0, context);
  navigatingTabs.delete(tabId);
}

async function attachAuthorizedInput(tabId: number, context?: RequestContext): Promise<void> {
  await resolveSessionTab(tabId, context);
  await settleDocument(tabId, context);
  await getDebuggerController().attach(tabId, inputOptions(context));
  // A user takeover may have occurred while physical attachment was pending.
  await resolveSessionTab(tabId, context);
}

function assertAgent(connection: AgentConnection, context?: RequestContext): void {
  context?.check("agent.context");
  const grant = sessions.get(connection.tabId);
  if (!grant || grant.epoch !== connection.epoch || !connection.ready || agentConnections.get(connectionKey(connection.tabId, connection.frameId, connection.documentId)) !== connection) {
    throw Object.assign(new Error("Page agent no longer belongs to the current tab session"), { code: "SESSION_CHANGED", stage: "agent.context" });
  }
  context?.pin(grant.tabId, grant.epoch);
}

async function detachManaged(tabId: number): Promise<void> {
  if (!debuggerController?.isAttached(tabId)) return;
  try { await debuggerController.detach(tabId); }
  catch { /* The grant is already revoked; do not implicitly reattach. */ }
}

function inputEpoch(tabId: number): string | undefined {
  const grant = sessions.get(tabId);
  return grant ? `${grant.epoch}:${documentVersions.get(tabId) ?? 0}` : undefined;
}

async function validateInputContext(context: InputContext): Promise<void> {
  if (inputEpoch(context.tabId) !== context.epoch || navigatingTabs.has(context.tabId)) {
    throw Object.assign(new Error("The input target document or grant changed"), { code: "INPUT_CONTEXT_CHANGED", stage: "input.context", inputMayHaveBeenDispatched: false });
  }
  const agent = findAgent(context.tabId, 0);
  if (!agent || agent.documentId !== context.documentId) {
    throw Object.assign(new Error("The input target document is unavailable"), { code: "INPUT_CONTEXT_CHANGED", stage: "input.document", inputMayHaveBeenDispatched: false });
  }
}

async function resolveInputContext(requestedTabId?: number, context?: RequestContext): Promise<InputContext> {
  const tabId = await resolveSessionTab(requestedTabId, context);
  const tab = await stage(context, "input.tab", () => chrome.tabs.get(tabId));
  await settleDocument(tabId, context);
  if (tab.discarded || tab.frozen) throw Object.assign(new Error("Resume the target tab and wait for navigation to finish"), { code: "TAB_SUSPENDED", stage: "input.tab", inputMayHaveBeenDispatched: false });
  const agent = await currentAgent(tabId, 0, context);
  const epoch = inputEpoch(tabId);
  if (!agent.documentId || !epoch) throw Object.assign(new Error("No current input document"), { code: "DOCUMENT_ID_UNAVAILABLE", stage: "input.document" });
  const result = { tabId, documentId: agent.documentId, epoch };
  await getDebuggerController().attach(tabId, inputOptions(context));
  await validateInputContext(result);
  return result;
}

function originFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function scheduleReconnect(): void {
  if (authBlocked || reconnectTimer !== null) return;
  if (reconnectAttempt >= MAX_QUICK_RECONNECTS) return;
  const jitter = Math.floor(Math.random() * 100);
  const delay = Math.min(MAX_RECONNECT_DELAY_MS, MIN_RECONNECT_DELAY_MS * 2 ** Math.min(reconnectAttempt, 8)) + jitter;
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectToBroker();
  }, delay);
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function sendBridge(message: BridgeMessage, source: WebSocket | null = socket): void {
  if (!source || source !== socket || source.readyState !== WebSocket.OPEN) return;
  source.send(encodeBridgeMessage(message));
}

function startHeartbeat(): void {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (!authenticated) return;
    sendBridge(createRequest("ping", { nonce: crypto.randomUUID() }));
  }, HEARTBEAT_INTERVAL_MS);
}

function closeBridgeSocket(reason: string): void {
  transportGeneration++;
  for (const [context, source] of activeRequests) if (source === socket) context.abort();
  cancelConnectedInput("BRIDGE_DISCONNECTED");
  stopHeartbeat();
  if (socket && socket.readyState !== WebSocket.CLOSED) socket.close(1000, reason);
  socket = null;
  if (authenticated) void refreshAllIcons().catch(() => undefined);
  authenticated = false;
  handshakeRequestId = null;
}

function cancelConnectedInput(reason: string): void {
  for (const tabId of new Set([...agentConnections.values()].map((agent) => agent.tabId))) {
    if (inputRunner.isTabBusy(tabId)) void inputRunner.cancelTab(tabId, reason).catch(() => undefined);
  }
}

function scheduleAgentRequest(
  connection: AgentConnection,
  method: AgentMethod,
  payload: unknown,
  context?: RequestContext,
): Promise<Record<string, unknown>> {
  assertAgent(connection, context);
  const id = crypto.randomUUID();
  let posted = false;
  const timeoutMs = AGENT_REQUEST_TIMEOUTS[method as AgentRequestTimeoutMethod] ?? 15_000;
  const name = `agent.${method}`;
  const deadlineAt = Math.min(context?.deadline.deadlineAt ?? Number.MAX_SAFE_INTEGER, Date.now() + timeoutMs);
  const send = (signal: AbortSignal) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const cleanup = (): void => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
    const fail = (error: Error): void => {
      if (posted && ["act_logical", "scroll"].includes(method) && !("inputMayHaveBeenDispatched" in error)) Object.assign(error, { inputMayHaveBeenDispatched: true });
      cleanup(); pendingAgentRequests.delete(id); reject(error);
    };
    const abort = (): void => fail(Object.assign(new Error("Page operation was cancelled"), { code: Date.now() >= deadlineAt ? "OPERATION_TIMEOUT" : "OPERATION_ABORTED", stage: name }));
    const timer = setTimeout(() => {
      fail(Object.assign(new Error("Page agent did not answer in time"), { code: "AGENT_TIMEOUT", stage: name }));
    }, Math.max(1, deadlineAt - Date.now()));
    pendingAgentRequests.set(id, { connection, resolve: (result) => { cleanup(); resolve(result); }, reject: fail, timer });
    signal.addEventListener("abort", abort, { once: true });
    try {
      assertAgent(connection, context);
      if (signal.aborted) { abort(); return; }
      connection.port.postMessage({ type: "request", id, method, payload, deadlineAt, ...(context?.traceId === undefined ? {} : { traceId: context.traceId }) } satisfies AgentRequest);
      posted = true;
    } catch (error) {
      fail(error instanceof Error ? error : new Error("Unable to contact page agent"));
    }
  });
  const pending = context ? context.run(name, send, timeoutMs) : new OperationDeadline(deadlineAt).run(name, send);
  return pending.catch((error: unknown) => {
    // The outer deadline may win the race against the agent's error response.
    // A posted logical mutation then has an unknown outcome, never a proven noop.
    if (posted && ["act_logical", "scroll"].includes(method) && error instanceof Error && !("inputMayHaveBeenDispatched" in error)) {
      Object.assign(error, { inputMayHaveBeenDispatched: true });
    }
    throw error;
  });
}

function connectionKey(tabId: number, frameId: number, documentId: string | null): string {
  return `${tabId}:${frameId}:${documentId ?? "unknown"}`;
}

function findAgent(tabId: number, frameId?: number): AgentConnection | undefined {
  for (const connection of agentConnections.values()) {
    if (connection.ready && connection.epoch === sessions.get(tabId)?.epoch && connection.tabId === tabId && (frameId === undefined || connection.frameId === frameId)) return connection;
  }
  return undefined;
}

function closeAgentsForTab(tabId: number): void {
  for (const [key, connection] of agentConnections) {
    if (connection.tabId !== tabId) continue;
    try {
      connection.port.disconnect();
    } catch {
      // The page or frame may already be gone.
    }
    agentConnections.delete(key);
  }
}

async function ensureAgents(tabId: number, context?: RequestContext, frameId?: number): Promise<chrome.scripting.InjectionResult[]> {
  await resolveSessionTab(tabId, context);
  const inject = (frameIds: number[] | undefined, injectImmediately: boolean) => chrome.scripting.executeScript({
    target: frameIds === undefined ? { tabId, allFrames: true } : { tabId, frameIds }, files: ["page-agent.js"], injectImmediately,
  });
  try {
    return await stage(context, "agent.inject", async () => {
      // Chrome normally waits until a frame has loaded, and adverts may never do that.
      // The page itself comes first; the frames inside it get a moment to join.
      const main = await Promise.race([inject([frameId ?? 0], false), new Promise<undefined>((resolve) => setTimeout(resolve, 2_500))]) ?? await inject([frameId ?? 0], true);
      if (frameId === undefined) await Promise.race([inject(undefined, true).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, FRAME_PATIENCE_MS))]);
      return main;
    });
  } catch (error) {
    if (requestStage(error)) throw error;
    throw Object.assign(new Error("Page injection failed; refresh the target or enable it again"), { code: "PAGE_INJECTION_FAILED", stage: "agent.inject" });
  }
}

async function waitForAgents(tabId: number, frameId?: number, documentId?: string, context?: RequestContext): Promise<AgentConnection[]> {
  const matches = (connection: AgentConnection) => connection.ready && connection.epoch === sessions.get(tabId)?.epoch && connection.tabId === tabId && (frameId === undefined || connection.frameId === frameId) && (documentId === undefined || connection.documentId === documentId);
  const current = [...agentConnections.values()].filter(
    matches,
  );
  if (current.length > 0) return current;

  return stage(context, "agent.ready", () => new Promise<AgentConnection[]>((resolve) => {
    const waiter: AgentWaiter = {
      tabId,
      ...(frameId === undefined ? {} : { frameId }),
      ...(documentId === undefined ? {} : { documentId }),
      timer: setTimeout(() => {
        const index = agentWaiters.indexOf(waiter);
        if (index >= 0) agentWaiters.splice(index, 1);
        resolve([...agentConnections.values()].filter(matches));
      }, context ? context.deadline.remainingMs("agent.ready", AGENT_CONNECTION_TIMEOUT_MS) : AGENT_CONNECTION_TIMEOUT_MS),
      resolve,
    };
    agentWaiters.push(waiter);
  }), AGENT_CONNECTION_TIMEOUT_MS);
}

async function currentAgent(tabId: number, frameId: number, context?: RequestContext): Promise<AgentConnection> {
  await resolveSessionTab(tabId, context);
  const existing = findAgent(tabId, frameId);
  if (existing && !navigatingTabs.has(tabId)) { assertAgent(existing, context); return existing; }
  const injected = await ensureAgents(tabId, context, frameId);
  const documentId = injected.find((result) => result.frameId === frameId)?.documentId;
  if (!documentId) throw Object.assign(new Error("Current Chrome document identity is unavailable"), { code: "DOCUMENT_ID_UNAVAILABLE", stage: "agent.ready" });
  const found = (await waitForAgents(tabId, frameId, documentId, context)).find((agent) => agent.documentId === documentId);
  if (!found && outdated) throw Object.assign(new Error(RELOAD_NEEDED.message), { code: RELOAD_NEEDED.code, stage: "agent.ready" });
  if (!found) throw Object.assign(new Error("No ready page agent for this frame"), { code: "NO_PAGE_AGENT", stage: "agent.ready" });
  assertAgent(found, context);
  return found;
}

function notifyAgentWaiters(): void {
  for (let index = agentWaiters.length - 1; index >= 0; index -= 1) {
    const waiter = agentWaiters[index];
    if (!waiter) continue;
    const connections = [...agentConnections.values()].filter(
      (connection) => connection.ready && connection.epoch === sessions.get(waiter.tabId)?.epoch && connection.tabId === waiter.tabId && (waiter.frameId === undefined || connection.frameId === waiter.frameId) && (waiter.documentId === undefined || connection.documentId === waiter.documentId),
    );
    if (connections.length === 0) continue;
    clearTimeout(waiter.timer);
    agentWaiters.splice(index, 1);
    waiter.resolve(connections);
  }
}

async function resolveSessionTab(requestedTabId?: number, context?: RequestContext): Promise<number> {
  const session = await stage(context, "session.resolve", () => sessions.resolve(requestedTabId ?? context?.tabId));
  context?.pin(session.tabId, session.epoch);
  return session.tabId;
}

function frameReference(connection: AgentConnection): FrameReference {
  let origin = "null";
  try {
    origin = new URL(connection.url).origin;
  } catch {
    // Keep the origin opaque when the frame URL is not a normal web URL.
  }
  return {
    tabId: connection.tabId,
    frameId: connection.frameId,
    ...(connection.documentId === null ? {} : { documentId: connection.documentId }),
    origin,
    url: connection.url,
  };
}

function decorateSnapshot(connection: AgentConnection, snapshot: SemanticSnapshot): ObservationEnvelope {
  return {
    frame: frameReference(connection),
    snapshot: {
      ...snapshot,
      nodes: snapshot.nodes.map((node) => ({ ...node, frameId: connection.frameId })),
    },
  };
}

async function collectFromAgents(
  tabId: number,
  frameId: number | undefined,
  method: "observe" | "find",
  payload: ObserveRequest | FindRequest,
  context?: RequestContext,
): Promise<ObservationEnvelope[]> {
  await ensureAgents(tabId, context, frameId);
  const connections = await waitForAgents(tabId, frameId, undefined, context);
  if (connections.length === 0) throw Object.assign(new Error(outdated ? RELOAD_NEEDED.message : "The page did not respond. Reload it and try again"), { code: outdated ? RELOAD_NEEDED.code : "NO_PAGE_AGENT" });
  const results = await Promise.allSettled(connections.map(async (connection) => {
    const answer = scheduleAgentRequest(connection, method, payload, context);
    const result = await (connection.frameId === 0 || frameId !== undefined ? answer : Promise.race([answer, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("FRAME_TOO_SLOW")), FRAME_PATIENCE_MS))]));
    const snapshot = (result.snapshot ?? result.matches) as SemanticSnapshot;
    if (!snapshot || typeof snapshot !== "object") throw new Error("INVALID_AGENT_SNAPSHOT");
    return decorateSnapshot(connection, snapshot);
  }));
  const successful = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  if (successful.length === 0) {
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    throw new Error("NO_PAGE_AGENT_RESPONSE");
  }
  return successful;
}

async function observePage(payload: ObserveRequest, context?: RequestContext): Promise<ObservationResult> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  const snapshots = await collectFromAgents(tabId, payload.frameId, "observe", payload, context);
  return { status: "ok", tabId, snapshots };
}

async function findPage(payload: FindRequest, context?: RequestContext): Promise<FindResult> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  const matches = await collectFromAgents(tabId, payload.frameId, "find", payload, context);
  return { status: "ok", tabId, matches };
}

async function scrollPage(payload: ScrollRequest, context?: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  return tabGate.exclusive(tabId, async () => {
    const connection = await currentAgent(tabId, payload.frameId ?? 0, context);
    const result = await scheduleAgentRequest(connection, "scroll", payload, context);
    if (payload.expected) {
      const verification = await scheduleAgentRequest(connection, "wait", { condition: payload.expected, timeoutMs: 2_000 }, context);
      if (verification.satisfied !== true) throw Object.assign(new Error("scroll postcondition was not observed"), { code: "POSTCONDITION_FAILED", inputMayHaveBeenDispatched: true });
    }
    return { tabId, frameId: connection.frameId, ...result, taskSuccessVerified: payload.expected !== undefined };
  });
}

async function executeActPage(payload: ActRequest, context?: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  return tabGate.exclusive(tabId, async () => {
    const connection = await currentAgent(tabId, payload.frameId ?? 0, context);
    if (["click", "fill", "press"].includes(payload.kind) && payload.inputMode !== "logical") {
      await getDebuggerController().attach(tabId, inputOptions(context));
    }

    const prepared = await scheduleAgentRequest(connection, "act_prepare", payload, context);
    const preparedAction = prepared.action as Record<string, unknown> | undefined;
    if (!preparedAction) throw new Error("INVALID_AGENT_ACTION");
    if (preparedAction.execution !== "native") {
      const logical = await scheduleAgentRequest(connection, "act_logical", payload, context);
      return { tabId, frameId: connection.frameId, ...logical, taskSuccessVerified: payload.expected !== undefined && payload.verificationMode !== "none" };
    }

    const nativeInput = preparedAction.nativeInput as Record<string, unknown> | undefined;
    if (!nativeInput) throw new Error("INVALID_NATIVE_PLAN");
    const plan = {
      ...(nativeInput as unknown as import("../observation/types.js").NativeInputPlan),
      frameId: connection.frameId,
    };
    const controller = getDebuggerController();
    if (!plan.complete || plan.coordinateSpace !== "top-viewport-css-px") throw Object.assign(new Error("This frame does not provide complete native coordinates"), { code: "UNSUPPORTED_FRAME_INPUT", stage: "input.prepare", inputMayHaveBeenDispatched: false });
    await controller.click(tabId, plan, async () => { assertAgent(connection, context); }, inputOptions(context));
    try {
      if (preparedAction.kind === "fill" && typeof plan.text === "string") {
        assertAgent(connection, context);
        await controller.replaceText(tabId, plan.text, inputOptions(context));
      } else if (preparedAction.kind === "press" && typeof plan.key === "string") {
        assertAgent(connection, context);
        await controller.key(tabId, plan.key, inputOptions(context));
      }
      const verificationMode = payload.verificationMode ?? (payload.expected ? "strict" : "none");
      if (verificationMode === "none") {
        return {
          tabId,
          frameId: connection.frameId,
          action: {
            status: "ok",
            actionId: payload.actionId,
            kind: payload.kind,
            ref: payload.ref,
            execution: "native",
            verificationState: "not_requested",
          },
        };
      }
      const verified = await scheduleAgentRequest(connection, "act_verify", { ...payload, phase: "verify" }, context);
       return { tabId, frameId: connection.frameId, ...verified, taskSuccessVerified: true };
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error("Verification failed after native input"), { inputMayHaveBeenDispatched: true });
    }
  });
}

type SemanticDragPayload = Phase5Payloads["semantic_drag"];

function dragPoint(value: unknown): { x: number; y: number } {
  const point = asRecord(value);
  if (point.coordinateSpace !== "top-viewport-css-px" || point.complete === false ||
    typeof point.x !== "number" || !Number.isFinite(point.x) || typeof point.y !== "number" || !Number.isFinite(point.y)) {
    throw Object.assign(new Error("Drag preparation did not provide complete top-frame coordinates"), { code: "UNSUPPORTED_FRAME_INPUT", inputMayHaveBeenDispatched: false });
  }
  return { x: point.x, y: point.y };
}

async function executeSemanticDragPage(payload: SemanticDragPayload, context: RequestContext, onDispatched?: () => void): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  return tabGate.exclusive(tabId, async () => {
    const connection = await currentAgent(tabId, payload.frameId ?? 0, context);
    const prepared = await scheduleAgentRequest(connection, "drag_prepare", {
      source: payload.source,
      target: payload.target,
    }, context);
    const source = dragPoint(prepared.source);
    const target = dragPoint(prepared.target);
    await getDebuggerController().drag(tabId, [
      { atMs: 0, ...source },
      { atMs: payload.durationMs ?? 250, ...target },
    ], "left", inputOptions(context));
    onDispatched?.();
    let verified = false;
    if (payload.expected) {
      const result = await scheduleAgentRequest(connection, "wait", { condition: payload.expected, timeoutMs: 2_000 }, context);
      if (result.satisfied !== true) throw Object.assign(new Error("drag postcondition was not observed"), { code: "POSTCONDITION_FAILED", inputMayHaveBeenDispatched: true });
      verified = true;
    }
    return {
      tabId,
      frameId: connection.frameId,
      action: {
        status: "ok",
        actionId: payload.actionId,
        kind: "drag",
        execution: "native",
        verificationState: verified ? "verified" : "not_requested",
        taskSuccessVerified: verified,
      },
    };
  });
}

async function semanticDragPage(payload: SemanticDragPayload, context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  const agent = await currentAgent(tabId, payload.frameId ?? 0, context);
  const epoch = inputEpoch(tabId);
  if (!agent.documentId || !epoch) throw new Error("DOCUMENT_ID_UNAVAILABLE");
  const claimWork = actionJournal.claim({ tabId, documentId: agent.documentId, epoch }, payload.actionId, { ...payload, tabId });
  let claim;
  try { claim = await context.run("action.claim", () => claimWork); }
  catch (error) {
    void claimWork.then((late) => late.duplicate ? undefined : actionJournal.finish(late.receiptId, { inputMayHaveBeenDispatched: false, failure: error })).catch(() => undefined);
    throw error;
  }
  if (claim.duplicate) return { ...claim.receipt, duplicate: true };
  let executed = false;
  try {
    const result = await executeSemanticDragPage({ ...payload, tabId }, context, () => { executed = true; });
    await actionJournal.finish(claim.receiptId, { inputMayHaveBeenDispatched: true, verified: payload.expected !== undefined });
    return { ...result, receiptId: claim.receiptId };
  } catch (error) {
    const inputMayHaveBeenDispatched = executed || (error instanceof Error && "inputMayHaveBeenDispatched" in error && error.inputMayHaveBeenDispatched === true);
    await actionJournal.finish(claim.receiptId, { inputMayHaveBeenDispatched, failure: error }).catch(() => undefined);
    throw Object.assign(error instanceof Error ? error : new Error("Drag failed"), { inputMayHaveBeenDispatched });
  }
}

async function actPage(payload: ActRequest, context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  const agent = await currentAgent(tabId, payload.frameId ?? 0, context);
  const epoch = inputEpoch(tabId);
  if (!agent.documentId || !epoch) throw new Error("DOCUMENT_ID_UNAVAILABLE");
  const claimWork = actionJournal.claim({ tabId, documentId: agent.documentId, epoch }, payload.actionId, { ...payload, tabId });
  let claim;
  try { claim = await context.run("action.claim", () => claimWork); }
  catch (error) {
    // A late durable claim must settle as pre-input failure, not remain running.
    void claimWork.then((late) => late.duplicate ? undefined : actionJournal.finish(late.receiptId, { inputMayHaveBeenDispatched: false, failure: error })).catch(() => undefined);
    throw error;
  }
  if (claim.duplicate) return { ...claim.receipt, duplicate: true };
  let executed = false;
  try {
    const result = await executeActPage({ ...payload, tabId }, context);
    executed = true;
    await actionJournal.finish(claim.receiptId, { inputMayHaveBeenDispatched: true, verified: payload.expected !== undefined && payload.verificationMode !== "none" });
    return { ...result, receiptId: claim.receiptId };
  } catch (error) {
    const inputMayHaveBeenDispatched = executed || (error instanceof Error && "inputMayHaveBeenDispatched" in error && error.inputMayHaveBeenDispatched === true);
    await actionJournal.finish(claim.receiptId, { inputMayHaveBeenDispatched, failure: error }).catch(() => undefined);
    throw Object.assign(error instanceof Error ? error : new Error("Action failed"), { inputMayHaveBeenDispatched });
  }
}

async function waitPage(payload: WaitRequest, context?: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  const connection = await currentAgent(tabId, payload.frameId ?? 0, context);
  const result = await scheduleAgentRequest(connection, "wait", payload, context);
  return { tabId, frameId: connection.frameId, ...result };
}

function getDebuggerController(): DebuggerController {
  if (!chrome.debugger) throw new CdpInputError("CDP_PERMISSION_REQUIRED", "Chrome debugger permission is unavailable");
  debuggerController ??= new DebuggerController({ onEvent: (tabId, method, params) => {
    debugCapture.handle(tabId, method, params, siteOf);
    if (method === "Fetch.requestPaused") void failOnPurpose(tabId, params);
    if (method === "Page.windowOpen" && params.userGesture === true && tabGate.isBusy(tabId)) windowOpens.set(tabId, (windowOpens.get(tabId) ?? 0) + 1);
    if (method === "Runtime.executionContextsCleared" && !findAgent(tabId, 0)) documentReplaced(tabId);
  }, onDetach: ({ tabId, reason, controllerInitiated }) => {
    debugCapture.stop(tabId);
    if (lastDetaches.size >= 100 && !lastDetaches.has(tabId)) lastDetaches.delete(lastDetaches.keys().next().value!);
    lastDetaches.set(tabId, { reason: ["target_closed", "canceled_by_user"].includes(reason) ? reason : "other", controllerInitiated, at: new Date().toISOString() });
    // Cancel on Chrome's debugging bar is the user saying stop.
    if (!controllerInitiated && reason === "canceled_by_user" && access.mode === "all") { void chrome.storage.local.set({ on: false }); return; }
    if (!controllerInitiated && sessions.get(tabId)) void sessions.disable(tabId, "DEBUGGER_DETACHED").catch(() => undefined);
  } });
  return debuggerController;
}

async function sessionStatus(requestedTabId?: number, context?: RequestContext): Promise<Record<string, unknown>> {
  const status = await stage(context, "session.status", () => sessions.status(requestedTabId));
  const tabId = typeof status.tabId === "number" ? status.tabId : null;
  const agentCount = tabId === null ? 0 : [...agentConnections.values()].filter((connection) => connection.ready && connection.tabId === tabId && connection.epoch === sessions.get(tabId)?.epoch).length;
  return {
    ...status,
    agentCount,
    agentReady: tabId !== null && findAgent(tabId, 0) !== undefined && !navigatingTabs.has(tabId),
    bridgeConnected: authenticated,
    debuggerAttached: tabId !== null && debuggerController?.isAttached(tabId) === true,
    nativeInput: tabId === null ? null : debuggerController?.getHeldState(tabId) ?? { keys: 0, buttons: 0, uncertain: false },
    lastDebuggerDetach: tabId === null ? null : lastDetaches.get(tabId) ?? null,
    agentVersion: 6,
    inputBusy: tabId !== null && inputRunner.isTabBusy(tabId),
  };
}

async function listTabs(context?: RequestContext): Promise<Record<string, unknown>> {
  const listing = await stage(context, "session.list", () => sessions.list());
  if (access.mode === "all") {
    const viewing = (await viewedTab())?.id;
    const open = (await chrome.tabs.query({})).filter((tab) => tab.id !== undefined && covered(tab.url)).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)).slice(0, 80);
    return { selectedTabId: listing.selectedTabId, tabs: await Promise.all(open.map(async (tab) => ({
      tabId: tab.id, title: (tab.title ?? "").slice(0, 100), url: `${originFromUrl(tab.url) ?? ""}${new URL(tab.url!).pathname}`.slice(0, 200), origin: originFromUrl(tab.url),
      ...(tab.id === viewing ? { userIsViewing: true } : {}), ...(await isAgentTab(tab.id!) ? { openedByAgent: true } : {}),
    }))) };
  }
  return { ...listing, tabs: listing.tabs.map((tab) => ({ ...tab,
    agentReady: findAgent(tab.tabId, 0) !== undefined && !navigatingTabs.has(tab.tabId),
    debuggerAttached: debuggerController?.isAttached(tab.tabId) === true,
    inputBusy: inputRunner.isTabBusy(tab.tabId),
  })) };
}

async function keyPress(payload: KeyPressRequest, context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  return tabGate.exclusive(tabId, async () => {
    const target = await resolveInputContext(tabId, context);
    await validateInputContext(target);
    await getDebuggerController().key(tabId, payload.key, {
      ...inputOptions(context),
      ...(payload.code === undefined ? {} : { code: payload.code }),
      ...(payload.modifiers === undefined ? {} : { modifiers: payload.modifiers }),
      ...(payload.holdMs === undefined ? {} : { holdMs: payload.holdMs }),
    });
    return { status: "dispatched", tabId, execution: "native", taskSuccessVerified: false };
  });
}

async function mediaState(payload: { tabId?: number | undefined; frameId?: number | undefined }, context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  const connection = await currentAgent(tabId, payload.frameId ?? 0, context);
  const result = await scheduleAgentRequest(connection, "media_state", {}, context);
  return { tabId, frameId: connection.frameId, ...result };
}

async function mediaControl(payload: { tabId?: number | undefined; frameId?: number | undefined; control: string; volume?: number | undefined }, context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  return tabGate.exclusive(tabId, async () => {
    const connection = await currentAgent(tabId, payload.frameId ?? 0, context);
    const result = await scheduleAgentRequest(connection, "media_control", {
      control: payload.control,
      ...(payload.volume === undefined ? {} : { volume: payload.volume }),
    }, context);
    return { tabId, frameId: connection.frameId, ...result };
  });
}

async function autoLocalhost(): Promise<boolean> {
  return (await readSettings()).autoLocalhost;
}

async function localTabs(): Promise<chrome.tabs.Tab[]> {
  // Only local pages match: these are the only hosts the manifest requests.
  const tabs = await chrome.tabs.query({ url: ["http://localhost/*", "https://localhost/*", "http://*.localhost/*", "http://127.0.0.1/*", "https://127.0.0.1/*"] });
  return tabs.filter((tab) => isLocalUrl(tab.url)).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
}

/** Local development pages need no click; every other site still does. */
async function allowLocalTab(tab: chrome.tabs.Tab | undefined): Promise<boolean> {
  if (tab?.id === undefined || !isLocalUrl(tab.url) || await sessions.blockedByUser(tab.id)) return false;
  await sessions.enable(tab.id, "local");
  return true;
}

async function viewedTab(): Promise<chrome.tabs.Tab | undefined> {
  return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
}

/** With the main switch on, any website the user has not blocked is ready as soon as it is needed. */
async function allowCoveredTab(tab: chrome.tabs.Tab | undefined): Promise<boolean> {
  if (tab?.id === undefined || !covered(tab.url)) return false;
  const tabId = tab.id;
  tab = await arrived(tabId, 3_000);
  if (!tab || !covered(tab.url)) return false;
  await sessions.enable(tabId, "all");
  return true;
}

/** A page on its way to another site, as through a chain of sign-in redirects, is granted once it gets there. */
async function arrived(tabId: number, limitMs: number): Promise<chrome.tabs.Tab | undefined> {
  for (const end = Date.now() + limitMs; ;) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab || Date.now() >= end || (originFromUrl(tab.url) && (!tab.pendingUrl || originFromUrl(tab.pendingUrl) === originFromUrl(tab.url)))) return tab;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Gives a request a usable tab when the user has not chosen one by hand. */
async function prepareTarget(requestedTabId: number | undefined): Promise<void> {
  await sessions.initialise();
  await loadAccess();
  if (access.mode === "all") {
    if (!access.on) throw refuse("SWITCHED_OFF");
    if (sessions.get(requestedTabId)) return;
    const tab = requestedTabId === undefined ? await viewedTab() : await chrome.tabs.get(requestedTabId).catch(() => undefined);
    if (requestedTabId !== undefined && isBlocked(tab?.url)) throw refuse("SITE_BLOCKED", tab?.url);
    if (await allowCoveredTab(tab)) await sessions.select(tab!.id!);
    return;
  }
  if (requestedTabId !== undefined) {
    const url = (await chrome.tabs.get(requestedTabId).catch(() => undefined))?.url;
    if (isBlocked(url)) throw refuse("SITE_BLOCKED", url);
  }
  if (sessions.get(requestedTabId) || !await autoLocalhost()) return;
  if (requestedTabId !== undefined) { await allowLocalTab(await chrome.tabs.get(requestedTabId).catch(() => undefined)); return; }
  for (const tab of await localTabs()) if (await allowLocalTab(tab)) return;
}

/** "The website tab" means the one the user is looking at, then the selected one. */
async function debugTarget(requestedTabId: number | undefined, context: RequestContext): Promise<number> {
  if (requestedTabId === undefined) {
    const viewed = await viewedTab();
    // Answering about some other page would be wrong, so say why this one is not read.
    if (isBlocked(viewed?.url)) throw refuse("SITE_BLOCKED", viewed?.url);
    if (viewed?.id !== undefined && (sessions.get(viewed.id) || await allowCoveredTab(viewed) || (access.mode === "chosen" && await autoLocalhost() && await allowLocalTab(viewed)))) {
      await sessions.select(viewed.id);
      return resolveSessionTab(viewed.id, context);
    }
  }
  return resolveSessionTab(requestedTabId, context);
}

/** One look from inside the page, for the check-ups that need nothing else. */
async function lookWith(tabId: number, method: "speed_look" | "access_look", context: RequestContext): Promise<Record<string, unknown>> {
  try { return await scheduleAgentRequest(await currentAgent(tabId, 0, context), method, {}, context); }
  catch (error) { return { unavailable: errorMessage(error) }; }
}

/** Shows the page at the size of a phone for a moment, and says what breaks there. */
async function phoneLook(tabId: number, context: RequestContext): Promise<Record<string, unknown>> {
  const query = (method: string, params?: Record<string, unknown>): Promise<unknown> => getDebuggerController().query(tabId, method, params, inputOptions(context));
  return tabGate.exclusive(tabId, async () => {
    await query("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    try {
      // Pages rearrange themselves a moment after the size changes.
      await new Promise((resolve) => setTimeout(resolve, 700));
      const agent = await currentAgent(tabId, 0, context);
      const [{ problems }, layout] = await Promise.all([
        scheduleAgentRequest(agent, "phone_look", {}, context) as Promise<unknown> as Promise<{ problems: string[] }>,
        scheduleAgentRequest(agent, "audit", {}, context).then(({ silent }) => (silent as string[]).filter((problem) => /cut off|cannot be clicked|outside the screen/.test(problem)), () => [] as string[]),
      ]);
      const all = [...problems, ...layout].slice(0, 15);
      return { size: "390 × 844, like a current iPhone", problems: all, ...(all.length === 0 ? { result: "Nothing breaks at this size" } : {}), note: "The page was shown at phone size for a second and is back to normal. This checks layout, not touch gestures" };
    } finally { await query("Emulation.clearDeviceMetricsOverride").catch(() => undefined); }
  });
}

/** How well this page protects its visitors, from what it serves. Nothing is tried out. */
/** Which sign-in a site was last checked with, to tell a second account from the first one asking twice. */
const checkedAs = new Map<string, string>();

async function safetyOf(tabId: number, url: string, context: RequestContext, givenToAnother?: string[]): Promise<Record<string, unknown>> {
  const https = url.startsWith("https:");
  const findings: SafetyFinding[] = [];
  const looked: string[] = [];
  let signIn = false;
  let account = "";
  try {
    const page = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "safety_look", {}, context) as unknown as { findings: SafetyFinding[]; looked: string[] };
    findings.push(...page.findings); looked.push(...page.looked);
  } catch { /* The rest is still worth telling. */ }
  try {
    const { cookies } = await getDebuggerController().query(tabId, "Network.getCookies", { urls: [url] }, inputOptions(context)) as { cookies: Array<{ name: string; httpOnly?: boolean; secure?: boolean; sameSite?: string }> };
    findings.push(...cookieFindings(cookies, https)); looked.push(`${cookies.length} cookies`);
    const session = cookies.filter(({ name }) => /sess|sid\b|auth|token|jwt|login|remember/i.test(name));
    signIn = session.length > 0;
    account = session.map((cookie) => `${cookie.name}=${(cookie as { value?: string }).value ?? ""}`).sort().join(";");
  } catch { /* Cookies stay unjudged. */ }
  // On the user's own ground only: ask again, without the sign-in, for what the page was given with it.
  const mine = isLocalUrl(url) || isOwnSite(url);
  const signedIn = signIn || findings.some(({ what }) => /sign-in token is kept/.test(what));
  let signInTried = "";
  if (!mine) signInTried = ". Whether answers need a sign-in was not tried, because this site is not localhost and not listed under My sites in the settings";
  else if (!signedIn) signInTried = ". Whether answers need a sign-in could not be tried: nobody is signed in here. Sign in, use the page a little, and ask again";
  else {
    const urls = debugCapture.asked(tabId, new URL(url).origin);
    if (urls.length === 0) signInTried = ". Whether answers need a sign-in could not be tried yet: the page has asked its server for nothing since it was opened. Use the page a little and ask again";
    else {
      try {
        const open = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "unsigned_look", { urls }, context) as unknown as { findings: SafetyFinding[] };
        findings.push(...open.findings); looked.push(`${urls.length} answers asked again without the sign-in`);
      } catch { /* The rest is still worth telling. */ }
    }
  }
  // The second of two accounts: does it get what the first one was given?
  const site = (() => { try { return new URL(url).origin; } catch { return ""; } })();
  const mineNow = mine && signedIn ? debugCapture.asked(tabId, site) : [];
  if (givenToAnother !== undefined) {
    if (!mine) throw Object.assign(new Error("Comparing two accounts asks the server for things, so it runs only on localhost and on sites listed under My sites in the Gods Hand settings"), { code: "LOCAL_ONLY" });
    if (!signedIn) throw Object.assign(new Error("Nobody is signed in on this page. Sign in as the second user first"), { code: "NOT_SIGNED_IN" });
    if (account !== "" && checkedAs.get(site) === account) throw Object.assign(new Error("This is still the same sign-in as in the first check. Sign out, sign in as a different user, use the page a little, then ask again"), { code: "SAME_ACCOUNT" });
    try {
      const other = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "another_look", { urls: givenToAnother, ownNow: mineNow }, context) as unknown as { findings: SafetyFinding[] };
      findings.push(...other.findings); looked.push(`${givenToAnother.length} things the first account was given, asked again as this one`);
    } catch { /* The rest is still worth telling. */ }
  } else if (account !== "") checkedAs.set(site, account);
  if (checkedAs.size > 30) checkedAs.delete(checkedAs.keys().next().value!);
  for (const [request, fields] of debugCapture.exposed(tabId)) findings.push({ level: "worth fixing", what: `${request.slice(0, 120)} hands the browser ${fields.length > 1 ? "fields" : "a field"} called ${fields.slice(0, 5).map((name) => `"${name}"`).join(", ")}`, fix: "If visitors should not see this, leave it out of the answer on the server" });
  looked.push("answers seen so far");
  const sorted = sortFindings(findings);
  return {
    findings: sorted, looked,
    ...(sorted.length === 0 ? { result: "Nothing found by looking. That is not proof of safety" } : {}),
    limits: `Only this one page was checked. Whether one signed-in user can reach another's data cannot be seen from one account${signInTried}${isLocalUrl(url) ? ". On localhost the headers come from the development server: check the deployed site too" : ""}`,
    ...(mine ? { next: "page_break on this page also tests whether typed text becomes HTML and what the server gives away on bad input" } : {}),
    // Kept by the caller between the two checks; these are addresses, not their content.
    ...(givenToAnother === undefined && mineNow.length > 0 ? { given: mineNow } : {}),
  };
}

/** The browser names a line of the built file; this adds the line the developer wrote, where a source map tells. */
/** The page reads its own files: this worker is not allowed to fetch from websites. */
async function writtenAt(texts: Array<string | undefined>, tabId: number, context: RequestContext): Promise<Map<string, string>> {
  const wanted = texts.filter((words): words is string => typeof words === "string" && /https?:\/\/\S+:\d+:\d+/.test(words));
  if (wanted.length === 0) return new Map();
  const { places } = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "written_at", { texts: wanted }, context) as { places?: Record<string, string> };
  return new Map(Object.entries(places ?? {}));
}

async function nameSources(issues: Array<Record<string, unknown>>, tabId: number, context: RequestContext): Promise<void> {
  const recent = issues.filter((issue) => issue.source === undefined).slice(0, 10);
  const words = (issue: Record<string, unknown>): string[] => [String(issue.where ?? ""), String(issue.message ?? "").slice(0, 1_500), ...(Array.isArray(issue.stack) ? issue.stack.slice(0, 4).map(String) : [])];
  const places = await writtenAt(recent.flatMap(words), tabId, context).catch(() => new Map<string, string>());
  for (const issue of recent) {
    const all = words(issue).join("\n");
    const [first] = [...places].filter(([built]) => all.includes(built)).sort((a, b) => all.indexOf(a[0]) - all.indexOf(b[0]));
    if (first) issue.source = first[1];
  }
}

async function debugRead(payload: Phase5Payloads["debug_read"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  const tab = await chrome.tabs.get(tabId);
  const firstRead = !debugCapture.isActive(tabId);
  try {
    await getDebuggerController().attach(tabId, inputOptions(context));
    await debugCapture.start(tabId);
    debugCapture.setSite(tabId, siteOf(tab.url));
  } catch (error) {
    throw Object.assign(new Error(`Chrome could not open its debugger on this tab (${errorCode(error)}). If the page shows a Chrome error, the dev server is probably not running; otherwise close DevTools extensions using this tab and retry`), { code: "DEBUG_ATTACH_FAILED", stage: "debug.attach" });
  }
  // Chrome replays stored messages as events just after the domains are enabled.
  if (firstRead) await new Promise((resolve) => setTimeout(resolve, 300));
  let newIssue: boolean | undefined;
  if (payload.waitMs) {
    const since = payload.since ?? debugCapture.cursor;
    newIssue = await debugCapture.waitForIssue(tabId, since, Math.min(payload.waitMs, context.deadline.remainingMs("debug.wait") - 8_000), context.signal);
    // Failures come in groups (request, rejection, log); give the rest a moment.
    if (newIssue) await new Promise((resolve) => setTimeout(resolve, 400));
  }
  let page: Record<string, unknown>;
  try {
    const agent = await currentAgent(tabId, 0, context);
    page = await scheduleAgentRequest(agent, "page_problems", {}, context);
    const [seen, unseen] = await Promise.all([scheduleAgentRequest(agent, "audit", {}, context).then(({ silent }) => silent as string[]).catch(() => []), debugCapture.silent(tabId, siteOf)]);
    if (seen.length + unseen.length > 0) page = { ...page, silentProblems: [...unseen, ...seen].slice(0, 25) };
  } catch (error) {
    page = { unavailable: errorMessage(error) };
  }
  const current = await chrome.tabs.get(tabId).catch(() => tab);
  debugCapture.setSite(tabId, siteOf(current.url));
  const read = debugCapture.read(tabId, payload);
  await nameSources(Array.isArray(read.issues) ? read.issues as Array<Record<string, unknown>> : [], tabId, context);
  const wanted = new Set(payload.include ?? []);
  const hunting = wanted.has("caught") ? await debugCapture.hunt(tabId).catch(() => undefined) : undefined;
  const facts = wanted.has("storage") || wanted.has("performance")
    ? await currentAgent(tabId, 0, context).then((agent) => scheduleAgentRequest(agent, "page_facts", {}, context)).catch(() => ({} as Record<string, unknown>)) : {};
  return {
    tab: { tabId, title: (current.title ?? "").slice(0, 200), url: redactUrl(current.url ?? ""), status: current.status, userIsViewing: current.active },
    ...read,
    ...(newIssue === undefined ? {} : { newIssueWhileWaiting: newIssue }),
    page,
    ...(hunting === false ? { caught: "Watching for a minute for errors that the page catches and hides. Do what goes wrong now, then call page_debug again with since" } : {}),
    ...(wanted.has("phone") ? { phone: await phoneLook(tabId, context) } : {}),
    ...(wanted.has("speed") ? { speed: await lookWith(tabId, "speed_look", context).then(({ timings, findings, development }) => ({ timings, findings, ...(development ? { development } : {}), ...((findings as string[] | undefined)?.length ? {} : { result: "Nothing slow was measured on this load" }), note: "Measured on this computer and this load. Reload with page_reload first for a clean measurement" })) } : {}),
    ...(wanted.has("access") ? { access: await lookWith(tabId, "access_look", context).then(async ({ problems }) => {
      // Two more that the page audit already knows: unreadable text and fields without a label.
      const also = await currentAgent(tabId, 0, context).then((agent) => scheduleAgentRequest(agent, "audit", {}, context)).then(({ silent }) => (silent as string[]).filter((problem) => /almost invisible|has no label/.test(problem)), () => [] as string[]);
      const all = [...(problems as string[] | undefined ?? []), ...also].slice(0, 15);
      return { problems: all, ...(all.length === 0 ? { result: "Nothing found by these checks" } : {}), note: "These are the faults a program can see. Whether the page makes sense read aloud needs a person" };
    }) } : {}),
    ...(wanted.has("safety") ? { safety: await safetyOf(tabId, current.url ?? "", context, payload.givenToAnother) } : {}),
    ...(wanted.has("requests") ? { requests: debugCapture.requests(tabId) } : {}),
    ...(wanted.has("storage") ? { storage: facts.storage } : {}),
    ...(wanted.has("performance") ? { performance: facts.performance } : {}),
    ...(firstRead ? { note: "Watching started now. Earlier console errors are included, but earlier failed requests lack status details and response bodies until they happen again." } : {}),
    untrustedContent: true,
  };
}

async function settleNavigation(tabId: number, context: RequestContext, begin: () => Promise<unknown>, alreadyOpening = false): Promise<void> {
  await context.run("page.navigate", () => new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown): void => {
      chrome.tabs.onUpdated.removeListener(done);
      clearTimeout(timer);
      clearInterval(watch);
      if (error) reject(error instanceof Error ? error : new Error("Navigation failed")); else resolve();
    };
    const done = (updated: number, change: { status?: string }): void => { if (updated === tabId && change.status === "complete") finish(); };
    // In-page route changes may never report a load, and slow pages are still worth looking at.
    const timer = setTimeout(() => finish(), 15_000);
    const startedAt = Date.now();
    const watch = setInterval(() => {
      if (debugCapture.dialog(tabId)) { finish(); return; }
      // The load may have ended before this began to listen, or the address changed within the page.
      if (alreadyOpening || Date.now() - startedAt > 600) {
        void chrome.tabs.get(tabId).then((tab) => { if (tab.status === "complete" && !tab.pendingUrl && tab.url && tab.url !== "about:blank") finish(); }).catch(finish);
      }
      // Enough of a wait for a page whose adverts keep it "loading".
      if (Date.now() - startedAt < 3_000) return;
      void chrome.scripting.executeScript({ target: { tabId }, func: () => document.readyState, injectImmediately: true })
        .then(([frame]) => { if (frame?.result === "interactive") finish(); }).catch(() => undefined);
    }, 100);
    chrome.tabs.onUpdated.addListener(done);
    context.signal.addEventListener("abort", () => finish(new Error("Navigation was cancelled")), { once: true });
    begin().catch(finish);
  }));
}

/** A tab the user switched on may go anywhere; an automatic localhost tab stays local. */
async function navigateTab(tabId: number, request: Phase5Payloads["computer"], context: RequestContext): Promise<void> {
  if (request.action === "go_back") return settleNavigation(tabId, context, () => chrome.tabs.goBack(tabId));
  if (request.action === "go_forward") return settleNavigation(tabId, context, () => chrome.tabs.goForward(tabId));
  const current = sessions.get(tabId)?.origin ?? null;
  let target: URL;
  try { target = new URL(request.url ?? "", current ?? undefined); }
  catch { throw Object.assign(new Error("navigate needs a valid url"), { code: "INVALID_INPUT" }); }
  if (!/^https?:$/.test(target.protocol)) throw Object.assign(new Error("Only http and https pages can be opened"), { code: "INVALID_INPUT" });
  if (isBlocked(target.href)) throw refuse("SITE_BLOCKED", target.href);
  if (sessions.get(tabId)?.scope === "local" && !isLocalUrl(target.href)) {
    throw Object.assign(new Error("This localhost tab was switched on automatically, so it can only open local pages. Ask the user to click the Gods Hand icon on it and switch it on to go further"), { code: "ORIGIN_NOT_ALLOWED" });
  }
  await settleNavigation(tabId, context, () => chrome.tabs.update(tabId, { url: target.href }));
}

interface PageNode { ref: string; name: string; role: string; actions: string[] }

/** Refs from child frames carry their frame, so a single string identifies a control. */
function splitRef(value: string): { frameId: number; ref: string } {
  const match = /^f(\d+)\/(.+)$/.exec(value);
  return match ? { frameId: Number(match[1]), ref: match[2]! } : { frameId: 0, ref: value };
}

/** Lets a wrong guess be corrected at once instead of by looking around. */
async function similarNames(tabId: number, wanted: string, kind: "click" | "fill" | "select", context: RequestContext): Promise<string> {
  const words = wanted.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1);
  const frames = await collectFromAgents(tabId, undefined, "observe", { limit: 400, includeOffscreen: false }, context).catch(() => []);
  const names = frames.flatMap(({ snapshot }) => snapshot.nodes).filter((node) => node.actions.includes(kind) && node.name && !node.name.startsWith("<"))
    .map((node) => ({ name: node.name.slice(0, 40), score: words.filter((word) => node.name.toLowerCase().includes(word)).length }))
    .sort((a, b) => b.score - a.score);
  const close = names.filter(({ score }) => score > 0);
  const shown = [...new Set((close.length ? close : names).map(({ name }) => name))].slice(0, 12);
  // Error messages cross the bridge with a limit of 256 characters.
  return shown.length ? `${close.length ? "Similar" : "Available"}: ${shown.join(" | ")}`.slice(0, 170) : "Take a screenshot and use a coordinate";
}

async function resolveTarget(tabId: number, request: Phase5Payloads["computer"], kind: "click" | "fill" | "select", context: RequestContext): Promise<{ agent: AgentConnection; node: PageNode }> {
  if (request.ref !== undefined) {
    const { frameId, ref } = splitRef(request.ref);
    return { agent: await currentAgent(tabId, frameId, context), node: { ref, name: request.ref, role: "", actions: [] } };
  }
  if (request.target === undefined) throw Object.assign(new Error(`${request.action} needs target or ref`), { code: "INVALID_INPUT" });
  const wanted = request.target.trim().toLowerCase();
  const found = await collectFromAgents(tabId, undefined, "find", { query: request.target.trim(), limit: 50, includeOffscreen: true }, context);
  const usable = (node: PageNode & { state: { enabled: boolean }; rect: { width: number; height: number } | null }): boolean =>
    node.actions.includes(kind) && node.rect !== null && node.rect.width > 0 && node.rect.height > 0;
  const candidates = found.flatMap(({ frame, snapshot }) => snapshot.nodes.filter(usable).map((node) => ({ frameId: frame.frameId, node })));
  const rank = ({ node }: { node: { name: string; state: { visible: boolean } } }): number => {
    const name = node.name.trim().toLowerCase();
    return (name === wanted ? 0 : name.startsWith(wanted) ? 2 : name.includes(wanted) ? 4 : 6) + (node.state.visible ? 0 : 1);
  };
  const distance = new Map<object, number>();
  if (request.within !== undefined) {
    for (const frameId of new Set(candidates.map((candidate) => candidate.frameId))) {
      const inFrame = candidates.filter((candidate) => candidate.frameId === frameId);
      const near = await scheduleAgentRequest(await currentAgent(tabId, frameId, context), "nearby", { refs: inFrame.map(({ node }) => node.ref), within: request.within }, context).catch(() => ({ distance: {} })) as { distance: Record<string, number> };
      for (const candidate of inFrame) if (near.distance[candidate.node.ref] !== undefined) distance.set(candidate, near.distance[candidate.node.ref]!);
    }
    candidates.splice(0, candidates.length, ...candidates.filter((candidate) => distance.has(candidate)));
    if (candidates.length === 0) throw Object.assign(new Error(`No "${request.target}" was found near the words "${request.within.slice(0, 80)}". Check the words with page_read, or scroll to it first`), { code: "TARGET_NOT_FOUND", inputMayHaveBeenDispatched: false });
  }
  const order = (a: (typeof candidates)[number], b: (typeof candidates)[number]): number => (distance.get(a) ?? 0) - (distance.get(b) ?? 0) || rank(a) - rank(b);
  candidates.sort(order);
  const [best, next] = candidates;
  if (!best) throw Object.assign(new Error(`Nothing named "${request.target}" is on the page for ${request.action}. ${await similarNames(tabId, wanted, kind, context)}`), { code: "TARGET_NOT_FOUND", inputMayHaveBeenDispatched: false });
  // "1080p" in a menu means "1080p HD" and not "1080p Premium": the plainest choice that fits.
  const tied = candidates.filter((candidate) => order(best, candidate) === 0);
  if (tied.length > 1 && tied.every(({ node }) => /^(menuitem|option)/.test(node.role))) {
    const [plain, second] = [...tied].sort((a, b) => a.node.name.length - b.node.name.length);
    if (plain!.node.name.length < second!.node.name.length) return { agent: await currentAgent(tabId, plain!.frameId, context), node: plain!.node };
  }
  if (next && order(best, next) === 0) {
    const same = candidates.filter((candidate) => order(best, candidate) === 0).slice(0, 4);
    const { width = 1_200, height = 800 } = await chrome.tabs.get(tabId);
    const third = (value: number, size: number, words: [string, string, string]): string => words[value < size / 3 ? 0 : value < size * 2 / 3 ? 1 : 2];
    // Names are the same, so what tells them apart is where they are.
    const where = ({ x, y, width: w, height: h }: { x: number; y: number; width: number; height: number }): string => {
      const [across, down] = [x + w / 2, y + h / 2];
      return down < 0 ? "above the view" : down > height ? "below the view" : `${third(down, height, ["top", "middle", "bottom"])} ${third(across, width, ["left", "centre", "right"])} at ${Math.round(across)},${Math.round(down)}`;
    };
    throw Object.assign(new Error(`${same.length} matches. Use the ref of the right one, or add within with words next to it: ${same.map(({ frameId, node }) => `${frameId ? `f${frameId}/` : ""}${node.ref} ${node.role} ${node.name.slice(0, 20)} (${frameId ? "embedded" : where(node.rect!)})`).join(", ")}`), { code: "AMBIGUOUS_TARGET", inputMayHaveBeenDispatched: false });
  }
  return { agent: await currentAgent(tabId, best.frameId, context), node: best.node };
}

/** Adds up where a frame from another site sits, asking each page that contains it. */
async function frameOffset(agent: AgentConnection, context: RequestContext): Promise<{ x: number; y: number }> {
  const total = { x: 0, y: 0 };
  for (let depth = agent.framePosition.length - 1; depth >= 0; depth -= 1) {
    const position = agent.framePosition.slice(0, depth).join();
    const parent = [...agentConnections.values()].find((other) => other.ready && other.tabId === agent.tabId && other.framePosition.join() === position);
    if (!parent) throw Object.assign(new Error("This control is inside a frame that cannot be located. Take a screenshot and use a coordinate"), { code: "UNSUPPORTED_FRAME_INPUT", inputMayHaveBeenDispatched: false });
    const at = await scheduleAgentRequest(parent, "frame_offset", { index: agent.framePosition[depth] }, context) as { x: number; y: number };
    total.x += at.x;
    total.y += at.y;
  }
  return total;
}

/**
 * Chrome routes a click to another site's frame by where it was last drawn, so a
 * click sent right after scrolling lands where the frame used to be.
 */
async function steadyFrameOffset(agent: AgentConnection, context: RequestContext): Promise<{ x: number; y: number }> {
  let at = await frameOffset(agent, context);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    const next = await frameOffset(agent, context);
    if (next.x === at.x && next.y === at.y) return next;
    at = next;
  }
  return at;
}

const lastClick = new Map<number, number>();
const LATE = ["TARGET_NOT_FOUND", "NOT_ACTIONABLE", "TARGET_OCCLUDED", "STALE_SNAPSHOT", "REF_NOT_FOUND"];

/** Menus slide in, so right after a click something missing or in motion may only be late. */
async function locateTarget(tabId: number, request: Phase5Payloads["computer"], kind: "click" | "fill", context: RequestContext): Promise<{ x: number; y: number; name: string }> {
  const until = (lastClick.get(tabId) ?? 0) + 1_800;
  for (;;) {
    try { return await locateNow(tabId, request, kind, context); }
    catch (error) {
      if (LATE.includes(errorCode(error)) && Date.now() >= until && ["NOT_ACTIONABLE", "TARGET_OCCLUDED"].includes(errorCode(error))) {
        // "It cannot be clicked" leaves an agent guessing. Usually a dialog is open over the page: say which, and how it closes.
        const { dialog, offers } = await currentAgent(tabId, 0, context).then((agent) => scheduleAgentRequest(agent, "fill_check", { phase: "dialog" }, context)).catch(() => ({})) as { dialog?: string; offers?: string[] };
        if (dialog) throw Object.assign(new Error(`"${(request.target ?? request.ref ?? "It").slice(0, 50)}" cannot be used: a dialog is open over the page, "${dialog.slice(0, 70)}"${offers?.length ? `. It offers: ${offers.join(" | ")}` : ""}. Close or answer it first`.slice(0, 250)), { code: errorCode(error), inputMayHaveBeenDispatched: false });
      }
      if (!LATE.includes(errorCode(error)) || Date.now() >= until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

async function locateNow(tabId: number, request: Phase5Payloads["computer"], kind: "click" | "fill", context: RequestContext): Promise<{ x: number; y: number; name: string }> {
  let found: Awaited<ReturnType<typeof resolveTarget>>;
  try { found = await resolveTarget(tabId, request, kind, context); }
  catch (error) {
    if (kind !== "click" || request.target === undefined || errorCode(error) !== "TARGET_NOT_FOUND") throw error;
    const { match } = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "find_text", { text: request.target }, context) as { match: { x: number; y: number; name: string } | null };
    if (!match) throw error;
    return match;
  }
  const { agent, node } = found;
  const prepared = await scheduleAgentRequest(agent, "act_prepare", { actionId: crypto.randomUUID(), ref: node.ref, kind, ...(kind === "fill" ? { value: "" } : {}) }, context);
  const plan = (prepared.action as { nativeInput?: { x: number; y: number; complete: boolean } } | undefined)?.nativeInput;
  if (!plan) throw new Error("INVALID_AGENT_ACTION");
  const offset = plan.complete ? { x: 0, y: 0 } : await steadyFrameOffset(agent, context);
  return { x: plan.x + offset.x, y: plan.y + offset.y, name: node.name };
}

/**
 * Chrome names the tab in front as the opener, even when a page behind it opened the new one.
 * So new tabs are matched to the page that reported opening a window, not to their opener.
 */
const windowOpens = new Map<number, number>();
let newTabs: Array<{ id: number; opener: number; at: number }> = [];
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id === undefined || tab.openerTabId === undefined) return;
  newTabs = [...newTabs.filter(({ at }) => Date.now() - at < 5_000), { id: tab.id, opener: tab.openerTabId, at: Date.now() }];
});

/** A link the agent clicked may open a tab; without access to it the task would stop there. */
const clickedLinks = new Map<number, { href: string; newTab: boolean }>();

/** The part of an address one organisation owns, near enough: shop.example.co.uk and example.co.uk match. */
function siteOf(url: string | undefined | null): string {
  try {
    const { hostname } = new URL(url ?? "");
    if (/^[\d.]+$/.test(hostname) || !hostname.includes(".")) return hostname;
    const parts = hostname.split(".");
    return parts.slice(/^(co|com|org|net|gov|ac|edu)$/.test(parts.at(-2)!) && parts.at(-1)!.length === 2 ? -3 : -2).join(".");
  } catch { return ""; }
}

async function adoptOpenedTabs(tabId: number, since: number): Promise<{ usable: number[]; ignored: string[] }> {
  const own = siteOf((await chrome.tabs.get(tabId).catch(() => undefined))?.url);
  let front = tabId;
  const link = clickedLinks.get(tabId);
  const promised = siteOf(link?.href);
  // Chrome can announce the tab after the click has already finished.
  const expected = Math.max(windowOpens.get(tabId) ?? 0, link?.newTab ? 1 : 0);
  windowOpens.delete(tabId);
  const mine = () => newTabs.filter(({ opener, at }) => at >= since && (opener === tabId || expected > 0));
  for (let attempt = 0; attempt < 20 && mine().length < expected; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  clickedLinks.delete(tabId);
  const ignored: string[] = [];
  const opened = mine();
  newTabs = newTabs.filter((tab) => !opened.includes(tab));
  const scope = sessions.get(tabId)?.scope;
  const usable: number[] = [];
  for (const { id, opener } of opened) {
    let tab = await chrome.tabs.get(id).catch(() => undefined);
    for (let attempt = 0; attempt < 20 && tab && !/^https?:/.test(tab.url ?? ""); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      tab = await chrome.tabs.get(id).catch(() => undefined);
    }
    if (!tab) continue;
    const site = siteOf(tab.url);
    if (opener !== tabId) front = opener;
    // A page may open anything when clicked. Follow only what the click was for.
    if (!scope || !/^https?:/.test(tab.url ?? "") || (scope === "local" && !isLocalUrl(tab.url)) || isBlocked(tab.url) || (site !== own && site !== promised)) {
      ignored.push(site || "an empty page");
      continue;
    }
    await sessions.enable(id, scope);
    await sessions.select(id);
    if (await isAgentTab(tabId)) await addAgentTab(id, tabId);
    usable.push(id);
  }
  if (usable[0] !== undefined) {
    await getDebuggerController().attach(usable[0]);
    await debugCapture.start(usable[0]);
  } else if (ignored.length > 0) {
    // Pop-ups open in front; put the user's page back.
    await chrome.tabs.update(front, { active: true }).catch(() => undefined);
  }
  return { usable, ignored };
}

async function inspectPage(payload: Phase5Payloads["page_inspect"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  await getDebuggerController().attach(tabId, inputOptions(context));
  await debugCapture.start(tabId);
  let agent: AgentConnection;
  let found: Record<string, unknown>;
  let name: string;
  if (payload.pick) {
    agent = await currentAgent(tabId, 0, context);
    found = await scheduleAgentRequest(agent, "pick", {}, context);
    name = String(found.name ?? "");
  } else {
    const target = await resolveTarget(tabId, { action: "left_click", target: payload.target, ref: payload.ref, within: payload.within }, "click", context);
    agent = target.agent; name = target.node.name;
    found = await scheduleAgentRequest(agent, "element_inspect", { ref: target.node.ref }, context);
  }
  const { mark, worksAlone, name: _name, ...facts } = found as { mark: string; worksAlone: boolean; name?: string };
  const query = (method: string, params?: Record<string, unknown>): Promise<unknown> => getDebuggerController().query(tabId, method, params, inputOptions(context));
  let code: Record<string, unknown>;
  try {
    // Script addresses are only reported while this domain is on, and it slows the page, so it is brief.
    await query("Debugger.enable");
    code = agent.frameId === 0 ? await inspectCode(query, mark, (id) => debugCapture.scriptUrl(tabId, id), worksAlone) : { unavailable: "The element is inside an embedded frame" };
  } catch (error) {
    code = { unavailable: errorMessage(error) };
  } finally {
    if (!debugCapture.isHunting(tabId)) await query("Debugger.disable").catch(() => undefined);
  }
  return { tabId, name, ...facts, code, untrustedContent: true };
}

/** Structure and table cells: their words are in the text already, and they crowd out the buttons. */
const QUIET_ROLES = new Set(["generic", "presentation", "none", "row", "gridcell", "cell", "columnheader", "rowheader", "grid", "region", "article", "tabpanel", "group"]);

/** Words looked for are often inside an embedded frame, as with the log viewers of cloud consoles. */
async function searchPage(tabId: number, options: { find?: string | undefined; tail?: number | undefined }, context: RequestContext): Promise<Record<string, unknown>> {
  // Frames on a page that has only just loaded are not listening yet.
  await ensureAgents(tabId, context);
  type Found = { text: string; lines: number; matches?: number; more?: string; area: number; signIn?: string };
  const main = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "page_text", options, context) as unknown as Found;
  const inside = (await Promise.all([...agentConnections.values()].filter((agent) => agent.ready && agent.tabId === tabId && agent.frameId !== 0 && !isAdHost(agent.url)).slice(0, 12).map(async (agent) => {
    const answer = scheduleAgentRequest(agent, "page_text", options, context) as Promise<unknown> as Promise<Found>;
    return Promise.race([answer, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), FRAME_PATIENCE_MS))]).catch(() => undefined);
  }))).filter((found): found is Found => found !== undefined && found.text !== "" && (options.find !== undefined || found.area > 40_000));
  const matches = [main, ...inside].reduce((sum, found) => sum + (found.matches ?? 0), 0);
  const more = [main, ...inside].find((found) => found.more)?.more;
  const tab = await chrome.tabs.get(tabId);
  return {
    tabId, title: (tab.title ?? "").slice(0, 200), url: redactUrl(tab.url ?? ""),
    text: [main.text, ...inside.map((found) => `[Inside an embedded frame]\n${found.text}`)].filter(Boolean).join("\n\n").slice(0, 24_000),
    lines: main.lines,
    ...(options.find === undefined ? {} : { matches }),
    ...(options.find !== undefined && matches === 0 ? { note: "Not in the text that is loaded. A page that loads more as it scrolls can be searched with page_explore" } : more ? { more } : {}),
    ...(main.signIn ? { signIn: main.signIn } : {}),
    untrustedContent: true,
  };
}

/** Reads another address of the tab's own site with its sign-in, as a script on the page could. */
async function fetchPage(payload: Phase5Payloads["fetch_page"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  const { url, find, tail } = payload;
  const answer = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "page_fetch", { url, find, tail }, context);
  return { status: "ok", tabId, ...answer, untrustedContent: true };
}

/** What happened on the page before anyone asked. */
async function rewindPage(payload: Phase5Payloads["rewind"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  const seconds = payload.seconds ?? 30;
  const moments = await readMoments(tabId);
  const tab = await chrome.tabs.get(tabId);
  const page = { tabId, title: (tab.title ?? "").slice(0, 200), url: redactUrl(tab.url ?? "") };
  if (!moments) return { ...page, status: "recording_started", note: "This page was not being recorded, so the past is not known. It is from now on: do what goes wrong, or ask the user to, then call this again. Localhost pages are recorded by themselves once reloaded" };
  const now = Date.now();
  const story = tellStory(moments, seconds, now);
  const source = story.problem === undefined ? undefined : [...(await writtenAt([story.problem], tabId, context).catch(() => new Map<string, string>())).values()][0];
  return { ...page, status: "ok", seconds, at: now, ...story, ...(source === undefined ? {} : { source }), untrustedContent: true };
}

async function learnTask(payload: Phase5Payloads["learn"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  if (payload.action === "start") { await startLearning(tabId); return { tabId, status: "watching" }; }
  const learned = await stopLearning(tabId);
  if (!learned) throw Object.assign(new Error("Nothing was being shown on this tab. Start first, let the user do the task, then save"), { code: "NOT_WATCHING" });
  return { tabId, status: "ok", ...learned };
}

/** One quick look for a watch that runs for minutes or hours. It needs no debugger, so no bar appears. */
async function peekPage(payload: Phase5Payloads["peek"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  if (payload.reload) {
    if (!await isAgentTab(tabId)) throw Object.assign(new Error("Only a tab opened with open_tab can be reloaded while watching, so nothing the user typed is lost"), { code: "NOT_ALLOWED" });
    await chrome.tabs.reload(tabId);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await arrived(tabId, 8_000);
  }
  const tab = await chrome.tabs.get(tabId);
  // For a guard: what broke on the page since it last looked. The recorder is started if it was not there.
  const now = Date.now();
  const broke = payload.problems ? (await readMoments(tabId) ?? []).filter(({ at, kind }) => at > (payload.since ?? now) && (kind === "error" || kind === "failed")).slice(-5) : undefined;
  return {
    ...(broke === undefined ? {} : { now, problems: broke.map(({ at, what }) => ({ at, what: what.slice(0, 300) })) }),
    tabId, title: (tab.title ?? "").slice(0, 100),
    ...(payload.url === undefined ? {} : { there: (tab.url ?? "").includes(payload.url) }),
    ...(payload.text === undefined ? {} : { shown: await textShown(tabId, payload.text, true, context) ?? null }),
  };
}

/** Makes the network slow or cuts it, to see how the user's own page copes. */
async function setNetwork(payload: Phase5Payloads["network"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  const { url } = await chrome.tabs.get(tabId);
  if (!isLocalUrl(url) && !isOwnSite(url)) throw Object.assign(new Error("This kind of test changes things, so it runs only on localhost and on sites the user listed under My sites in the Gods Hand settings. If this site is theirs, ask them to add it there"), { code: "LOCAL_ONLY", inputMayHaveBeenDispatched: false });
  await getDebuggerController().attach(tabId, inputOptions(context));
  await debugCapture.start(tabId);
  const { speed, fail } = payload;
  // One address of the user's own server is made to answer with an error, to see what the page does then.
  if (fail !== undefined) {
    failing.set(tabId, fail);
    await getDebuggerController().query(tabId, "Fetch.enable", { patterns: [{ urlPattern: `*${fail.replace(/[*?\\]/g, "\\$&")}*`, requestStage: "Request" }] }, inputOptions(context));
  } else if (failing.delete(tabId)) await getDebuggerController().query(tabId, "Fetch.disable", undefined, inputOptions(context)).catch(() => undefined);
  await getDebuggerController().query(tabId, "Network.emulateNetworkConditions", { offline: speed === "offline", latency: speed === "slow" ? 1_200 : 0, downloadThroughput: speed === "slow" ? 60_000 : -1, uploadThroughput: speed === "slow" ? 40_000 : -1 }, inputOptions(context));
  return { tabId, status: "ok", speed, ...(fail === undefined ? {} : { failing: fail }) };
}

const failing = new Map<number, string>();
/** Every request held back here must be let go one way or the other, or the page would hang. */
async function failOnPurpose(tabId: number, params: Record<string, unknown>): Promise<void> {
  const requestId = String(params.requestId);
  const { url = "", method = "GET" } = (params.request ?? {}) as { url?: string; method?: string };
  const wanted = failing.get(tabId);
  const controller = getDebuggerController();
  try {
    if (wanted && url.includes(wanted) && method !== "OPTIONS") {
      await controller.query(tabId, "Fetch.fulfillRequest", { requestId, responseCode: 500, responseHeaders: [{ name: "content-type", value: "application/json" }],
        body: btoa(JSON.stringify({ error: "Made to fail on purpose by Gods Hand, to see what the page does when the server fails" })) });
    } else await controller.query(tabId, "Fetch.continueRequest", { requestId });
  } catch { /* The tab was closed or the debugger left; nothing is held then. */ }
}

/** Waits for words or an address. The page may load another document meanwhile, so it asks again each time. */
async function waitFor(tabId: number, request: Phase5Payloads["computer"], context: RequestContext): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  // Leaves room to describe the page afterwards within the same request.
  const limit = Math.min((request.duration ?? 20) * 1_000, context.deadline.remainingMs("computer.wait") - 7_000);
  const { text, url, gone = false } = request;
  let before = false;
  for (let attempt = 0; ; attempt += 1) {
    // Stops at once when the user closes the tab or switches access off.
    await resolveSessionTab(tabId, context);
    if (debugCapture.dialog(tabId)) return { waitedMs: Date.now() - startedAt };
    const there = url !== undefined ? ((await chrome.tabs.get(tabId)).url ?? "").includes(url) : undefined;
    const shown = text === undefined ? undefined : await textShown(tabId, text, attempt % 6 === 0, context);
    before ||= shown === true;
    if (there !== false && (text === undefined || shown === !gone)) {
      return { waitedMs: Date.now() - startedAt, ...(gone && !before ? { note: "Those words were not on the page when the wait began" } : {}) };
    }
    if (Date.now() - startedAt >= limit) {
      const what = there === false ? `The address never contained "${url!.slice(0, 80)}"` : `"${text!.slice(0, 80)}" ${gone ? "is still on the page" : "did not appear"}`;
      throw Object.assign(new Error(`${what} after ${Math.round((Date.now() - startedAt) / 1_000)} seconds. Look at the page with page_read before waiting longer`), { code: "WAIT_TIMED_OUT", inputMayHaveBeenDispatched: false });
    }
    await context.run("computer.wait", () => new Promise((resolve) => setTimeout(resolve, 250)));
  }
}

/** Undefined while the page is between two documents and cannot say. */
async function textShown(tabId: number, text: string, newFrames: boolean, context: RequestContext): Promise<boolean | undefined> {
  const ask = async (agent: AgentConnection): Promise<boolean> => (await scheduleAgentRequest(agent, "has_text", { text }, context)).shown === true;
  try {
    const main = await currentAgent(tabId, 0, context);
    if (await ask(main)) return true;
    // Connecting embedded frames takes a moment, so new ones are looked for only now and then.
    if (newFrames) await ensureAgents(tabId, context);
    const frames = [...agentConnections.values()].filter((agent) => agent.ready && agent.tabId === tabId && agent.frameId !== 0 && !isAdHost(agent.url)).slice(0, 12);
    const answers = await Promise.all(frames.map((agent) => Promise.race([ask(agent), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), FRAME_PATIENCE_MS))]).catch(() => false)));
    return answers.includes(true);
  } catch { return undefined; }
}

async function readPage(payload: Phase5Payloads["read_page"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  if (payload.find !== undefined || payload.tail !== undefined) return searchPage(tabId, { find: payload.find, tail: payload.tail }, context);
  const limit = payload.limit ?? 60;
  // Without a query the caller wants the gist: what is on screen and has a name.
  const everything = payload.query !== undefined;
  const frames = await collectFromAgents(tabId, undefined, "observe", { limit: everything ? limit : 400, includeOffscreen: everything, includeValues: true, ...(payload.query === undefined ? {} : { query: payload.query }) }, context);
  await computer.recall();
  const scale = computer.scale(tabId);
  const controls = frames.flatMap(({ frame, snapshot }) => snapshot.nodes.filter((node) => !node.name.startsWith("<") && (everything || ((node.name || node.value) && !QUIET_ROLES.has(node.role)))).map((node) => {
    const flags = [!node.state.enabled && "disabled", node.state.checked && "checked", node.state.selected && "selected", node.state.expanded && "expanded", node.state.focused && "focused", !node.state.visible && "offscreen"].filter(Boolean);
    const at = node.rect && frame.frameId === 0 && node.state.visible ? ` @${Math.round((node.rect.x + node.rect.width / 2) * scale)},${Math.round((node.rect.y + node.rect.height / 2) * scale)}` : "";
    return `${frame.frameId ? `f${frame.frameId}/` : ""}${node.ref} ${node.role} ${JSON.stringify(node.name.slice(0, 100))}${node.value ? ` = ${JSON.stringify(node.value.slice(0, 100))}` : ""}${flags.length ? ` [${flags.join(",")}]` : ""}${at}`;
  })).slice(0, limit);
  const main = frames.find(({ frame }) => frame.frameId === 0) ?? frames[0]!;
  const page = payload.text === false || everything ? undefined
    : await scheduleAgentRequest(await currentAgent(tabId, 0, context), "page_text", {}, context) as unknown as { text: string; document: boolean; signIn?: string };
  // Labs, players and checkouts often live entirely inside an embedded frame.
  const inside = page === undefined || page.document ? [] : await Promise.all([...agentConnections.values()].filter((agent) => agent.ready && agent.tabId === tabId && agent.frameId !== 0 && !isAdHost(agent.url)).slice(0, 12).map(async (agent) => {
    const none = { text: "", area: 0 };
    const answer = scheduleAgentRequest(agent, "page_text", {}, context) as Promise<unknown> as Promise<typeof none>;
    const { text: words, area } = await Promise.race([answer, new Promise<typeof none>((resolve) => setTimeout(() => resolve(none), FRAME_PATIENCE_MS))]).catch(() => none);
    return area > 40_000 && words.length > 20 ? words : "";
  }));
  const text = page === undefined ? undefined : [page.text.slice(0, inside.some(Boolean) ? 1_500 : undefined), ...inside.filter(Boolean).map((words) => `[Inside an embedded frame]\n${words}`)].join("\n\n");
  // A document's own words matter more than the editor's menus.
  if (page?.document) controls.splice(15);
  return {
    tabId, title: main.snapshot.title, url: redactUrl(main.snapshot.url),
    controls: controls.join("\n"),
    ...(page?.document || frames.some(({ snapshot }) => snapshot.omittedNodeCount > 0) ? { more: "Some controls are not listed; narrow with query" } : {}),
    ...(text === undefined ? {} : { text: text.length > 5_000 ? `${text.slice(0, 5_000)}…` : text }),
    ...(text !== undefined && text.length > 5_000 ? { longer: "The text goes on. Use find for certain words, or tail for the end" } : {}),
    ...(page?.signIn ? { signIn: page.signIn } : {}),
    untrustedContent: true,
  };
}


async function openTab(payload: Phase5Payloads["computer"], context: RequestContext, why?: string): Promise<Record<string, unknown>> {
  if (!/^https?:\/\//i.test(payload.url ?? "")) throw Object.assign(new Error("open_tab needs a full http or https url"), { code: "INVALID_INPUT" });
  if (isBlocked(payload.url)) throw refuse("SITE_BLOCKED", payload.url);
  let scope: "all" | "tab" | "local" = "all";
  if (access.mode === "chosen") {
    scope = sessions.get(await resolveSessionTab(undefined, context))?.scope ?? "local";
    if (scope === "local" && !isLocalUrl(payload.url)) throw Object.assign(new Error("Only local pages can be opened until the user switches this tab on with the Gods Hand icon"), { code: "ORIGIN_NOT_ALLOWED" });
  }
  const { id, newWindow } = await openAgentTab(payload.url!, sessions.selectedTabId);
  const opened = id!;
  await settleNavigation(opened, context, async () => undefined, true);
  const landed = (await arrived(opened, 15_000))?.url;
  if (isBlocked(landed)) throw refuse("SITE_BLOCKED", landed);
  try { await sessions.enable(opened, scope); }
  catch (error) {
    if (!["TAB_NAVIGATING", "ORIGIN_UNAVAILABLE"].includes(errorCode(error))) throw error;
    throw Object.assign(new Error(`The page opened as tab ${opened}, but is still loading. Do not open it again: give it a moment, then use page_target_select with that tabId`), { code: errorCode(error) });
  }
  await sessions.select(opened);
  // The request stays tied to the tab it started from, so the new tab gets its own budget.
  const next = new RequestContext(context.deadline.deadlineAt, context.traceId);
  try {
    const seen = await computer.run(opened, { action: "screenshot" }, next);
    const { signIn } = await currentAgent(opened, 0, next).then((agent) => scheduleAgentRequest(agent, "page_problems", {}, next)).catch(() => ({} as Record<string, unknown>));
    return { ...seen, action: payload.action, note: why ?? "This is now the selected tab", ...(newWindow ? { newWindow } : {}), ...(signIn ? { signIn } : {}) };
  } finally { next.close(); }
}

async function closeTab(payload: Phase5Payloads["computer"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  if (!await isAgentTab(tabId)) throw Object.assign(new Error("Only tabs opened with open_tab can be closed; the user opened this one"), { code: "NOT_ALLOWED" });
  const before = await cameFrom(tabId);
  await chrome.tabs.remove(tabId);
  if (before !== undefined && sessions.get(before)) {
    await sessions.select(before);
    if (access.mode === "all") await chrome.tabs.update(before, { active: true }).catch(() => undefined);
  }
  return { status: "ok", action: "close_tab", selectedTabId: sessions.selectedTabId };
}

/** Finds the piano on the page and plays written music on it, chords included. */
async function playTune(payload: Phase5Payloads["play_tune"], context: RequestContext): Promise<Record<string, unknown>> {
  const music = parseTune([payload.tune, ...(payload.bass === undefined ? [] : [payload.bass])], payload.bpm ?? 120);
  const tabId = await debugTarget(payload.tabId, context);
  await attachAuthorizedInput(tabId, context);
  await debugCapture.start(tabId);
  // The debugging bar may still be sliding in and moving the keys.
  await computer.run(tabId, { action: "cursor_position" }, context);
  type Offer = { keys: Array<{ midi: number; x: number; y: number }>; coveredBy?: string; canvas: boolean };
  // The piano may be embedded from another site, so ask every frame and take the fullest one.
  await ensureAgents(tabId, context);
  const offers = await Promise.all((await waitForAgents(tabId, undefined, undefined, context)).filter((candidate) => candidate.frameId === 0 || !isAdHost(candidate.url)).map(async (candidate) => {
    const answer = scheduleAgentRequest(candidate, "piano_keys", {}, context) as Promise<unknown> as Promise<Offer>;
    const none: Offer = { keys: [], canvas: false };
    return { agent: candidate, ...await Promise.race([answer, new Promise<Offer>((resolve) => setTimeout(() => resolve(none), candidate.frameId === 0 ? 5_000 : 2_000))]).catch(() => none) };
  }));
  offers.sort((a, b) => b.keys.length - a.keys.length);
  const { agent } = offers[0] ?? { agent: await currentAgent(tabId, 0, context) };
  let keys = offers[0]?.keys ?? [];
  if (keys.length < 5) {
    const coveredBy = offers.find((offer) => offer.coveredBy)?.coveredBy;
    throw Object.assign(new Error(coveredBy ? `The piano is covered by "${coveredBy}". Close that first, then play again`
      : offers.some((offer) => offer.canvas) ? "This piano is drawn as a picture, so its keys cannot be found by name. Take a screenshot and use page_computer with action play and coordinates"
        : "No piano was found on this page. If it is further down or still loading, scroll to it and try again"), { code: coveredBy ? "PIANO_COVERED" : "PIANO_NOT_FOUND", inputMayHaveBeenDispatched: false });
  }
  const look = async (): Promise<{ pressed: number[]; moved?: boolean }> => await scheduleAgentRequest(agent, "piano_pressed", {}, context) as unknown as { pressed: number[]; moved?: boolean };
  // Pages with adverts keep shifting while they load. Keys are pressed only where they were just measured.
  for (let attempt = 0; ; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (!(await look()).moved) break;
    if (attempt >= 3) throw Object.assign(new Error("The page keeps moving the keys, as pages do while adverts load. Nothing was played. Wait a few seconds, or scroll so the instrument stays put, then play again"), { code: "PIANO_MOVING", inputMayHaveBeenDispatched: false });
    keys = (await scheduleAgentRequest(agent, "piano_keys", {}, context) as unknown as Offer).keys;
  }
  if (keys.length < 5) throw Object.assign(new Error("The piano is no longer where it was. Take a screenshot and try again"), { code: "PIANO_NOT_FOUND", inputMayHaveBeenDispatched: false });
  if (agent.frameId !== 0) {
    const offset = await steadyFrameOffset(agent, context);
    for (const key of keys) { key.x += offset.x; key.y += offset.y; }
  }
  const at = new Map(keys.map((key) => [key.midi, key]));
  const { strikes, octaves, dropped } = fitToKeys(music, new Set(at.keys()));
  const frames = heldKeys(strikes).map(({ at: time, held }) => ({ at: time, points: held.slice(-10).map((midi) => ({ id: midi, x: at.get(midi)!.x, y: at.get(midi)!.y })) }));
  const seen = new Set<number>();
  // Checked a few times early on, while keys are down; it must not disturb the timing.
  const down = frames.flatMap(({ points }, index) => (points.length > 0 ? [index] : []));
  // Early on to see keys go down, and now and then to see that they are still in place.
  const checks = new Set([...down.slice(0, 6), ...down.filter((_frame, index) => index % 16 === 15)]);
  const stop = new AbortController();
  let movedAt: number | undefined;
  const { worstLateMs } = await tabGate.exclusive(tabId, () => getDebuggerController().touchTimeline(tabId, frames, {
    deadline: context.deadline, signal: AbortSignal.any([context.signal, stop.signal]),
    onFrame: async (index) => {
      if (!checks.has(index)) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const { pressed, moved } = await look();
      for (const midi of pressed) seen.add(midi);
      if (moved && movedAt === undefined) { movedAt = frames[index]!.at; stop.abort(); }
    },
  })).catch((error: unknown) => {
    if (movedAt === undefined) throw error;
    throw Object.assign(new Error(`Stopped after ${Math.round(movedAt / 1_000)} of ${Math.round((frames.at(-1)?.at ?? 0) / 1_000)} seconds: the page moved the keys while playing, so the next notes would have hit something else, such as an advert. Take a screenshot, let the page settle, then play the rest`), { code: "PIANO_MOVED", inputMayHaveBeenDispatched: true });
  });
  const confirmed = [...seen].some((midi) => strikes.some((strike) => strike.midi === midi));
  return {
    status: "ok", tabId, notes: strikes.length, seconds: Math.round((frames.at(-1)?.at ?? 0) / 100) / 10, confirmed,
    ...(confirmed ? { done: "The piano keys were seen moving. No screenshot or further check is needed" } : { check: "The notes were sent, but this page does not show keys being pressed, so it cannot be confirmed" }),
    piano: `${pitchName(keys[0]!.midi)} to ${pitchName(keys.at(-1)!.midi)}`,
    ...(octaves ? { moved: `${Math.abs(octaves)} octave${Math.abs(octaves) > 1 ? "s" : ""} ${octaves > 0 ? "up" : "down"} to fit this piano` } : {}),
    ...(dropped ? { skipped: `${dropped} notes this piano does not have` } : {}),
    worstLateMs,
  };
}

const comparable = (value: string): string => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Writes a whole formatted piece in one go and reads it back, so nothing needs checking by eye. */
async function writePage(payload: Phase5Payloads["write_page"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  const where = payload.where ?? "end";
  const run = (request: Phase5Payloads["computer"]): Promise<unknown> => computer.run(tabId, { ...request, screenshot: false }, context);
  await attachAuthorizedInput(tabId, context);
  await debugCapture.start(tabId);
  if (payload.target !== undefined) await run({ action: "left_click", target: payload.target });
  // The editor may sit in an embedded frame, sometimes from another site.
  await ensureAgents(tabId, context);
  const offers = await Promise.all((await waitForAgents(tabId, undefined, undefined, context)).map(async (candidate) => {
    const offer = scheduleAgentRequest(candidate, "write_offer", {}, context) as Promise<unknown> as Promise<{ area: number; focused: boolean }>;
    return { agent: candidate, ...await Promise.race([offer, new Promise<{ area: number; focused: boolean }>((resolve) => setTimeout(() => resolve({ area: 0, focused: false }), FRAME_PATIENCE_MS))]).catch(() => ({ area: 0, focused: false })) };
  }));
  offers.sort((a, b) => Number(b.focused) - Number(a.focused) || b.area - a.area);
  const agent = offers[0] && offers[0].area > 0 ? offers[0].agent : await currentAgent(tabId, 0, context);
  const { kind } = await scheduleAgentRequest(agent, "write_prepare", { where }, context) as { kind: string };
  const mac = /Mac/i.test(navigator.platform);
  if (kind === "google-other" && where !== "cursor") throw Object.assign(new Error("In Google Sheets and Slides, select the cell or text box first and use where: cursor"), { code: "NOT_SUPPORTED", inputMayHaveBeenDispatched: false });
  if (kind === "google-docs" && where !== "cursor") {
    const existing = (await scheduleAgentRequest(agent, "write_read", {}, context)).text;
    if (where === "replace") await run({ action: "key", text: `${mac ? "cmd" : "ctrl"}+a Backspace` });
    else await run({ action: "key", text: `${mac ? "cmd+ArrowDown" : "ctrl+End"}${existing ? " Return" : ""}` });
  }
  // Editors notice a moved selection a moment after it happens.
  await new Promise((resolve) => setTimeout(resolve, 120));
  let written: { text: string; words: number };
  try { written = await tabGate.exclusive(tabId, () => scheduleAgentRequest(agent, "write_insert", { content: payload.content }, context)) as unknown as typeof written; }
  catch (error) { throw Object.assign(error instanceof Error ? error : new Error("Writing failed"), { inputMayHaveBeenDispatched: where === "replace" }); }
  const expected = comparable(written.text);
  let found = "";
  let lost: string[] = [];
  let confirmed = false;
  // Google Docs shows the text at once but serves it only after saving.
  for (let attempt = 0; attempt < 12 && !confirmed; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 300 : 900));
    const back = await scheduleAgentRequest(agent, "write_read", { content: payload.content }, context).catch(() => ({})) as { text?: string; lost?: string[] };
    found = back.text ?? "";
    lost = back.lost ?? [];
    // Block editors put their own labels between paragraphs, so look for each line.
    const page = comparable(found);
    confirmed = page.includes(expected) || written.text.split("\n").map(comparable).every((line) => page.includes(line));
    if (kind === "google-other") break;
  }
  return {
    status: "ok", tabId, words: written.words, confirmed,
    ...(confirmed && lost.length ? { done: `The text is on the page, but this editor did not keep the ${lost.join(", ")}` } : confirmed ? { done: "The text is on the page, formatted. No screenshot or further check is needed" }
      : { check: "The text was sent but could not be read back. Look at one screenshot before doing anything else" }),
    documentNow: found.length > 1_500 ? `${found.slice(0, 1_500)}…` : found,
    untrustedContent: true,
  };
}

async function runComputer(payload: Phase5Payloads["computer"], context: RequestContext): Promise<Record<string, unknown>> {
  // With no web page open yet, navigating opens one.
  if (payload.action === "navigate" && payload.tabId === undefined && !sessions.get() && access.mode === "all" && !covered((await viewedTab())?.url)) return openTab(payload, context);
  if (access.mode === "chosen" && payload.action === "navigate" && payload.tabId === undefined && !sessions.get() && isLocalUrl(payload.url) && await autoLocalhost()) {
    const tab = await chrome.tabs.create({ url: payload.url!, active: false });
    await chrome.tabs.update(tab.id!, { active: true });
    await settleNavigation(tab.id!, context, async () => undefined, true);
    await sessions.enable(tab.id!, "local");
    await sessions.select(tab.id!);
    return computer.run(tab.id!, { action: "screenshot" }, context);
  }
  if (payload.action === "open_tab") return openTab(payload, context);
  if (payload.action === "close_tab") return closeTab(payload, context);
  const tabId = payload.action === "screenshot" || access.mode === "all" ? await debugTarget(payload.tabId, context) : await resolveSessionTab(payload.tabId, context);
  if (payload.action === "navigate" && access.mode === "all" && !await isAgentTab(tabId)) {
    // The page the user has open may hold unfinished work, so another site gets its own tab.
    const { url } = await chrome.tabs.get(tabId);
    const target = new URL(payload.url ?? "", url);
    if (siteOf(target.href) !== siteOf(url)) return openTab({ ...payload, url: target.href }, context, "Opened in a new tab, so the user's own page stays. This is now the selected tab");
  }
  return computer.run(tabId, payload, context);
}

async function reloadPage(requestedTabId: number | undefined, context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(requestedTabId, context);
  await getDebuggerController().attach(tabId, inputOptions(context));
  await debugCapture.start(tabId);
  const since = debugCapture.cursor;
  await settleNavigation(tabId, context, () => chrome.tabs.reload(tabId));
  // Applications keep rendering and fetching after the load event.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  return { status: "reloaded", tabId, since };
}

const PASSIVE_ACTIONS = new Set(["screenshot", "zoom", "wait", "cursor_position"]);
function changesPage(request: BridgeRequest): boolean {
  if (request.method === "computer") return !PASSIVE_ACTIONS.has(request.payload.action);
  return ["page_reload", "fetch_page", "network", "write_page", "play_tune", "act", "scroll", "semantic_drag", "input_sequence_start", "input_key_press", "media_control"].includes(request.method);
}

/** Plain words for the activity list. Typed text is left out because it can be private. */
function describeRequest(request: BridgeRequest): string | undefined {
  switch (request.method) {
    case "debug_read": return request.payload.waitMs ? "Watched for errors" : "Checked for errors";
    case "read_page": return "Read the page";
    case "rewind": return "Looked at what just happened";
    case "learn": return request.payload.action === "start" ? "Watched you do a task" : "Stopped watching";
    case "fetch_page": return `Read ${redactUrl(request.payload.url).slice(0, 80)}`;
    case "page_inspect": return `Inspected ${request.payload.target ?? "an element"}`;
    case "page_reload": return "Reloaded the page";
    case "play_tune": return "Played a tune";
    case "write_page": return `Wrote ${request.payload.content.length} characters`;
    case "computer": {
      const { action, target, url, notes } = request.payload;
      const name = action.replace(/^left_(?=click)/, "").replaceAll("_", " ");
      return `${name[0]!.toUpperCase()}${name.slice(1)}${target ? ` “${target.slice(0, 60)}”` : url ? ` ${redactUrl(url).slice(0, 80)}` : notes ? ` ${notes.length} notes` : ""}`;
    }
    default: return changesPage(request) ? request.method.replaceAll("_", " ") : undefined;
  }
}

/** Work stays on its tab when the user looks at another one, so the agent is told rather than moved. */
async function otherTabInView(request: BridgeRequest, usedTabId: number | undefined): Promise<Record<string, unknown> | undefined> {
  if (usedTabId === undefined || !["debug_read", "read_page", "fetch_page", "page_inspect", "computer", "write_page", "play_tune", "page_reload"].includes(request.method)) return undefined;
  if (request.method === "computer" && request.payload.screenshot === false) return undefined;
  const [viewed] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (viewed?.id === undefined || viewed.id === usedTabId || !(sessions.get(viewed.id) || covered(viewed.url))) return undefined;
  return { tabId: viewed.id, title: (viewed.title ?? "").slice(0, 80), note: "Another tab. Work continues on the first one; pass this tabId only if the request is about this tab" };
}

let activityWrite: Promise<void> = Promise.resolve();
function recordActivity(request: BridgeRequest, tabId: number | undefined, failed: boolean): void {
  const what = describeRequest(request);
  if (!what) return;
  activityWrite = activityWrite.then(async () => {
    const tab = tabId === undefined ? undefined : await chrome.tabs.get(tabId).catch(() => undefined);
    const stored = await chrome.storage.session.get({ [ACTIVITY_KEY]: [] });
    const entry: Activity = { at: Date.now(), what, where: tab?.url ? new URL(tab.url).host : "", failed };
    await chrome.storage.session.set({ [ACTIVITY_KEY]: [...stored[ACTIVITY_KEY] as Activity[], entry].slice(-100) });
  }).catch(() => undefined);
}

async function handleBridgeRequest(request: BridgeRequest, context: RequestContext): Promise<Record<string, unknown>> {
  context.check("request.dispatch");
  if (changesPage(request) && !(await readSettings()).controlEnabled) {
    throw Object.assign(new Error("The user allows looking at pages but not acting on them. They can change this in the Gods Hand settings"), { code: "CONTROL_OFF", inputMayHaveBeenDispatched: false });
  }
  if (!["hello", "ping", "computer_access", "action_status", "input_sequence_status", "input_sequence_cancel"].includes(request.method)) {
    const tabId = (request.payload as { tabId?: number }).tabId;
    await stage(context, "session.prepare", () => prepareTarget(tabId));
  } else if (!["hello", "ping"].includes(request.method)) {
    await loadAccess();
  }
  switch (request.method) {
    case "debug_read": return debugRead(request.payload, context);
    case "computer": return runComputer(request.payload, context);
    // Read here because the extension's settings page is the one place an agent cannot click.
    case "computer_access": { const { keyboardEnabled, volumeEnabled } = await readSettings(); return { keyboard: keyboardEnabled, volume: volumeEnabled }; }
    case "page_inspect": return inspectPage(request.payload, context);
    case "play_tune": return playTune(request.payload, context);
    case "write_page": return writePage(request.payload, context);
    case "read_page": return readPage(request.payload, context);
    case "fetch_page": return fetchPage(request.payload, context);
    case "rewind": return rewindPage(request.payload, context);
    case "learn": return learnTask(request.payload, context);
    case "peek": return peekPage(request.payload, context);
    case "network": return setNetwork(request.payload, context);
    case "page_reload": return reloadPage(request.payload.tabId, context);
    case "tabs_list": return listTabs(context);
    case "action_status": return context.run("action.status", () => actionJournal.status(request.payload.actionId, request.payload.tabId));
    case "target_select":
      await context.run("session.select", () => sessions.select(request.payload.tabId));
      if (access.mode === "all") await chrome.tabs.update(request.payload.tabId, { active: true }).catch(() => undefined);
      return sessionStatus(request.payload.tabId, context);
    case "input_sequence_start": {
      const tabId = await resolveSessionTab(request.payload.tabId, context);
      return tabGate.submitInput(tabId, async () => {
        await resolveInputContext(tabId, context);
        return inputRunner.start({ ...request.payload, tabId }, { deadline: context.deadline, signal: context.signal });
      });
    }
    case "input_sequence_status": return context.run("input.status", () => inputRunner.status(request.payload.sequenceId, request.payload.tabId));
    case "input_sequence_cancel": return context.run("input.cancel", () => inputRunner.cancel(request.payload.sequenceId, request.payload.tabId));
    case "input_key_press": return keyPress(request.payload, context);
    case "media_state": return mediaState(request.payload, context);
    case "media_control": return mediaControl(request.payload, context);
    case "ping":
      return { nonce: request.payload.nonce, clientTime: new Date().toISOString() };
    case "session_status":
      return sessionStatus(request.payload.tabId, context);
    case "observe":
      return asRecord(await observePage(request.payload, context));
    case "find":
      return asRecord(await findPage(request.payload, context));
    case "scroll":
      return scrollPage(request.payload, context);
    case "act":
      return actPage(request.payload, context);
    case "semantic_drag":
      return semanticDragPage(request.payload, context);
    case "wait":
      return waitPage(request.payload, context);
    case "hello":
      throw new Error("ALREADY_AUTHENTICATED");
  }
}

function handleBridgeMessage(messageText: string, source: WebSocket): void {
  if (source !== socket || source.readyState !== WebSocket.OPEN) return;
  let message: BridgeMessage;
  try {
    message = parseBridgeMessage(messageText);
  } catch {
    // A newer server asks for something this version does not know. Hanging up would also
    // fail every other request under way, in every open editor.
    const request = authenticated ? unreadableRequest(messageText) : undefined;
    if (request) {
      sendBridge(createErrorResponse(request, "EXTENSION_OUTDATED", `The Gods Hand extension in Chrome is ${chrome.runtime.getManifest().version} and does not know this request. Ask the user to update or reload it at chrome://extensions`, "request.read", false), source);
      return;
    }
    closeBridgeSocket("invalid bridge message");
    return;
  }

  if (message.kind === "response") {
    if (message.id === handshakeRequestId) {
      if (!message.ok) {
        const terminalAuthFailure = new Set(["AUTH_FAILED", "CLIENT_ID_MISMATCH", "INVALID_CLIENT", "UNSUPPORTED_PROTOCOL_VERSION"]);
        authBlocked = terminalAuthFailure.has(message.error.code);
        closeBridgeSocket("pairing rejected");
        return;
      }
      if (message.method !== "hello" || message.payload.protocolVersion !== 1) {
        authBlocked = true;
        closeBridgeSocket("invalid broker handshake");
        return;
      }
      authenticated = true;
      handshakeRequestId = null;
      authBlocked = false;
      reconnectAttempt = 0;
      startHeartbeat();
      void refreshAllIcons().catch(() => undefined);
    }
    return;
  }

  if (!authenticated && message.method !== "ping") {
    sendBridge(createErrorResponse(message, "AUTH_REQUIRED", "extension is not paired"));
    closeBridgeSocket("authentication required");
    return;
  }
  const budget = message.method === "hello" ? 5_000 : BRIDGE_REQUEST_TIMEOUTS[message.method];
  // Return a stage error before the broker's outer timer expires.
  const context = new RequestContext(Math.min(message.deadlineAt ?? Date.now() + budget, Date.now() + budget) - 100, message.traceId ?? message.id);
  activeRequests.set(context, source);
  // A watch looks every few seconds for hours, and must not hold back an update.
  if (message.method !== "peek") lastRequestAt = Date.now();
  void handleBridgeRequest(message, context)
    .then(async (payload) => {
      recordActivity(message, context.tabId, false);
      const elsewhere = await otherTabInView(message, typeof payload.tabId === "number" ? payload.tabId : context.tabId).catch(() => undefined);
      sendBridge(createSuccessResponse(message, elsewhere ? { ...payload, userIsLookingAt: elsewhere } : payload, context.observability()), source);
    })
    .catch((error: unknown) => {
      recordActivity(message, context.tabId, true);
      const disposition = error instanceof Error && "inputMayHaveBeenDispatched" in error && typeof error.inputMayHaveBeenDispatched === "boolean" ? error.inputMayHaveBeenDispatched : undefined;
      sendBridge(createErrorResponse(message, errorCode(error), errorMessage(error), requestStage(error), disposition, context.observability()), source);
    }).finally(() => { activeRequests.delete(context); context.close(); }).catch(() => undefined);
}

async function connectToBroker(): Promise<void> {
  if (authBlocked || connectInFlight || (socket && socket.readyState !== WebSocket.CLOSED)) return;
  connectInFlight = true;
  const generation = transportGeneration;
  try {
    const settings = await readSettings();
    if (generation !== transportGeneration) { scheduleReconnect(); return; }
    if (!isSafeBridgeUrl(settings.bridgeUrl)) return;
    const candidate = new WebSocket(settings.bridgeUrl);
    socket = candidate;
    authenticated = false;
    handshakeRequestId = null;
    candidate.addEventListener("open", () => {
      if (socket !== candidate) { candidate.close(); return; }
      const hello = createRequest("hello", {
        protocolVersion: 1,
        clientType: "extension",
        clientId: chrome.runtime.id,
        version: chrome.runtime.getManifest().version,
        capabilities: ["phase1.ping", "phase2.observe", "phase3.act", "phase4.frames", "phase4.shadow-dom", "control.deadlines", "control.tabs", "control.input-sequence", "debug.read", "page.write", "page.play", "page.within", "page.find", "page.fetch", "page.wait", "debug.caught", "page.rewind", "page.learn", "page.peek", "page.network", "page.pick", "page.fail", "debug.safety", "debug.phone", "page.guard", "debug.accounts", "debug.checkup"],
      });
      handshakeRequestId = hello.id;
      sendBridge(hello, candidate);
    });
    candidate.addEventListener("message", (event: MessageEvent<string>) => {
      if (typeof event.data === "string") handleBridgeMessage(event.data, candidate);
      else closeBridgeSocket("text messages only");
    });
    candidate.addEventListener("error", () => {
      // The close callback owns reconnect scheduling; never log the token or URL.
    });
    candidate.addEventListener("close", () => {
      if (socket !== candidate) return;
      for (const [context, source] of activeRequests) if (source === candidate) context.abort();
      cancelConnectedInput("BRIDGE_DISCONNECTED");
      socket = null;
      if (authenticated) void refreshAllIcons().catch(() => undefined);
      authenticated = false;
      handshakeRequestId = null;
      stopHeartbeat();
      scheduleReconnect();
    });
  } catch {
    scheduleReconnect();
  } finally {
    connectInFlight = false;
  }
}

/** Everything the popup shows, from the same check that decides whether a request is allowed. */
async function overview(tabId: number | undefined): Promise<Record<string, unknown>> {
  await loadAccess();
  const tab = tabId === undefined ? undefined : await chrome.tabs.get(tabId).catch(() => undefined);
  const { tabs, selectedTabId } = await sessions.list();
  return {
    connected: authenticated,
    mode: access.mode, on: access.on, blocked: access.blocked,
    current: tab ? { tabId, title: tab.title, url: tab.url, webPage: /^https?:/.test(tab.url ?? ""), access: await tabAccess(tab), site: siteName(tab.url), blocked: isBlocked(tab.url), automatic: isLocalUrl(tab.url) && sessions.get(tabId)?.scope !== "tab" } : null,
    selectedTabId,
    tabs: tabs.map(({ tabId: id, title, url }) => ({ tabId: id, title, url })),
  };
}

async function enableSession(tabId: number, context?: RequestContext): Promise<void> {
  await stage(context, "session.enable", () => sessions.enable(tabId));
  await currentAgent(tabId, 0, context);
  void connectToBroker();
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "gods-hand-page-agent") return;
  const sender = port.sender;
  const tabId = sender?.tab?.id;
  const frameId = sender?.frameId;
  // A blocked site stays unread when another page embeds it.
  if (tabId === undefined || frameId === undefined || isBlocked(sender?.url)) {
    port.disconnect();
    return;
  }
  const grant = sessions.get(tabId);
  if (!grant || (sender?.documentLifecycle !== undefined && sender.documentLifecycle !== "active")) { port.disconnect(); return; }
  const documentId = sender?.documentId ?? null;
  const connection: AgentConnection = {
    port,
    tabId,
    frameId,
    documentId,
    url: "about:blank",
    title: "",
    epoch: grant.epoch,
    ready: false,
    framePosition: [],
  };
  // Only the current document for a frame may remain an execution target.
  for (const [oldKey, old] of agentConnections) {
    if (old.tabId === tabId && old.frameId === frameId && old.documentId !== documentId) {
      old.port.disconnect();
      agentConnections.delete(oldKey);
    }
  }
  const key = connectionKey(tabId, frameId, documentId);
  const previous = agentConnections.get(key);
  previous?.port.disconnect();
  agentConnections.set(key, connection);
  port.onMessage.addListener((message: unknown) => {
    if (!isRecord(message)) return;
    if (message.type === "ready") {
      const ready = message as unknown as AgentReadyMessage;
      if (ready.agentVersion !== 6) {
        outdated = true;
        port.disconnect();
        for (const waiter of agentWaiters.splice(0)) { clearTimeout(waiter.timer); waiter.resolve([]); }
        return;
      }
      connection.url = typeof ready.url === "string" ? ready.url : "about:blank";
      connection.title = typeof ready.title === "string" ? ready.title : "";
      connection.framePosition = Array.isArray(ready.framePosition) ? ready.framePosition.map(Number) : [];
      connection.ready = true;
      notifyAgentWaiters();
      return;
    }
    if (message.type !== "response" || typeof message.id !== "string") return;
    const pending = pendingAgentRequests.get(message.id);
    if (!pending || pending.connection !== connection) return;
    pendingAgentRequests.delete(message.id);
    clearTimeout(pending.timer);
    const response = message as unknown as AgentResponse;
    if (response.ok) pending.resolve(response.payload);
    else pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code,
      ...(response.error.stage === undefined ? {} : { stage: response.error.stage }),
      ...(response.error.inputMayHaveBeenDispatched === undefined ? {} : { inputMayHaveBeenDispatched: response.error.inputMayHaveBeenDispatched }),
    }));
  });
  port.onDisconnect.addListener(() => {
    const current = agentConnections.get(key)?.port === port;
    if (current) agentConnections.delete(key);
    if (current && frameId === 0) documentReplaced(tabId);
    for (const [id, pending] of pendingAgentRequests) {
      if (pending.connection === connection) {
        clearTimeout(pending.timer);
        pending.reject(new Error("page agent disconnected"));
        pendingAgentRequests.delete(id);
      }
    }
  });
});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") }).catch(() => undefined);
});

// Nothing else wakes this worker when Chrome opens, and an editor may already be waiting.
chrome.runtime.onStartup.addListener(() => { void connectToBroker(); });

chrome.action.onClicked.addListener((tab) => {
  // Compatibility with an older manifest: enabling twice is no longer a toggle.
  if (tab.id !== undefined) void enableSession(tab.id).catch(() => undefined);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void inputRunner.cancelTab(tabId, "TAB_CLOSED").catch(() => undefined);
  closeAgentsForTab(tabId);
  lastClick.delete(tabId);
  computer.forget(tabId);
  documentVersions.delete(tabId);
  navigatingTabs.delete(tabId);
  lastDetaches.delete(tabId);
  void forgetAgentTab(tabId).catch(() => undefined);
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  // Chrome drops a tab's own icon on every navigation.
  if (change.status !== undefined || change.url !== undefined) void refreshIcon(tabId).catch(() => undefined);
  if (change.url !== undefined) debugCapture.setSite(tabId, siteOf(change.url));
  if (change.status === "complete") navigatingTabs.delete(tabId);
});

/**
 * Chrome also reports "loading" when an app only changes its address, as Google Docs
 * does on every heading, so that is not used as a signal. The page going away is:
 * its agent's port closes, or the debugger reports that its scripts were cleared.
 */
function documentReplaced(tabId: number): void {
  if (!sessions.get(tabId)) return;
  documentVersions.set(tabId, (documentVersions.get(tabId) ?? 0) + 1);
  navigatingTabs.add(tabId);
  void inputRunner.cancelTab(tabId, "DOCUMENT_CHANGED").catch(() => undefined);
  closeAgentsForTab(tabId);
  if (debuggerController?.isAttached(tabId)) {
    if (debugCapture.isActive(tabId)) debuggerController.resetInputContext(tabId);
    else void debuggerController.invalidateInputContext(tabId).catch(() => undefined);
  }
  // A page restored by Back is complete at once, before this runs.
  void chrome.tabs.get(tabId).then((tab) => { if (tab.status === "complete") navigatingTabs.delete(tabId); }).catch(() => { navigatingTabs.delete(tabId); });
}

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (!isRecord(message) || message.type !== "session-control") return;
  if (sender.id !== chrome.runtime.id || !["session.html", "options.html", "welcome.html"].some((page) => sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL(page))) {
    respond({ ok: false, error: "Only the Gods Hand popup and settings can do this" });
    return;
  }
  const context = new RequestContext(Date.now() + 10_000);
  const action = message.action;
  const tabId = message.tabId;
  void (async () => {
    if (action === "overview") return overview(typeof tabId === "number" ? tabId : undefined);
    if (action === "list") return listTabs(context);
    if (action === "status") return sessionStatus(typeof tabId === "number" ? tabId : undefined, context);
    if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId <= 0) throw new Error("A valid tab ID is required");
    if (action === "enable") { await enableSession(tabId, context); await sessions.select(tabId); }
    else if (action === "disable") await stage(context, "session.disable", () => sessions.disable(tabId));
    else if (action === "select") await stage(context, "session.select", () => sessions.select(tabId));
    else throw new Error("Invalid session action");
    return sessionStatus(tabId, context);
  })().then((result) => respond({ ok: true, ...result }))
    .catch((error: unknown) => respond({ ok: false, error: errorMessage(error), errorCode: errorCode(error), stage: requestStage(error) }))
    .finally(() => context.close());
  return true;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") void syncRecorders().catch(() => undefined);
  if (area !== "local" || !["autoLocalhost", "access", "on", "blockedSites", "ownSites"].some((key) => key in changes)) return;
  void loadAccess().then(() => {
    // Off means now: stop what is running instead of letting it finish.
    if (access.mode === "all" && !access.on) cancelConnectedInput("SWITCHED_OFF");
    return sessions.recheck();
  }).then(() => refreshAllIcons()).catch(() => undefined);
});

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === "config-updated"
  ) {
    authBlocked = false;
    closeBridgeSocket("configuration changed");
    void connectToBroker();
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "toggle-tab" || tab?.id === undefined) return;
  const tabId = tab.id;
  void (async () => {
    if ((await loadAccess()).mode === "all") { await chrome.storage.local.set({ on: !access.on }); return; }
    if (await tabAccess(tab) === "off") { await enableSession(tabId); await sessions.select(tabId); }
    else await sessions.disable(tabId);
  })().catch(() => undefined);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "gods-hand-reconnect") return;
  void connectToBroker();
  void reloadIfUpdated(() => activeRequests.size === 0 && Date.now() - lastRequestAt > 10_000).catch(() => undefined);
});
void reloadIfUpdated(() => activeRequests.size === 0).catch(() => undefined);

listenToRecorders((tabId) => sessions.get(tabId) !== undefined);
void syncRecorders().catch(() => undefined);
void sessions.initialise().then(() => refreshAllIcons()).catch(() => undefined);
void chrome.alarms.create("gods-hand-reconnect", { periodInMinutes: 0.5 });
void connectToBroker();
