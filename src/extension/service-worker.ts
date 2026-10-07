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
import { Phase5Engine, type Phase5Agent } from "./phase5.js";
import type { VisualCaptureRequest, VisualClickRequest, NativeCallRequest, NativeToolsRequest, BatchReadRequest } from "../phase5/types.js";
import { OperationDeadline } from "../deadline.js";
import { RequestContext, requestStage } from "./request-context.js";
import { TabSessionManager } from "./session-manager.js";
import { InputSequenceRunner, type InputContext } from "./input-runner.js";
import type { KeyPressRequest } from "../input/events.js";
import { ActionJournal } from "./action-journal.js";
import type { Phase5Payloads } from "../phase5/schemas.js";

const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:8765/bridge";
const MIN_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const AGENT_CONNECTION_TIMEOUT_MS = 10_000;

interface ExtensionSettings {
  bridgeUrl: string;
}

interface AgentConnection {
  port: chrome.runtime.Port;
  tabId: number;
  frameId: number;
  documentId: string | null;
  url: string;
  title: string;
  epoch: string;
  ready: boolean;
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
  onRevoke: (session, reason) => {
    phase5.revoke(session.tabId);
    void inputRunner.cancelTab(session.tabId, reason).catch(() => undefined);
    closeAgentsForTab(session.tabId);
    // Slow physical cleanup must not hold the registry's transition lock or
    // block unrelated tabs. The grant is already removed synchronously.
    void detachManaged(session.tabId);
  },
});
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
const phase5 = new Phase5Engine({
  resolveTab: async (requested, context) => {
    const tabId = await resolveSessionTab(requested, context);
    const tab = await stage(context, "tab.state", () => chrome.tabs.get(tabId));
    if (!tab.url || !/^https?:\/\//.test(tab.url) || originFromUrl(tab.url) !== sessions.get(tabId)?.origin) {
      throw Object.assign(new Error("Authorize the current web origin using the God's Hand toolbar icon"), { code: "SESSION_NOT_AUTHORIZED" });
    }
    if (tab.discarded || tab.frozen) throw Object.assign(new Error("Resume this suspended tab manually before using Phase 5"), { code: "TAB_SUSPENDED" });
    return tabId;
  },
  agent: (tabId, frameId, context) => currentAgent(tabId, frameId, context),
  call: (agent: Phase5Agent, method, payload, context) => {
    assertAgent(agent as AgentConnection, context);
    return scheduleAgentRequest(agent as AgentConnection, method, payload, context);
  },
  attach: (tabId, context) => getDebuggerController().attach(tabId, inputOptions(context)),
  capture: (tabId, probe, context) => getDebuggerController().captureViewport(tabId, probe, inputOptions(context)),
  click: (tabId, point, guard, context) => getDebuggerController().click(tabId, {
    ...point, complete: true, coordinateSpace: "top-viewport-css-px", framePath: [], frameId: 0,
  }, guard, inputOptions(context)),
  mouseMove: async (tabId, x, y, context) => {
    await attachAuthorizedInput(tabId, context);
    await getDebuggerController().mouseMove(tabId, x, y, inputOptions(context));
  },
  scrollWheel: async (tabId, x, y, deltaX, deltaY, context) => {
    await attachAuthorizedInput(tabId, context);
    await getDebuggerController().scrollWheel(tabId, x, y, deltaX, deltaY, inputOptions(context));
  },
  observe: (payload, context) => observePage(payload as ObserveRequest, context),
  find: (payload, context) => findPage(payload as unknown as FindRequest, context),
  authorization: (tabId) => sessions.get(tabId)?.epoch ?? null,
  inputBusy: (tabId) => inputRunner.isTabBusy(tabId),
});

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

async function readSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.local.get({ bridgeUrl: DEFAULT_BRIDGE_URL });
  return {
    bridgeUrl: typeof stored.bridgeUrl === "string" ? stored.bridgeUrl : DEFAULT_BRIDGE_URL,
  };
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
  return phase5.semanticMutation(tabId, async () => {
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
  return phase5.semanticMutation(tabId, async () => {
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
  return phase5.semanticMutation(tabId, async () => {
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
  debuggerController ??= new DebuggerController({ onDetach: ({ tabId, reason, controllerInitiated }) => {
    if (lastDetaches.size >= 100 && !lastDetaches.has(tabId)) lastDetaches.delete(lastDetaches.keys().next().value!);
    lastDetaches.set(tabId, { reason: ["target_closed", "canceled_by_user"].includes(reason) ? reason : "other", controllerInitiated, at: new Date().toISOString() });
    if (!controllerInitiated && sessions.get(tabId)) void sessions.disable(tabId, "DEBUGGER_DETACHED").catch(() => undefined);
  } });
  return debuggerController;
}

async function sessionStatus(requestedTabId?: number, context?: RequestContext): Promise<Record<string, unknown>> {
  const status = await stage(context, "session.status", () => sessions.status(requestedTabId));
  const features = await stage(context, "session.features", () => chrome.storage.local.get({ visualCaptureEnabled: false, visualClickEnabled: false, pageNativeEnabled: false }));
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
    agentVersion: 3,
    inputBusy: tabId !== null && inputRunner.isTabBusy(tabId),
    phase5: {
      visualCaptureEnabled: features.visualCaptureEnabled === true,
      visualClickEnabled: features.visualClickEnabled === true,
      pageNativeEnabled: features.pageNativeEnabled === true,
      visionDefault: false,
    },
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
  return phase5.semanticMutation(tabId, async () => {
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
  return phase5.semanticMutation(tabId, async () => {
    const connection = await currentAgent(tabId, payload.frameId ?? 0, context);
    const result = await scheduleAgentRequest(connection, "media_control", {
      control: payload.control,
      ...(payload.volume === undefined ? {} : { volume: payload.volume }),
    }, context);
    return { tabId, frameId: connection.frameId, ...result };
  });
}

async function handleBridgeRequest(request: BridgeRequest, context: RequestContext): Promise<Record<string, unknown>> {
  context.check("request.dispatch");
  switch (request.method) {
    case "tabs_list": return listTabs(context);
    case "action_status": return context.run("action.status", () => actionJournal.status(request.payload.actionId, request.payload.tabId));
    case "target_select":
      await context.run("session.select", () => sessions.select(request.payload.tabId));
      return sessionStatus(request.payload.tabId, context);
    case "input_sequence_start": {
      const tabId = await resolveSessionTab(request.payload.tabId, context);
      return phase5.submitInput(tabId, async () => {
        await resolveInputContext(tabId, context);
        return inputRunner.start({ ...request.payload, tabId }, { deadline: context.deadline, signal: context.signal });
      });
    }
    case "input_sequence_status": return context.run("input.status", () => inputRunner.status(request.payload.sequenceId, request.payload.tabId));
    case "input_sequence_cancel": return context.run("input.cancel", () => inputRunner.cancel(request.payload.sequenceId, request.payload.tabId));
    case "input_key_press": return keyPress(request.payload, context);
    case "media_state": return mediaState(request.payload, context);
    case "media_control": return mediaControl(request.payload, context);
    case "visual_regions": return phase5.regions(request.payload.tabId, context);
    case "visual_capture": return phase5.capture(request.payload as VisualCaptureRequest, context);
    case "visual_click": return phase5.click(request.payload as VisualClickRequest, context);
    case "visual_mouse_move": return phase5.visualMouseMove(request.payload, context);
    case "visual_mouse_wheel": return phase5.visualMouseWheel(request.payload, context);
    case "native_tools": return phase5.nativeTools(request.payload as NativeToolsRequest, context);
    case "native_call": return phase5.nativeCall(request.payload as NativeCallRequest, context);
    case "native_result":
      // Receipt inspection must remain possible after detach/revocation. It
      // neither grants access nor executes input into the revoked tab.
      return phase5.reviews.result(request.payload.receiptId);
    case "batch_read": return phase5.batch(request.payload as BatchReadRequest, context);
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
    .then((payload) => sendBridge(createSuccessResponse(message, payload, context.observability()), source))
    .catch((error: unknown) => {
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
        capabilities: ["phase1.ping", "phase2.observe", "phase3.act", "phase4.frames", "phase4.shadow-dom", "phase5.visual", "phase5.webmcp", "phase5.batch-read", "control.deadlines", "control.tabs", "control.input-sequence"],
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
      if (ready.agentVersion !== 3) { port.disconnect(); return; }
      connection.url = typeof ready.url === "string" ? ready.url : "about:blank";
      connection.title = typeof ready.title === "string" ? ready.title : "";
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
    if (agentConnections.get(key)?.port === port) agentConnections.delete(key);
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
  phase5.invalidateVisual(tabId);
  void inputRunner.cancelTab(tabId, "TAB_CLOSED").catch(() => undefined);
  closeAgentsForTab(tabId);
  documentVersions.delete(tabId);
  navigatingTabs.delete(tabId);
  lastDetaches.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "complete") navigatingTabs.delete(tabId);
  if (sessions.get(tabId) && change.status === "loading") {
    documentVersions.set(tabId, (documentVersions.get(tabId) ?? 0) + 1);
    navigatingTabs.add(tabId);
    phase5.invalidateVisual(tabId);
    void inputRunner.cancelTab(tabId, "DOCUMENT_CHANGED").catch(() => undefined);
    closeAgentsForTab(tabId);
    if (debuggerController?.isAttached(tabId)) {
      void debuggerController.invalidateInputContext(tabId).catch(() => undefined);
    }
    return;
  }
  // YouTube and other SPAs can update the URL without replacing the document.
  // Invalidate capture-bound visual targets, but keep the page agent and native
  // input context alive until Chrome reports a real loading transition.
  if (sessions.get(tabId) && change.url) {
    phase5.invalidateVisual(tabId);
  }
});

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (!isRecord(message) || message.type !== "session-control") return;
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("session.html")) {
    respond({ ok: false, error: "Session popup required" });
    return;
  }
  const context = new RequestContext(Date.now() + 10_000);
  const action = message.action;
  const tabId = message.tabId;
  void (async () => {
    if (action === "list") return listTabs(context);
    if (action === "status") return sessionStatus(typeof tabId === "number" ? tabId : undefined, context);
    if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId <= 0) throw new Error("A valid tab ID is required");
    if (action === "enable") await enableSession(tabId, context);
    else if (action === "disable") await stage(context, "session.disable", () => sessions.disable(tabId));
    else if (action === "select") await stage(context, "session.select", () => sessions.select(tabId));
    else throw new Error("Invalid session action");
    return sessionStatus(tabId, context);
  })().then((result) => respond({ ok: true, ...result }))
    .catch((error: unknown) => respond({ ok: false, error: errorMessage(error), errorCode: errorCode(error), stage: requestStage(error) }))
    .finally(() => context.close());
  return true;
});

// Approvals are accepted only from our packaged review page, not content scripts
// or website tool results. No externally_connectable permission is declared.
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (!isRecord(message) || message.type !== "phase5-review") return;
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("review.html")) {
    respond({ ok: false, error: "Review page required" });
    return;
  }
  try {
    if (message.action === "list") respond({ ok: true, reviews: phase5.reviews.listForUi() });
    else if (typeof message.id === "string" && ["approve", "deny", "share", "discard"].includes(String(message.action))) {
      phase5.reviews.decide(message.id, message.action as "approve" | "deny" | "share" | "discard");
      respond({ ok: true });
    } else respond({ ok: false, error: "Invalid review operation" });
  } catch { respond({ ok: false, error: "This review is no longer available" }); }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && ["visualCaptureEnabled", "visualClickEnabled", "pageNativeEnabled", "bridgeUrl"].some((key) => key in changes)) {
    phase5.revoke();
    if (changes.pageNativeEnabled?.newValue === false) {
      for (const connection of [...agentConnections.values()]) closeAgentsForTab(connection.tabId);
    }
  }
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

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "gods-hand-reconnect") void connectToBroker();
});

void sessions.initialise().catch(() => undefined);
void chrome.alarms.create("gods-hand-reconnect", { periodInMinutes: 0.5 });
void connectToBroker();
