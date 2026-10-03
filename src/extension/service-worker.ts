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
import { AGENT_REQUEST_TIMEOUTS, type AgentRequestTimeoutMethod } from "../timeouts.js";
import { Phase5Engine, type Phase5Agent } from "./phase5.js";
import type { VisualCaptureRequest, VisualClickRequest, NativeCallRequest, NativeToolsRequest, BatchReadRequest } from "../phase5/types.js";

const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:8765/bridge";
const MIN_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const SESSION_KEY = "godsHandSession";
const PERSISTED_SESSION_KEY = "godsHandAuthorizedTab";
const AGENT_CONNECTION_TIMEOUT_MS = 10_000;

interface ExtensionSettings {
  bridgeUrl: string;
  pairingToken: string;
}

interface SessionState {
  enabled: boolean;
  tabId: number | null;
  authorizedAt: string | null;
  origin: string | null;
}

interface PersistedSession {
  enabled: true;
  tabId: number;
  origin: string | null;
  authorizedAt: string;
}

interface AgentConnection {
  port: chrome.runtime.Port;
  tabId: number;
  frameId: number;
  documentId: string | null;
  url: string;
  title: string;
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
let sessionState: SessionState = { enabled: false, tabId: null, authorizedAt: null, origin: null };
let sessionRestorePromise: Promise<void> | null = null;
let debuggerController: DebuggerController | null = null;

const agentConnections = new Map<string, AgentConnection>();
const pendingAgentRequests = new Map<string, PendingAgentRequest>();
const agentWaiters: AgentWaiter[] = [];
const phase5 = new Phase5Engine({
  resolveTab: async (requested) => {
    const tabId = await resolveSessionTab(requested);
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url || !/^https?:\/\//.test(tab.url) || !sessionState.origin || originFromUrl(tab.url) !== sessionState.origin) {
      throw Object.assign(new Error("Authorize the current web origin using the God's Hand toolbar icon"), { code: "SESSION_NOT_AUTHORIZED" });
    }
    if (tab.discarded || tab.frozen) throw Object.assign(new Error("Resume this suspended tab manually before using Phase 5"), { code: "TAB_SUSPENDED" });
    return tabId;
  },
  agent: async (tabId, frameId) => {
    const injected = await ensureAgents(tabId);
    const documentId = injected.find((result) => result.frameId === frameId)?.documentId;
    if (!documentId) throw Object.assign(new Error("Current Chrome document identity is unavailable"), { code: "DOCUMENT_ID_UNAVAILABLE" });
    const matches = await waitForAgents(tabId, frameId, documentId);
    const connection = matches.find((candidate) => candidate.frameId === frameId && candidate.documentId === documentId);
    if (!connection) throw Object.assign(new Error("No authorized page agent for this frame"), { code: "NO_PAGE_AGENT" });
    return connection;
  },
  call: (agent: Phase5Agent, method, payload) => {
    if (!sessionState.enabled || sessionState.tabId !== agent.tabId) throw Object.assign(new Error("Tab session was revoked"), { code: "SESSION_NOT_AUTHORIZED" });
    return scheduleAgentRequest(agent as AgentConnection, method, payload);
  },
  attach: (tabId) => getDebuggerController().attach(tabId),
  capture: (tabId, probe) => getDebuggerController().captureViewport(tabId, probe),
  click: (tabId, point, guard) => getDebuggerController().click(tabId, {
    ...point, complete: true, coordinateSpace: "top-viewport-css-px", framePath: [], frameId: 0,
  }, guard),
  mouseMove: (tabId, x, y) => getDebuggerController().mouseMove(tabId, x, y),
  scrollWheel: (tabId, x, y, deltaX, deltaY) => getDebuggerController().scrollWheel(tabId, x, y, deltaX, deltaY),
  observe: (payload) => observePage(payload as ObserveRequest),
  find: (payload) => findPage(payload as unknown as FindRequest),
  authorization: () => sessionState.authorizedAt,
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
  const stored = await chrome.storage.local.get({ bridgeUrl: DEFAULT_BRIDGE_URL, pairingToken: "" });
  return {
    bridgeUrl: typeof stored.bridgeUrl === "string" ? stored.bridgeUrl : DEFAULT_BRIDGE_URL,
    pairingToken: typeof stored.pairingToken === "string" ? stored.pairingToken : "",
  };
}

async function restoreSession(): Promise<void> {
  if (sessionRestorePromise) return sessionRestorePromise;
  sessionRestorePromise = (async () => {
    try {
      await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => undefined);
      const [sessionStored, localStored] = await Promise.all([
        chrome.storage.session.get({ [SESSION_KEY]: null }),
        chrome.storage.local.get({ [PERSISTED_SESSION_KEY]: null }),
      ]);
      const sessionCandidate = sessionStored[SESSION_KEY];
      const localCandidate = localStored[PERSISTED_SESSION_KEY];
      const candidate = isStoredSession(sessionCandidate) ? sessionCandidate : localCandidate;
      if (!isStoredSession(candidate)) {
        sessionState = { enabled: false, tabId: null, authorizedAt: null, origin: null };
        return;
      }

      let tab: chrome.tabs.Tab;
      try {
        tab = await chrome.tabs.get(candidate.tabId);
      } catch {
        await clearPersistedSession();
        return;
      }
      const currentOrigin = originFromUrl(tab.url);
      if (candidate.origin && currentOrigin && candidate.origin !== currentOrigin) {
        await clearPersistedSession();
        return;
      }
      sessionState = {
        enabled: true,
        tabId: candidate.tabId,
        authorizedAt: candidate.authorizedAt,
        origin: candidate.origin,
      };
    } catch {
      sessionState = { enabled: false, tabId: null, authorizedAt: null, origin: null };
    }
  })();
  try {
    await sessionRestorePromise;
  } finally {
    sessionRestorePromise = null;
  }
}

async function persistSession(): Promise<void> {
  await chrome.storage.session.set({ [SESSION_KEY]: sessionState });
  if (sessionState.enabled && sessionState.tabId !== null && sessionState.authorizedAt) {
    const persisted: PersistedSession = {
      enabled: true,
      tabId: sessionState.tabId,
      origin: sessionState.origin,
      authorizedAt: sessionState.authorizedAt,
    };
    await chrome.storage.local.set({ [PERSISTED_SESSION_KEY]: persisted });
  } else {
    await chrome.storage.local.remove(PERSISTED_SESSION_KEY);
  }
}

function isStoredSession(value: unknown): value is PersistedSession {
  return (
    isRecord(value) &&
    value.enabled === true &&
    typeof value.tabId === "number" &&
    Number.isInteger(value.tabId) &&
    value.tabId > 0 &&
    (value.origin === null || typeof value.origin === "string") &&
    typeof value.authorizedAt === "string"
  );
}

function originFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

async function clearPersistedSession(): Promise<void> {
  const previousTabId = sessionState.tabId;
  phase5.revoke();
  sessionState = { enabled: false, tabId: null, authorizedAt: null, origin: null };
  chrome.action.setBadgeText({ text: "" });
  if (previousTabId !== null) {
    closeAgentsForTab(previousTabId);
    void debuggerController?.detach(previousTabId).catch(() => undefined);
  }
  await Promise.allSettled([
    chrome.storage.session.remove(SESSION_KEY),
    chrome.storage.local.remove(PERSISTED_SESSION_KEY),
  ]);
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

function sendBridge(message: BridgeMessage): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(encodeBridgeMessage(message));
}

function startHeartbeat(): void {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (!authenticated) return;
    sendBridge(createRequest("ping", { nonce: crypto.randomUUID() }));
  }, HEARTBEAT_INTERVAL_MS);
}

function closeBridgeSocket(reason: string): void {
  stopHeartbeat();
  if (socket && socket.readyState !== WebSocket.CLOSED) socket.close(1000, reason);
  socket = null;
  authenticated = false;
  handshakeRequestId = null;
}

function scheduleAgentRequest(
  connection: AgentConnection,
  method: AgentMethod,
  payload: unknown,
): Promise<Record<string, unknown>> {
  const id = crypto.randomUUID();
  const timeoutMs = AGENT_REQUEST_TIMEOUTS[method as AgentRequestTimeoutMethod] ?? 15_000;
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingAgentRequests.delete(id);
      reject(Object.assign(new Error("page agent did not answer in time"), { code: "AGENT_TIMEOUT" }));
    }, timeoutMs);
    pendingAgentRequests.set(id, { connection, resolve, reject, timer });
    try {
      connection.port.postMessage({ type: "request", id, method, payload } satisfies AgentRequest);
    } catch (error) {
      clearTimeout(timer);
      pendingAgentRequests.delete(id);
      reject(error instanceof Error ? error : new Error("unable to contact page agent"));
    }
  });
}

function connectionKey(tabId: number, frameId: number, documentId: string | null): string {
  return `${tabId}:${frameId}:${documentId ?? "unknown"}`;
}

function findAgent(tabId: number, frameId?: number): AgentConnection | undefined {
  for (const connection of agentConnections.values()) {
    if (connection.tabId === tabId && (frameId === undefined || connection.frameId === frameId)) return connection;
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

async function ensureAgents(tabId: number): Promise<chrome.scripting.InjectionResult[]> {
  if (!sessionState.enabled || sessionState.tabId !== tabId) {
    throw new Error("SESSION_NOT_AUTHORIZED");
  }
  try {
    return await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["page-agent.js"],
    });
  } catch (error) {
    throw new Error(`PAGE_INJECTION_FAILED: ${errorMessage(error)}`);
  }
}

async function waitForAgents(tabId: number, frameId?: number, documentId?: string): Promise<AgentConnection[]> {
  const current = [...agentConnections.values()].filter(
    (connection) => connection.tabId === tabId && (frameId === undefined || connection.frameId === frameId) && (documentId === undefined || connection.documentId === documentId),
  );
  if (current.length > 0) return current;

  return new Promise<AgentConnection[]>((resolve) => {
    const waiter: AgentWaiter = {
      tabId,
      ...(frameId === undefined ? {} : { frameId }),
      ...(documentId === undefined ? {} : { documentId }),
      timer: setTimeout(() => {
        const index = agentWaiters.indexOf(waiter);
        if (index >= 0) agentWaiters.splice(index, 1);
        resolve([...agentConnections.values()].filter(
          (connection) => connection.tabId === tabId && (frameId === undefined || connection.frameId === frameId) && (documentId === undefined || connection.documentId === documentId),
        ));
      }, AGENT_CONNECTION_TIMEOUT_MS),
      resolve,
    };
    agentWaiters.push(waiter);
  });
}

function notifyAgentWaiters(): void {
  for (let index = agentWaiters.length - 1; index >= 0; index -= 1) {
    const waiter = agentWaiters[index];
    if (!waiter) continue;
    const connections = [...agentConnections.values()].filter(
      (connection) => connection.tabId === waiter.tabId && (waiter.frameId === undefined || connection.frameId === waiter.frameId) && (waiter.documentId === undefined || connection.documentId === waiter.documentId),
    );
    if (connections.length === 0) continue;
    clearTimeout(waiter.timer);
    agentWaiters.splice(index, 1);
    waiter.resolve(connections);
  }
}

async function resolveSessionTab(requestedTabId?: number): Promise<number> {
  await restoreSession();
  if (!sessionState.enabled || sessionState.tabId === null) throw new Error("SESSION_NOT_AUTHORIZED");
  if (requestedTabId !== undefined && requestedTabId !== sessionState.tabId) {
    throw new Error("TAB_NOT_AUTHORIZED");
  }
  try {
    const tab = await chrome.tabs.get(sessionState.tabId);
    const currentOrigin = originFromUrl(tab.url);
    if (sessionState.origin && currentOrigin && sessionState.origin !== currentOrigin) {
      await clearPersistedSession();
      throw new Error("SESSION_NOT_AUTHORIZED");
    }
  } catch (error) {
    if (error instanceof Error && error.message === "SESSION_NOT_AUTHORIZED") throw error;
    await clearPersistedSession();
    throw new Error("SESSION_NOT_AUTHORIZED");
  }
  return sessionState.tabId;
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
): Promise<ObservationEnvelope[]> {
  await ensureAgents(tabId);
  const connections = await waitForAgents(tabId, frameId);
  if (connections.length === 0) throw new Error("NO_PAGE_AGENT");
  const results = await Promise.allSettled(connections.map(async (connection) => {
    const result = await scheduleAgentRequest(connection, method, payload);
    const snapshot = (result.snapshot ?? result.matches) as SemanticSnapshot;
    if (!snapshot || typeof snapshot !== "object") throw new Error("INVALID_AGENT_SNAPSHOT");
    return decorateSnapshot(connection, snapshot);
  }));
  const successful = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  if (successful.length === 0) throw new Error("NO_PAGE_AGENT_RESPONSE");
  return successful;
}

async function observePage(payload: ObserveRequest): Promise<ObservationResult> {
  const tabId = await resolveSessionTab(payload.tabId);
  const snapshots = await collectFromAgents(tabId, payload.frameId, "observe", payload);
  return { status: "ok", tabId, snapshots };
}

async function findPage(payload: FindRequest): Promise<FindResult> {
  const tabId = await resolveSessionTab(payload.tabId);
  const matches = await collectFromAgents(tabId, payload.frameId, "find", payload);
  return { status: "ok", tabId, matches };
}

async function scrollPage(payload: ScrollRequest): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId);
  return phase5.semanticMutation(tabId, async () => {
    await ensureAgents(tabId);
    const connection = (await waitForAgents(tabId, payload.frameId))[0] ?? findAgent(tabId, payload.frameId);
    if (!connection) throw new Error("NO_PAGE_AGENT");
    const result = await scheduleAgentRequest(connection, "scroll", payload);
    return { tabId, frameId: connection.frameId, ...result };
  });
}

async function actPage(payload: ActRequest): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId);
  return phase5.semanticMutation(tabId, async () => {
    await ensureAgents(tabId);
    const connection = (await waitForAgents(tabId, payload.frameId))[0] ?? findAgent(tabId, payload.frameId);
    if (!connection) throw new Error("NO_PAGE_AGENT");

    const prepared = await scheduleAgentRequest(connection, "act_prepare", payload);
    const preparedAction = prepared.action as Record<string, unknown> | undefined;
    if (!preparedAction) throw new Error("INVALID_AGENT_ACTION");
    if (preparedAction.execution !== "native") {
      const logical = await scheduleAgentRequest(connection, "act_logical", payload);
      return { tabId, frameId: connection.frameId, ...logical };
    }

    const nativeInput = preparedAction.nativeInput as Record<string, unknown> | undefined;
    if (!nativeInput) throw new Error("INVALID_NATIVE_PLAN");
    const plan = {
      ...(nativeInput as unknown as import("../observation/types.js").NativeInputPlan),
      frameId: connection.frameId,
    };
    const controller = getDebuggerController();
    await controller.click(tabId, plan);
    if (preparedAction.kind === "fill" && typeof plan.text === "string") {
      await controller.typeText(tabId, plan.text);
    } else if (preparedAction.kind === "press" && typeof plan.key === "string") {
      await controller.key(tabId, plan.key);
    }
    const verified = await scheduleAgentRequest(connection, "act_verify", { ...payload, phase: "verify" });
    return { tabId, frameId: connection.frameId, ...verified };
  });
}

async function waitPage(payload: WaitRequest): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId);
  await ensureAgents(tabId);
  const connection = (await waitForAgents(tabId, payload.frameId))[0] ?? findAgent(tabId, payload.frameId);
  if (!connection) throw new Error("NO_PAGE_AGENT");
  const result = await scheduleAgentRequest(connection, "wait", payload);
  return { tabId, frameId: connection.frameId, ...result };
}

function getDebuggerController(): DebuggerController {
  if (!chrome.debugger) throw new CdpInputError("CDP_PERMISSION_REQUIRED", "Chrome debugger permission is unavailable");
  debuggerController ??= new DebuggerController();
  return debuggerController;
}

async function sessionStatus(): Promise<Record<string, unknown>> {
  await restoreSession();
  const features = await chrome.storage.local.get({ visualCaptureEnabled: false, visualClickEnabled: false, pageNativeEnabled: false });
  const tabId = sessionState.tabId;
  const agentCount = tabId === null ? 0 : [...agentConnections.values()].filter((connection) => connection.tabId === tabId).length;
  return {
    enabled: sessionState.enabled,
    tabId,
    authorizedAt: sessionState.authorizedAt,
    agentCount,
    bridgeConnected: authenticated,
    debuggerAttached: tabId !== null && debuggerController?.isAttached(tabId) === true,
    phase5: {
      visualCaptureEnabled: features.visualCaptureEnabled === true,
      visualClickEnabled: features.visualClickEnabled === true,
      pageNativeEnabled: features.pageNativeEnabled === true,
      visionDefault: false,
    },
  };
}

async function handleBridgeRequest(request: BridgeRequest): Promise<Record<string, unknown>> {
  switch (request.method) {
    case "visual_regions": return phase5.regions(request.payload.tabId);
    case "visual_capture": return phase5.capture(request.payload as VisualCaptureRequest);
    case "visual_click": return phase5.click(request.payload as VisualClickRequest);
    case "visual_mouse_move": return phase5.visualMouseMove(request.payload as any);
    case "visual_mouse_wheel": return phase5.visualMouseWheel(request.payload as any);
    case "native_tools": return phase5.nativeTools(request.payload as NativeToolsRequest);
    case "native_call": return phase5.nativeCall(request.payload as NativeCallRequest);
    case "native_result":
      await resolveSessionTab();
      return phase5.reviews.result(request.payload.receiptId);
    case "batch_read": return phase5.batch(request.payload as BatchReadRequest);
    case "ping":
      return { nonce: request.payload.nonce, clientTime: new Date().toISOString() };
    case "session_status":
      return sessionStatus();
    case "observe":
      return asRecord(await observePage(request.payload));
    case "find":
      return asRecord(await findPage(request.payload));
    case "scroll":
      return scrollPage(request.payload);
    case "act":
      return actPage(request.payload);
    case "wait":
      return waitPage(request.payload);
    case "hello":
      throw new Error("ALREADY_AUTHENTICATED");
  }
}

function handleBridgeMessage(messageText: string): void {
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
  void handleBridgeRequest(message)
    .then((payload) => sendBridge(createSuccessResponse(message, payload)))
    .catch((error) => sendBridge(createErrorResponse(message, errorCode(error), errorMessage(error))));
}

async function connectToBroker(): Promise<void> {
  if (authBlocked || connectInFlight || (socket && socket.readyState !== WebSocket.CLOSED)) return;
  connectInFlight = true;
  try {
    const settings = await readSettings();
    if (settings.pairingToken.length === 0 || !isSafeBridgeUrl(settings.bridgeUrl)) return;
    const candidate = new WebSocket(settings.bridgeUrl);
    socket = candidate;
    authenticated = false;
    handshakeRequestId = null;
    candidate.addEventListener("open", () => {
      const hello = createRequest("hello", {
        protocolVersion: 1,
        clientType: "extension",
        clientId: chrome.runtime.id,
        token: settings.pairingToken,
        capabilities: ["phase1.ping", "phase2.observe", "phase3.act", "phase4.frames", "phase4.shadow-dom", "phase5.visual", "phase5.webmcp", "phase5.batch-read"],
      });
      handshakeRequestId = hello.id;
      sendBridge(hello);
    });
    candidate.addEventListener("message", (event: MessageEvent<string>) => {
      if (typeof event.data === "string") handleBridgeMessage(event.data);
      else closeBridgeSocket("text messages only");
    });
    candidate.addEventListener("error", () => {
      // The close callback owns reconnect scheduling; never log the token or URL.
    });
    candidate.addEventListener("close", () => {
      if (socket === candidate) socket = null;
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

async function toggleSession(tabId: number): Promise<void> {
  await restoreSession();
  phase5.revoke();
  if (sessionState.enabled && sessionState.tabId === tabId) {
    sessionState = { enabled: false, tabId: null, authorizedAt: null, origin: null };
    chrome.action.setBadgeText({ text: "" });
    await persistSession();
    closeAgentsForTab(tabId);
    await debuggerController?.detach(tabId);
    return;
  }

  if (sessionState.tabId !== null) {
    const previousTabId = sessionState.tabId;
    sessionState = { enabled: false, tabId: null, authorizedAt: null, origin: null };
    closeAgentsForTab(previousTabId);
    await debuggerController?.detach(previousTabId).catch(() => undefined);
  }
  const tab = await chrome.tabs.get(tabId);
  const origin = originFromUrl(tab.url);
  sessionState = { enabled: true, tabId, authorizedAt: new Date().toISOString(), origin };
  chrome.action.setBadgeText({ text: "ON" });
  chrome.action.setBadgeBackgroundColor({ color: "#00FF00" });
  try {
    await chrome.permissions.request({ permissions: ["debugger"] });
  } catch {
    // Semantic observation remains available without optional debugger access.
  }
  try {
    await ensureAgents(tabId);
  } catch (error) {
    sessionState = { enabled: false, tabId: null, authorizedAt: null, origin: null };
    chrome.action.setBadgeText({ text: "" });
    throw error;
  }
  await persistSession();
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
  const documentId = sender?.documentId ?? null;
  const connection: AgentConnection = {
    port,
    tabId,
    frameId,
    documentId,
    url: "about:blank",
    title: "",
  };
  const key = connectionKey(tabId, frameId, documentId);
  const previous = agentConnections.get(key);
  previous?.port.disconnect();
  agentConnections.set(key, connection);
  notifyAgentWaiters();
  port.onMessage.addListener((message: unknown) => {
    if (!isRecord(message)) return;
    if (message.type === "ready") {
      const ready = message as unknown as AgentReadyMessage;
      connection.url = typeof ready.url === "string" ? ready.url : "about:blank";
      connection.title = typeof ready.title === "string" ? ready.title : "";
      return;
    }
    if (message.type !== "response" || typeof message.id !== "string") return;
    const pending = pendingAgentRequests.get(message.id);
    if (!pending || pending.connection !== connection) return;
    pendingAgentRequests.delete(message.id);
    clearTimeout(pending.timer);
    const response = message as unknown as AgentResponse;
    if (response.ok) pending.resolve(response.payload);
    else pending.reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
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
  if (tab.id !== undefined) void toggleSession(tab.id).catch(() => undefined);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (sessionState.tabId === tabId) phase5.invalidateVisual(tabId);
  closeAgentsForTab(tabId);
  if (sessionState.tabId === tabId) {
    void clearPersistedSession();
  }
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (sessionState.tabId === tabId && (change.status === "loading" || change.url)) phase5.invalidateVisual(tabId);
  if (sessionState.tabId === tabId && change.url && originFromUrl(change.url) !== sessionState.origin) {
    closeAgentsForTab(tabId);
    void clearPersistedSession();
  }
});

chrome.debugger?.onDetach.addListener((source) => {
  // A user cancelling Chrome's debugging banner is a takeover, not permission
  // to silently reattach and continue a pending visual action.
  if (source.tabId !== undefined && source.tabId === sessionState.tabId) void clearPersistedSession();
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
  if (area === "local" && ["visualCaptureEnabled", "visualClickEnabled", "pageNativeEnabled", "pairingToken", "bridgeUrl"].some((key) => key in changes)) {
    phase5.revoke();
    if (sessionState.tabId !== null && changes.pageNativeEnabled?.newValue === false) closeAgentsForTab(sessionState.tabId);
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

void restoreSession();
void chrome.alarms.create("gods-hand-reconnect", { periodInMinutes: 0.5 });
void connectToBroker();
