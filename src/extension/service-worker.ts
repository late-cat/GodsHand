import {
  createErrorResponse,
  createRequest,
  createSuccessResponse,
  encodeBridgeMessage,
  parseBridgeMessage,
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
import { TabGate } from "./tab-gate.js";
import { OperationDeadline } from "../deadline.js";
import { RequestContext, requestStage } from "./request-context.js";
import { inspectCode } from "./inspect.js";
import { ComputerTool } from "./computer.js";
import { showAccess, type TabAccess } from "./icon.js";
import { DebugCapture } from "./debug-capture.js";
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

const agentConnections = new Map<string, AgentConnection>();
const pendingAgentRequests = new Map<string, PendingAgentRequest>();
const agentWaiters: AgentWaiter[] = [];
const lastDetaches = new Map<number, { reason: string; controllerInitiated: boolean; at: string }>();
const documentVersions = new Map<number, number>();
const navigatingTabs = new Set<number>();
const activeRequests = new Map<RequestContext, WebSocket>();
const actionJournal = new ActionJournal();
const sessions = new TabSessionManager({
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
        if (state !== "completed") throw Object.assign(new Error(`Playing stopped early (${state})`), { code: "PLAY_INTERRUPTED", inputMayHaveBeenDispatched: true });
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
  openedTabs: (tabId) => adoptOpenedTabs(tabId),
  focused: async (tabId, context) => await scheduleAgentRequest(await currentAgent(tabId, 0, context), "focus_info", {}, context) as { kind: string; name: string },
  screenshotsAllowed: async () => (await readSettings()).screenshotsEnabled,
});

/** True only if a request sent now would be allowed, so the icon never overpromises. */
async function tabAccess(tab: chrome.tabs.Tab): Promise<TabAccess> {
  if (tab.id === undefined || !/^https?:/.test(tab.url ?? "")) return "off";
  await sessions.initialise();
  const allowed = sessions.get(tab.id) !== undefined || (isLocalUrl(tab.url) && await autoLocalhost() && !await sessions.blockedByUser(tab.id));
  return !allowed ? "off" : authenticated ? "ready" : "waiting";
}

async function refreshIcon(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (tab) await showAccess(await tabAccess(tab), tabId);
}

async function refreshAllIcons(): Promise<void> {
  await showAccess("off");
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

async function attachAuthorizedInput(tabId: number, context?: RequestContext): Promise<void> {
  await resolveSessionTab(tabId, context);
  if (navigatingTabs.has(tabId)) throw Object.assign(new Error("Wait for the target document to finish navigation"), { code: "TAB_NAVIGATING", stage: "input.tab", inputMayHaveBeenDispatched: false });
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
  if (tab.discarded || tab.frozen || navigatingTabs.has(tabId)) throw Object.assign(new Error("Resume the target tab and wait for navigation to finish"), { code: "TAB_SUSPENDED", stage: "input.tab", inputMayHaveBeenDispatched: false });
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
  try {
    return await stage(context, "agent.inject", () => chrome.scripting.executeScript({
      target: frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] },
      files: ["page-agent.js"],
    }));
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
  if (connections.length === 0) throw new Error("NO_PAGE_AGENT");
  const results = await Promise.allSettled(connections.map(async (connection) => {
    const result = await scheduleAgentRequest(connection, method, payload, context);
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
    debugCapture.handle(tabId, method, params);
    if (method === "Runtime.executionContextsCleared" && !findAgent(tabId, 0)) documentReplaced(tabId);
  }, onDetach: ({ tabId, reason, controllerInitiated }) => {
    debugCapture.stop(tabId);
    if (lastDetaches.size >= 100 && !lastDetaches.has(tabId)) lastDetaches.delete(lastDetaches.keys().next().value!);
    lastDetaches.set(tabId, { reason: ["target_closed", "canceled_by_user"].includes(reason) ? reason : "other", controllerInitiated, at: new Date().toISOString() });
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
    agentVersion: 5,
    inputBusy: tabId !== null && inputRunner.isTabBusy(tabId),
  };
}

async function listTabs(context?: RequestContext): Promise<Record<string, unknown>> {
  const listing = await stage(context, "session.list", () => sessions.list());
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

/** Gives a request a usable tab when the user has not chosen one by hand. */
async function prepareTarget(requestedTabId: number | undefined): Promise<void> {
  await sessions.initialise();
  if (sessions.get(requestedTabId) || !await autoLocalhost()) return;
  if (requestedTabId !== undefined) { await allowLocalTab(await chrome.tabs.get(requestedTabId).catch(() => undefined)); return; }
  for (const tab of await localTabs()) if (await allowLocalTab(tab)) return;
}

/** "The website tab" means the one the user is looking at, then the selected one. */
async function debugTarget(requestedTabId: number | undefined, context: RequestContext): Promise<number> {
  if (requestedTabId === undefined) {
    const [viewed] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (viewed?.id !== undefined && (sessions.get(viewed.id) || (await autoLocalhost() && await allowLocalTab(viewed)))) {
      await sessions.select(viewed.id);
      return resolveSessionTab(viewed.id, context);
    }
  }
  return resolveSessionTab(requestedTabId, context);
}

async function debugRead(payload: Phase5Payloads["debug_read"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  const tab = await chrome.tabs.get(tabId);
  const firstRead = !debugCapture.isActive(tabId);
  try {
    await getDebuggerController().attach(tabId, inputOptions(context));
    await debugCapture.start(tabId);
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
    page = await scheduleAgentRequest(await currentAgent(tabId, 0, context), "page_problems", {}, context);
  } catch (error) {
    page = { unavailable: errorMessage(error) };
  }
  const current = await chrome.tabs.get(tabId).catch(() => tab);
  const wanted = new Set(payload.include ?? []);
  const facts = wanted.has("storage") || wanted.has("performance")
    ? await currentAgent(tabId, 0, context).then((agent) => scheduleAgentRequest(agent, "page_facts", {}, context)).catch(() => ({} as Record<string, unknown>)) : {};
  return {
    tab: { tabId, title: (current.title ?? "").slice(0, 200), url: redactUrl(current.url ?? ""), status: current.status, userIsViewing: current.active },
    ...debugCapture.read(tabId, payload),
    ...(newIssue === undefined ? {} : { newIssueWhileWaiting: newIssue }),
    page,
    ...(wanted.has("requests") ? { requests: debugCapture.requests(tabId) } : {}),
    ...(wanted.has("storage") ? { storage: facts.storage } : {}),
    ...(wanted.has("performance") ? { performance: facts.performance } : {}),
    ...(firstRead ? { note: "Watching started now. Earlier console errors are included, but earlier failed requests lack status details and response bodies until they happen again." } : {}),
    untrustedContent: true,
  };
}

async function settleNavigation(tabId: number, context: RequestContext, begin: () => Promise<unknown>): Promise<void> {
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
    const watch = setInterval(() => { if (debugCapture.dialog(tabId)) finish(); }, 200);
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
  if (sessions.get(tabId)?.scope !== "tab" && !isLocalUrl(target.href)) {
    throw Object.assign(new Error("This localhost tab was switched on automatically, so it can only open local pages. Ask the user to click the GodsHand icon on it and switch it on to go further"), { code: "ORIGIN_NOT_ALLOWED" });
  }
  await settleNavigation(tabId, context, () => chrome.tabs.update(tabId, { url: target.href }));
}

interface PageNode { ref: string; name: string; role: string; actions: string[] }

/** Refs from child frames carry their frame, so a single string identifies a control. */
function splitRef(value: string): { frameId: number; ref: string } {
  const match = /^f(\d+)\/(.+)$/.exec(value);
  return match ? { frameId: Number(match[1]), ref: match[2]! } : { frameId: 0, ref: value };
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
  candidates.sort((a, b) => rank(a) - rank(b));
  const [best, next] = candidates;
  if (!best) throw Object.assign(new Error(`Nothing named "${request.target}" can be used with ${request.action}. Take a screenshot and use a coordinate`), { code: "TARGET_NOT_FOUND", inputMayHaveBeenDispatched: false });
  if (next && rank(next) === rank(best)) {
    const same = candidates.filter((candidate) => rank(candidate) === rank(best)).slice(0, 5);
    throw Object.assign(new Error(`${same.length} matches; use one ref: ${same.map(({ frameId, node }) => `${frameId ? `f${frameId}/` : ""}${node.ref} (${node.role} ${node.name.slice(0, 30)})`).join(", ")}`), { code: "AMBIGUOUS_TARGET", inputMayHaveBeenDispatched: false });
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

async function locateTarget(tabId: number, request: Phase5Payloads["computer"], kind: "click" | "fill", context: RequestContext): Promise<{ x: number; y: number; name: string }> {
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

const openedBy = new Map<number, number[]>();
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined && tab.openerTabId !== undefined && tabGate.isBusy(tab.openerTabId)) openedBy.set(tab.openerTabId, [...openedBy.get(tab.openerTabId) ?? [], tab.id]);
});

/** A link the agent clicked may open a tab; without access to it the task would stop there. */
async function adoptOpenedTabs(tabId: number): Promise<number[]> {
  const opened = openedBy.get(tabId) ?? [];
  openedBy.delete(tabId);
  const scope = sessions.get(tabId)?.scope;
  const usable: number[] = [];
  for (const id of opened) {
    let tab = await chrome.tabs.get(id).catch(() => undefined);
    for (let attempt = 0; attempt < 20 && tab && !/^https?:/.test(tab.url ?? ""); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      tab = await chrome.tabs.get(id).catch(() => undefined);
    }
    if (!tab || !scope || !/^https?:/.test(tab.url ?? "") || (scope === "local" && !isLocalUrl(tab.url))) continue;
    await sessions.enable(id, scope);
    await sessions.select(id);
    usable.push(id);
  }
  if (usable[0] !== undefined) {
    await getDebuggerController().attach(usable[0]);
    await debugCapture.start(usable[0]);
  }
  return usable;
}

async function inspectPage(payload: Phase5Payloads["page_inspect"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  await getDebuggerController().attach(tabId, inputOptions(context));
  await debugCapture.start(tabId);
  const { agent, node } = await resolveTarget(tabId, { action: "left_click", target: payload.target, ref: payload.ref }, "click", context);
  const { point, worksAlone, ...facts } = await scheduleAgentRequest(agent, "element_inspect", { ref: node.ref }, context) as { point: { x: number; y: number }; worksAlone: boolean };
  const query = (method: string, params?: Record<string, unknown>): Promise<unknown> => getDebuggerController().query(tabId, method, params, inputOptions(context));
  let code: Record<string, unknown>;
  try {
    // Script addresses are only reported while this domain is on, and it slows the page, so it is brief.
    await query("Debugger.enable");
    code = agent.frameId === 0 ? await inspectCode(query, point, (id) => debugCapture.scriptUrl(tabId, id), worksAlone) : { unavailable: "The element is inside an embedded frame" };
  } catch (error) {
    code = { unavailable: errorMessage(error) };
  } finally {
    await query("Debugger.disable").catch(() => undefined);
  }
  return { tabId, name: node.name, ...facts, code, untrustedContent: true };
}

async function readPage(payload: Phase5Payloads["read_page"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(payload.tabId, context);
  const limit = payload.limit ?? 100;
  const frames = await collectFromAgents(tabId, undefined, "observe", { limit, includeOffscreen: true, includeValues: true, ...(payload.query === undefined ? {} : { query: payload.query }) }, context);
  await computer.recall();
  const scale = computer.scale(tabId);
  const controls = frames.flatMap(({ frame, snapshot }) => snapshot.nodes.map((node) => {
    const flags = [!node.state.enabled && "disabled", node.state.checked && "checked", node.state.selected && "selected", node.state.expanded && "expanded", node.state.focused && "focused", !node.state.visible && "offscreen"].filter(Boolean);
    const at = node.rect && frame.frameId === 0 && node.state.visible ? ` @${Math.round((node.rect.x + node.rect.width / 2) * scale)},${Math.round((node.rect.y + node.rect.height / 2) * scale)}` : "";
    return `${frame.frameId ? `f${frame.frameId}/` : ""}${node.ref} ${node.role} ${JSON.stringify(node.name.slice(0, 100))}${node.value ? ` = ${JSON.stringify(node.value.slice(0, 100))}` : ""}${flags.length ? ` [${flags.join(",")}]` : ""}${at}`;
  })).slice(0, limit);
  const main = frames.find(({ frame }) => frame.frameId === 0) ?? frames[0]!;
  const text = payload.text === false || payload.query !== undefined ? undefined
    : String((await scheduleAgentRequest(await currentAgent(tabId, 0, context), "page_text", {}, context)).text ?? "");
  return {
    tabId, title: main.snapshot.title, url: redactUrl(main.snapshot.url),
    controls: controls.join("\n"),
    ...(frames.some(({ snapshot }) => snapshot.omittedNodeCount > 0) ? { more: "Some controls are not listed; narrow with query" } : {}),
    ...(text === undefined ? {} : { text: text.length > 4_000 ? `${text.slice(0, 4_000)}…` : text }),
    untrustedContent: true,
  };
}

const agentTabs = new Set<number>();

async function openTab(payload: Phase5Payloads["computer"], context: RequestContext): Promise<Record<string, unknown>> {
  const opener = await resolveSessionTab(undefined, context);
  const scope = sessions.get(opener)?.scope ?? "local";
  if (!/^https?:\/\//i.test(payload.url ?? "")) throw Object.assign(new Error("open_tab needs a full http or https url"), { code: "INVALID_INPUT" });
  if (scope !== "tab" && !isLocalUrl(payload.url)) throw Object.assign(new Error("Only local pages can be opened until the user switches this tab on with the GodsHand icon"), { code: "ORIGIN_NOT_ALLOWED" });
  let opened: number | undefined;
  const tab = await chrome.tabs.create({ url: payload.url!, openerTabId: opener });
  opened = tab.id!;
  agentTabs.add(opened);
  await settleNavigation(opened, context, async () => undefined);
  await sessions.enable(opened, scope);
  await sessions.select(opened);
  // The request stays tied to the tab it started from, so the new tab gets its own budget.
  const next = new RequestContext(context.deadline.deadlineAt, context.traceId);
  try { return { ...await computer.run(opened, { action: "screenshot" }, next), action: "open_tab", note: "This is now the selected tab" }; }
  finally { next.close(); }
}

async function closeTab(payload: Phase5Payloads["computer"], context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId, context);
  if (!agentTabs.has(tabId)) throw Object.assign(new Error("Only tabs opened with open_tab can be closed; the user opened this one"), { code: "NOT_ALLOWED" });
  const opener = (await chrome.tabs.get(tabId)).openerTabId;
  await chrome.tabs.remove(tabId);
  agentTabs.delete(tabId);
  if (opener !== undefined && sessions.get(opener)) await sessions.select(opener);
  return { status: "ok", action: "close_tab", selectedTabId: sessions.selectedTabId };
}

async function runComputer(payload: Phase5Payloads["computer"], context: RequestContext): Promise<Record<string, unknown>> {
  // With no tab open yet, navigating to a local page opens one.
  if (payload.action === "navigate" && payload.tabId === undefined && !sessions.get() && isLocalUrl(payload.url) && await autoLocalhost()) {
    const tab = await chrome.tabs.create({ url: payload.url! });
    await settleNavigation(tab.id!, context, async () => undefined);
    await sessions.enable(tab.id!, "local");
    await sessions.select(tab.id!);
    return computer.run(tab.id!, { action: "screenshot" }, context);
  }
  if (payload.action === "open_tab") return openTab(payload, context);
  if (payload.action === "close_tab") return closeTab(payload, context);
  const tabId = payload.action === "screenshot" ? await debugTarget(payload.tabId, context) : await resolveSessionTab(payload.tabId, context);
  return computer.run(tabId, payload, context);
}

async function reloadPage(requestedTabId: number | undefined, context: RequestContext): Promise<Record<string, unknown>> {
  const tabId = await debugTarget(requestedTabId, context);
  await getDebuggerController().attach(tabId, inputOptions(context));
  await debugCapture.start(tabId);
  const since = debugCapture.cursor;
  await stage(context, "page.reload", () => new Promise<void>((resolve, reject) => {
    const done = (updated: number, change: { status?: string }): void => {
      if (updated !== tabId || change.status !== "complete") return;
      chrome.tabs.onUpdated.removeListener(done);
      resolve();
    };
    chrome.tabs.onUpdated.addListener(done);
    context.signal.addEventListener("abort", () => { chrome.tabs.onUpdated.removeListener(done); reject(new Error("Reload did not finish")); }, { once: true });
    chrome.tabs.reload(tabId).catch(reject);
  }));
  // Applications keep rendering and fetching after the load event.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  return { status: "reloaded", tabId, since };
}

const PASSIVE_ACTIONS = new Set(["screenshot", "zoom", "wait", "cursor_position"]);
function changesPage(request: BridgeRequest): boolean {
  if (request.method === "computer") return !PASSIVE_ACTIONS.has(request.payload.action);
  return ["page_reload", "act", "scroll", "semantic_drag", "input_sequence_start", "input_key_press", "media_control"].includes(request.method);
}

/** Plain words for the activity list. Typed text is left out because it can be private. */
function describeRequest(request: BridgeRequest): string | undefined {
  switch (request.method) {
    case "debug_read": return request.payload.waitMs ? "Watched for errors" : "Checked for errors";
    case "read_page": return "Read the page";
    case "page_inspect": return `Inspected ${request.payload.target ?? "an element"}`;
    case "page_reload": return "Reloaded the page";
    case "computer": {
      const { action, target, url, notes } = request.payload;
      const name = action.replace(/^left_(?=click)/, "").replaceAll("_", " ");
      return `${name[0]!.toUpperCase()}${name.slice(1)}${target ? ` “${target.slice(0, 60)}”` : url ? ` ${redactUrl(url).slice(0, 80)}` : notes ? ` ${notes.length} notes` : ""}`;
    }
    default: return changesPage(request) ? request.method.replaceAll("_", " ") : undefined;
  }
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
    throw Object.assign(new Error("The user allows looking at pages but not acting on them. They can change this in the GodsHand settings"), { code: "CONTROL_OFF", inputMayHaveBeenDispatched: false });
  }
  if (!["hello", "ping", "computer_access", "action_status", "input_sequence_status", "input_sequence_cancel"].includes(request.method)) {
    const tabId = (request.payload as { tabId?: number }).tabId;
    await stage(context, "session.prepare", () => prepareTarget(tabId));
  }
  switch (request.method) {
    case "debug_read": return debugRead(request.payload, context);
    case "computer": return runComputer(request.payload, context);
    // Read here because the extension's settings page is the one place an agent cannot click.
    case "computer_access": { const { keyboardEnabled, volumeEnabled } = await readSettings(); return { keyboard: keyboardEnabled, volume: volumeEnabled }; }
    case "page_inspect": return inspectPage(request.payload, context);
    case "read_page": return readPage(request.payload, context);
    case "page_reload": return reloadPage(request.payload.tabId, context);
    case "tabs_list": return listTabs(context);
    case "action_status": return context.run("action.status", () => actionJournal.status(request.payload.actionId, request.payload.tabId));
    case "target_select":
      await context.run("session.select", () => sessions.select(request.payload.tabId));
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
  void handleBridgeRequest(message, context)
    .then((payload) => {
      recordActivity(message, context.tabId, false);
      sendBridge(createSuccessResponse(message, payload, context.observability()), source);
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
        capabilities: ["phase1.ping", "phase2.observe", "phase3.act", "phase4.frames", "phase4.shadow-dom", "control.deadlines", "control.tabs", "control.input-sequence", "debug.read"],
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
  const tab = tabId === undefined ? undefined : await chrome.tabs.get(tabId).catch(() => undefined);
  const { tabs, selectedTabId } = await sessions.list();
  return {
    connected: authenticated,
    current: tab ? { tabId, title: tab.title, url: tab.url, webPage: /^https?:/.test(tab.url ?? ""), access: await tabAccess(tab), automatic: isLocalUrl(tab.url) && sessions.get(tabId)?.scope !== "tab" } : null,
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
  if (tabId === undefined || frameId === undefined) {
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
      if (ready.agentVersion !== 5) { port.disconnect(); return; }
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

chrome.action.onClicked.addListener((tab) => {
  // Compatibility with an older manifest: enabling twice is no longer a toggle.
  if (tab.id !== undefined) void enableSession(tab.id).catch(() => undefined);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void inputRunner.cancelTab(tabId, "TAB_CLOSED").catch(() => undefined);
  closeAgentsForTab(tabId);
  computer.forget(tabId);
  documentVersions.delete(tabId);
  navigatingTabs.delete(tabId);
  lastDetaches.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  // Chrome drops a tab's own icon on every navigation.
  if (change.status !== undefined || change.url !== undefined) void refreshIcon(tabId).catch(() => undefined);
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
  if (sender.id !== chrome.runtime.id || !["session.html", "options.html"].some((page) => sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL(page))) {
    respond({ ok: false, error: "Only the GodsHand popup and settings can do this" });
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
  if (area === "local" && "autoLocalhost" in changes) void refreshAllIcons().catch(() => undefined);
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
    if (await tabAccess(tab) === "off") { await enableSession(tabId); await sessions.select(tabId); }
    else await sessions.disable(tabId);
  })().catch(() => undefined);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "gods-hand-reconnect") void connectToBroker();
});

void sessions.initialise().then(() => refreshAllIcons()).catch(() => undefined);
void chrome.alarms.create("gods-hand-reconnect", { periodInMinutes: 0.5 });
void connectToBroker();
