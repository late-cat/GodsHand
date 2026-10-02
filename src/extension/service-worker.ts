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

const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:8765/bridge";
const MIN_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 30_000;
const AGENT_REQUEST_TIMEOUT_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const SESSION_KEY = "godsHandSession";

interface ExtensionSettings {
  bridgeUrl: string;
  pairingToken: string;
}

interface SessionState {
  enabled: boolean;
  tabId: number | null;
  authorizedAt: string | null;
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

let socket: WebSocket | null = null;
let handshakeRequestId: string | null = null;
let authenticated = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let connectInFlight = false;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let authBlocked = false;
let sessionState: SessionState = { enabled: false, tabId: null, authorizedAt: null };
let debuggerController: DebuggerController | null = null;

const agentConnections = new Map<string, AgentConnection>();
const pendingAgentRequests = new Map<string, PendingAgentRequest>();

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
  try {
    const stored = await chrome.storage.session.get({ [SESSION_KEY]: { enabled: false, tabId: null, authorizedAt: null } });
    const candidate = stored[SESSION_KEY];
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      "enabled" in candidate &&
      "tabId" in candidate &&
      typeof candidate.enabled === "boolean" &&
      (candidate.tabId === null || typeof candidate.tabId === "number")
    ) {
      sessionState = {
        enabled: candidate.enabled,
        tabId: candidate.tabId,
        authorizedAt: "authorizedAt" in candidate && typeof candidate.authorizedAt === "string" ? candidate.authorizedAt : null,
      };
    }
  } catch {
    sessionState = { enabled: false, tabId: null, authorizedAt: null };
  }
}

async function persistSession(): Promise<void> {
  await chrome.storage.session.set({ [SESSION_KEY]: sessionState });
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
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingAgentRequests.delete(id);
      reject(new Error("page agent did not answer in time"));
    }, AGENT_REQUEST_TIMEOUT_MS);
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

async function ensureAgents(tabId: number): Promise<void> {
  if (!sessionState.enabled || sessionState.tabId !== tabId) {
    throw new Error("SESSION_NOT_AUTHORIZED");
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["page-agent.js"],
    });
  } catch (error) {
    throw new Error(`PAGE_INJECTION_FAILED: ${errorMessage(error)}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 75));
}

async function waitForAgents(tabId: number, frameId?: number): Promise<AgentConnection[]> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const connections = [...agentConnections.values()].filter(
      (connection) => connection.tabId === tabId && (frameId === undefined || connection.frameId === frameId),
    );
    if (connections.length > 0) return connections;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return [...agentConnections.values()].filter(
    (connection) => connection.tabId === tabId && (frameId === undefined || connection.frameId === frameId),
  );
}

async function resolveSessionTab(requestedTabId?: number): Promise<number> {
  await restoreSession();
  if (!sessionState.enabled || sessionState.tabId === null) throw new Error("SESSION_NOT_AUTHORIZED");
  if (requestedTabId !== undefined && requestedTabId !== sessionState.tabId) {
    throw new Error("TAB_NOT_AUTHORIZED");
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
  await ensureAgents(tabId);
  const connection = (await waitForAgents(tabId, payload.frameId))[0] ?? findAgent(tabId, payload.frameId);
  if (!connection) throw new Error("NO_PAGE_AGENT");
  const result = await scheduleAgentRequest(connection, "scroll", payload);
  return { tabId, frameId: connection.frameId, ...result };
}

async function actPage(payload: ActRequest): Promise<Record<string, unknown>> {
  const tabId = await resolveSessionTab(payload.tabId);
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
  const verified = await scheduleAgentRequest(connection, "act_verify", { ...payload, phase: "verify" });
  return { tabId, frameId: connection.frameId, ...verified };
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
  const tabId = sessionState.tabId;
  const agentCount = tabId === null ? 0 : [...agentConnections.values()].filter((connection) => connection.tabId === tabId).length;
  return {
    enabled: sessionState.enabled,
    tabId,
    authorizedAt: sessionState.authorizedAt,
    agentCount,
    bridgeConnected: authenticated,
    debuggerAttached: tabId !== null && debuggerController?.isAttached(tabId) === true,
  };
}

async function handleBridgeRequest(request: BridgeRequest): Promise<Record<string, unknown>> {
  switch (request.method) {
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
      if (!message.ok || message.method !== "hello" || message.payload.protocolVersion !== 1) {
        authBlocked = true;
        closeBridgeSocket("pairing rejected");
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
        capabilities: ["phase1.ping", "phase2.observe", "phase3.act", "phase4.frames", "phase4.shadow-dom"],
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
  if (sessionState.enabled && sessionState.tabId === tabId) {
    sessionState = { enabled: false, tabId: null, authorizedAt: null };
    await persistSession();
    closeAgentsForTab(tabId);
    await debuggerController?.detach(tabId);
    return;
  }

  sessionState = { enabled: true, tabId, authorizedAt: new Date().toISOString() };
  await persistSession();
  try {
    await chrome.permissions.request({ permissions: ["debugger"] });
  } catch {
    // Semantic observation remains available without optional debugger access.
  }
  await ensureAgents(tabId);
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
    else pending.reject(new Error(`${response.error.code}: ${response.error.message}`));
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
  closeAgentsForTab(tabId);
  if (sessionState.tabId === tabId) {
    sessionState = { enabled: false, tabId: null, authorizedAt: null };
    void persistSession();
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
