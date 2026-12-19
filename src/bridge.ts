import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  BridgeProtocolError,
  BRIDGE_PROTOCOL_VERSION,
  createErrorResponse,
  createRequest,
  createSuccessResponse,
  encodeBridgeMessage,
  MAX_BRIDGE_MESSAGE_BYTES,
  parseBridgeMessage,
  type BridgeMethod,
  type BridgePayloadByMethod,
  type BridgeMessage,
  type BridgeRequest,
  type BridgeResponse,
} from "./protocol.js";
import {
  assertLoopbackHost,
  chromeExtensionIdFromOrigin,
  isAllowedOrigin,
  LOOPBACK_HOST,
  validateAllowedOrigins,
} from "./security.js";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { BRIDGE_REQUEST_TIMEOUTS, type BridgeRequestTimeoutMethod } from "./timeouts.js";
import { OperationDeadline, OperationDeadlineError } from "./deadline.js";
import { boundedTrace, elapsedMs, type TraceMetadata } from "./observability.js";

const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = BRIDGE_REQUEST_TIMEOUTS.wait;
const DEFAULT_MAX_CONNECTIONS = 8;
const DEFAULT_MAX_INFLIGHT_REQUESTS = 8;
const DEFAULT_MAX_BUFFERED_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 60_000;
const MAX_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_CONNECTIONS = 128;
const MAX_INFLIGHT_REQUESTS = 128;
const MAX_BUFFERED_OUTPUT_BYTES = 4 * 1024 * 1024;
const SOCKET_CLOSE_GRACE_MS = 100;
const MAX_EXPIRED_REQUESTS_PER_CONNECTION = 256;
const EXPIRED_REQUEST_RETENTION_MS = 60_000;
const HEARTBEAT_STALE_AFTER_MS = 60_000;
const NEWER_METHODS: Partial<Record<BridgeMethod, string>> = { write_page: "page.write", play_tune: "page.play", fetch_page: "page.fetch", rewind: "page.rewind", learn: "page.learn", peek: "page.peek", network: "page.network" };

/** What the extension must support for this request. Versions before 0.3.5 drop the connection when they meet something unknown. */
export function neededCapabilities(method: BridgeMethod, payload: unknown): string[] {
  const asked = payload as { within?: unknown; include?: unknown; find?: unknown; tail?: unknown; action?: unknown; text?: unknown; url?: unknown; gone?: unknown; duration?: unknown; pick?: unknown; fail?: unknown; problems?: unknown; givenToAnother?: unknown };
  return [
    NEWER_METHODS[method],
    asked.within !== undefined && "page.within",
    method === "page_inspect" && asked.pick !== undefined && "page.pick",
    method === "network" && asked.fail !== undefined && "page.fail",
    method === "peek" && asked.problems !== undefined && "page.guard",
    method === "debug_read" && asked.givenToAnother !== undefined && "debug.accounts",
    method === "debug_read" && Array.isArray(asked.include) && asked.include.includes("caught") && "debug.caught",
    method === "debug_read" && Array.isArray(asked.include) && asked.include.includes("safety") && "debug.safety",
    method === "debug_read" && Array.isArray(asked.include) && asked.include.includes("phone") && "debug.phone",
    method === "debug_read" && Array.isArray(asked.include) && asked.include.some((name) => name === "speed" || name === "access") && "debug.checkup",
    method === "read_page" && (asked.find !== undefined || asked.tail !== undefined) && "page.find",
    method === "computer" && (asked.gone !== undefined || (asked.action === "wait" && (asked.text !== undefined || asked.url !== undefined)) || Number(asked.duration ?? 0) > 30) && "page.wait",
  ].filter((name): name is string => typeof name === "string");
}
const MAX_DIAGNOSTIC_REASON_LENGTH = 256;

const STDERR_LOGGER: Pick<Console, "info" | "warn"> = {
  info: (...args: unknown[]) => console.error(...args),
  warn: (...args: unknown[]) => console.error(...args),
};

export interface BridgeServerOptions {
  host?: string;
  port: number;
  allowedOrigins: readonly string[];
  helloTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxConnections?: number;
  maxInflightRequests?: number;
  maxBufferedOutputBytes?: number;
  shutdownTimeoutMs?: number;
  /** How long after startup or a disconnect a request may wait for the extension to (re)connect. */
  extensionWaitMs?: number;
  /** Starts the browser when it is closed. Resolves to true if it did. */
  openBrowser?: () => Promise<boolean>;
  /** Shared by this user's God's Hand processes. Without it, `/peer` is disabled. */
  peerSecret?: string;
  /** This build's version. With onYield, a newer process may ask to take over the port. */
  version?: string;
  onYield?: () => void;
  logger?: Pick<Console, "info" | "warn">;
}

/** What the MCP tools need, whether this process owns the port or relays to one that does. */
export interface BridgeClient {
  health(): BridgeHealth | Promise<BridgeHealth>;
  pingExtension(): Promise<ExtensionPingResult>;
  requestExtension<M extends Exclude<BridgeMethod, "hello">>(method: M, payload: BridgePayloadByMethod[M]): Promise<Record<string, unknown>>;
}

export interface BridgeHealth {
  service: "gods-hand-broker";
  protocolVersion: typeof BRIDGE_PROTOCOL_VERSION;
  host: typeof LOOPBACK_HOST;
  port: number;
  connected: boolean;
  clientType: "extension" | null;
  uptimeSeconds: number;
  lifecycleState: "stopped" | "starting" | "listening" | "stopping";
  connectionState: "disconnected" | "connecting" | "connected" | "closing";
  transportState: "down" | "open" | "closing";
  connectedAt: string | null;
  disconnectedAt: string | null;
  connectionAttempts: number;
  reconnectCount: number;
  pendingConnections: number;
  lastMessageAt: string | null;
  lastHeartbeatAt: string | null;
  heartbeat: {
    status: "unknown" | "healthy" | "stale";
    lastReceivedAt: string | null;
    lastRespondedAt: string | null;
  };
  lastClose: BridgeCloseDiagnostic | null;
  lastError: BridgeErrorDiagnostic | null;
  // Keep the close/error fields available at the top level for lightweight
  // health consumers that do not want to traverse diagnostic objects.
  lastCloseCode: number | null;
  lastCloseReason: string | null;
  lastErrorCode: string | null;
  lastErrorReason: string | null;
  version?: string;
  /** Which extension is running in Chrome right now. */
  extensionVersion?: string;
}

/** Extensions before this version do not say which one they are. */
export const UNSTATED_VERSION = "older than 0.3.5";

/** Positive when `a` is newer. A missing version predates version checks. */
export function compareVersions(a: string | undefined, b: string | undefined): number {
  const parts = (value: string | undefined): number[] => (value ?? "0").split(/[.-]/).map((part) => Number(part) || 0);
  const [left, right] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index += 1) if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) - (right[index] ?? 0);
  return 0;
}

export interface BridgeCloseDiagnostic {
  at: string;
  code: number;
  reason: string;
}

export interface BridgeErrorDiagnostic {
  at: string;
  code: string;
  reason: string;
}

export interface ExtensionPingResult {
  connected: boolean;
  roundTripMs?: number;
  clientTime?: string;
  nonce?: string;
  errorCode?: string;
  errorStage?: string;
}

interface PendingRequest {
  socket: WebSocket;
  method: BridgeRequest["method"];
  nonce: string | null;
  deadlineAt: number;
  resolve: (payload: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  traceId: string;
  startedAt: number;
}

interface ExpiredRequest {
  method: BridgeRequest["method"];
  nonce: string | null;
  discardAt: number;
}

interface ClientConnection {
  socket: WebSocket;
  authenticated: boolean;
  originId: string;
  clientId: string | null;
  sessionId: string | null;
  capabilities: readonly string[];
  extensionVersion?: string | undefined;
  helloTimer: NodeJS.Timeout;
  closeTimer: NodeJS.Timeout | null;
  expiredRequests: Map<string, ExpiredRequest>;
  closed: boolean;
}

export class BridgeRequestError extends Error {
  public readonly code: string;
  public readonly stage: string | undefined;
  public readonly inputMayHaveBeenDispatched: boolean | undefined;
  public readonly observability: TraceMetadata | undefined;

  public constructor(code: string, message: string, stage?: string, inputMayHaveBeenDispatched?: boolean, observability?: TraceMetadata) {
    super(message);
    this.name = "BridgeRequestError";
    this.code = code;
    this.stage = stage;
    this.inputMayHaveBeenDispatched = inputMayHaveBeenDispatched;
    this.observability = observability;
  }
}

function rawDataToText(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function validateTimeout(value: number, name: string, maximum: number): number {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum} milliseconds`);
  }
  return value;
}

function validateLimit(value: number, name: string, maximum: number): number {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return false;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function isLoopbackPeer(address: string | undefined): boolean {
  return address === LOOPBACK_HOST || address === `::ffff:${LOOPBACK_HOST}`;
}

function isSafePingErrorCode(code: string): boolean {
  return new Set([
    "EXTENSION_NOT_CONNECTED",
    "EXTENSION_DISCONNECTED",
    "EXTENSION_ERROR",
    "BRIDGE_CLOSED",
    "BRIDGE_TIMEOUT",
    "BRIDGE_BUSY",
    "BRIDGE_REQUEST_FAILED",
    "RESPONSE_MISMATCH",
    "OUTPUT_LIMIT",
  ]).has(code);
}

function diagnosticTimestamp(at = Date.now()): string {
  return new Date(at).toISOString();
}

function diagnosticReason(value: unknown): string {
  const text = typeof value === "string"
    ? value
    : value instanceof Error
      ? value.message
      : "unspecified";
  const sanitized = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return (sanitized || "unspecified").slice(0, MAX_DIAGNOSTIC_REASON_LENGTH);
}

function diagnosticErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string" && code.length > 0) return code.slice(0, 64);
    if (typeof code === "number" && Number.isFinite(code)) return String(code);
  }
  return "BRIDGE_ERROR";
}

function writeJson(response: ServerResponse, statusCode: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.statusCode = statusCode;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.end(text);
}

export class BridgeServer {
  private readonly host: typeof LOOPBACK_HOST;
  private readonly port: number;
  private readonly allowedOrigins: readonly string[];
  private readonly helloTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxConnections: number;
  private readonly maxInflightRequests: number;
  private readonly maxBufferedOutputBytes: number;
  private readonly shutdownTimeoutMs: number;
  private readonly extensionWaitMs: number;
  private readonly openBrowser: (() => Promise<boolean>) | undefined;
  private readonly peerSecret: string | undefined;
  private readonly version: string | undefined;
  private readonly onYield: (() => void) | undefined;
  private readonly peers = new Set<WebSocket>();
  private readonly extensionWaiters = new Set<() => void>();
  private leaving = false;
  private disconnectedAtMs = 0;
  private readonly logger: Pick<Console, "info" | "warn">;
  private startedAt = 0;
  private readonly httpServer: HttpServer;
  private readonly webSocketServer: WebSocketServer;
  private readonly connections = new Map<WebSocket, ClientConnection>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly httpSockets = new Set<Socket>();
  private activeConnection: ClientConnection | null = null;
  private boundPort: number | null = null;
  private started = false;
  private stopping = false;
  private pendingUpgrades = 0;
  private startPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private lifecycleState: BridgeHealth["lifecycleState"] = "stopped";
  private connectedAt: string | null = null;
  private disconnectedAt: string | null = null;
  private connectionAttempts = 0;
  private reconnectCount = 0;
  private lastMessageAt: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private lastHeartbeatAtMs: number | null = null;
  private lastHeartbeatRespondedAt: string | null = null;
  private lastClose: BridgeCloseDiagnostic | null = null;
  private lastError: BridgeErrorDiagnostic | null = null;

  public constructor(options: BridgeServerOptions) {
    const host = options.host ?? LOOPBACK_HOST;
    assertLoopbackHost(host);
    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65_535) {
      throw new Error("Bridge port must be an integer between 0 and 65535");
    }
    this.host = LOOPBACK_HOST;
    this.port = options.port;
    this.allowedOrigins = validateAllowedOrigins(options.allowedOrigins);
    this.helloTimeoutMs = validateTimeout(options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS, "helloTimeoutMs", MAX_TIMEOUT_MS);
    this.requestTimeoutMs = validateTimeout(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs", MAX_TIMEOUT_MS);
    this.maxConnections = validateLimit(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS, "maxConnections", MAX_CONNECTIONS);
    this.maxInflightRequests = validateLimit(
      options.maxInflightRequests ?? DEFAULT_MAX_INFLIGHT_REQUESTS,
      "maxInflightRequests",
      MAX_INFLIGHT_REQUESTS,
    );
    this.maxBufferedOutputBytes = validateLimit(
      options.maxBufferedOutputBytes ?? DEFAULT_MAX_BUFFERED_OUTPUT_BYTES,
      "maxBufferedOutputBytes",
      MAX_BUFFERED_OUTPUT_BYTES,
    );
    this.shutdownTimeoutMs = validateTimeout(
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
      "shutdownTimeoutMs",
      MAX_SHUTDOWN_TIMEOUT_MS,
    );
    this.openBrowser = options.openBrowser;
    this.extensionWaitMs = Math.min(Math.max(0, options.extensionWaitMs ?? 0), MAX_TIMEOUT_MS);
    this.peerSecret = options.peerSecret;
    this.version = options.version;
    this.onYield = options.onYield;
    this.logger = options.logger ?? STDERR_LOGGER;

    this.httpServer = createServer((request, response) => this.handleHttpRequest(request, response));
    this.webSocketServer = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_BRIDGE_MESSAGE_BYTES,
    });

    this.httpServer.on("upgrade", (request, socket, head) => {
      this.handleUpgrade(request, socket, head);
    });
    this.httpServer.on("connection", (socket) => {
      this.httpSockets.add(socket);
      socket.once("close", () => this.httpSockets.delete(socket));
    });
    this.webSocketServer.on("connection", (socket, request) => {
      this.handleConnection(socket, request);
    });
  }

  public async start(): Promise<void> {
    if (this.started) {
      return;
    }
    if (this.stopping) {
      throw new BridgeRequestError("BRIDGE_CLOSED", "bridge is shutting down");
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.lifecycleState = "starting";

    const promise = new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.httpServer.off("listening", onListening);
        this.recordError(error);
        this.lifecycleState = "stopped";
        reject(error);
      };
      const onListening = () => {
        this.httpServer.off("error", onError);
        const address = this.httpServer.address();
        if (typeof address !== "object" || address === null) {
          reject(new Error("Unable to determine bridge listener address"));
          return;
        }
        this.boundPort = address.port;
        this.started = true;
        this.startedAt = Date.now();
        this.lifecycleState = "listening";
        resolve();
      };

      this.httpServer.once("error", onError);
      this.httpServer.once("listening", onListening);
      try {
        this.httpServer.listen(this.port, this.host);
      } catch (error) {
        this.httpServer.off("error", onError);
        this.httpServer.off("listening", onListening);
        this.recordError(error);
        this.lifecycleState = "stopped";
        reject(error instanceof Error ? error : new Error("Unable to start bridge listener"));
      }
    });
    this.startPromise = promise;

    try {
      await promise;
      if (!this.stopping) {
        this.logger.info(`God's Hand bridge listening on ${this.host}:${this.boundPort}`);
      }
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  public async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    const promise = this.performClose();
    this.closePromise = promise;
    return promise;
  }

  private async performClose(): Promise<void> {
    this.stopping = true;
    this.lifecycleState = "stopping";
    this.releaseExtensionWaiters();
    for (const peer of this.peers) this.closeSocket(peer, 1001, "bridge shutdown");

    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }

    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeRequestError("BRIDGE_CLOSED", "bridge is shutting down", "bridge_peer", true));
    }
    this.pending.clear();

    const connections = [...this.connections.values()];
    for (const connection of connections) {
      connection.expiredRequests.clear();
      clearTimeout(connection.helloTimer);
      if (connection.closeTimer) {
        clearTimeout(connection.closeTimer);
        connection.closeTimer = null;
      }
      this.closeSocket(connection.socket, 1001, "bridge shutdown");
    }
    this.connections.clear();
    this.activeConnection = null;

    const webSocketClosed = this.closeWebSocketServer();
    const httpClosed = this.closeHttpServer();
    let deadlineTimer: NodeJS.Timeout | null = null;
    const deadline = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(resolve, this.shutdownTimeoutMs);
    });
    try {
      await Promise.race([Promise.all([webSocketClosed, httpClosed]), deadline]);
    } finally {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
      }
    }

    for (const connection of connections) {
      this.terminateSocket(connection.socket);
    }
    for (const peer of this.peers) this.terminateSocket(peer);
    for (const socket of this.httpSockets) {
      socket.destroy();
    }
    this.started = false;
    this.boundPort = null;
    this.lifecycleState = "stopped";
  }

  private closeWebSocketServer(): Promise<void> {
    if (!this.started && this.webSocketServer.clients.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      try {
        this.webSocketServer.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  private closeHttpServer(): Promise<void> {
    if (!this.started) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      try {
        this.httpServer.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  public health(): BridgeHealth {
    const connection = this.activeConnection;
    const connected =
      !this.stopping &&
      connection?.authenticated === true &&
      connection.socket.readyState === WebSocket.OPEN;
    const connectionState = this.connectionState();
    const heartbeatStatus = !connected || this.lastHeartbeatAtMs === null
      ? "unknown"
      : Date.now() - this.lastHeartbeatAtMs > HEARTBEAT_STALE_AFTER_MS
        ? "stale"
        : "healthy";
    const lastClose = this.lastClose === null ? null : { ...this.lastClose };
    const lastError = this.lastError === null ? null : { ...this.lastError };
    return {
      service: "gods-hand-broker",
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      host: this.host,
      port: this.boundPort ?? this.port,
      connected,
      clientType: connected ? "extension" : null,
      uptimeSeconds: this.startedAt === 0 ? 0 : Math.max(0, Math.floor((Date.now() - this.startedAt) / 1_000)),
      lifecycleState: this.lifecycleState,
      connectionState,
      transportState: connectionState === "disconnected" ? "down" : connectionState === "closing" ? "closing" : "open",
      connectedAt: this.connectedAt,
      disconnectedAt: this.disconnectedAt,
      connectionAttempts: this.connectionAttempts,
      reconnectCount: this.reconnectCount,
      pendingConnections: this.pendingUpgrades,
      lastMessageAt: this.lastMessageAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      heartbeat: {
        status: heartbeatStatus,
        lastReceivedAt: this.lastHeartbeatAt,
        lastRespondedAt: this.lastHeartbeatRespondedAt,
      },
      lastClose,
      lastError,
      lastCloseCode: lastClose?.code ?? null,
      lastCloseReason: lastClose?.reason ?? null,
      lastErrorCode: lastError?.code ?? null,
      lastErrorReason: lastError?.reason ?? null,
      ...(this.version === undefined ? {} : { version: this.version }),
      ...(connected && connection.extensionVersion !== undefined ? { extensionVersion: connection.extensionVersion } : {}),
    };
  }

  public async pingExtension(): Promise<ExtensionPingResult> {
    const connection = this.activeConnection;
    if (
      this.stopping ||
      !connection?.authenticated ||
      connection.socket.readyState !== WebSocket.OPEN
    ) {
      return { connected: false, errorCode: "EXTENSION_NOT_CONNECTED" };
    }

    const request = createRequest("ping", { nonce: randomUUID() });
    const startedAt = Date.now();
    try {
      const payload = await this.sendRequest(connection, request);
      const nonce = typeof payload.nonce === "string" ? payload.nonce : undefined;
      const clientTime = typeof payload.clientTime === "string" ? payload.clientTime : undefined;
      const result: ExtensionPingResult = { connected: true };
      result.roundTripMs = Math.max(0, Date.now() - startedAt);
      if (nonce !== undefined) {
        result.nonce = nonce;
      }
      if (clientTime !== undefined) {
        result.clientTime = clientTime;
      }
      return result;
    } catch (error) {
      if (error instanceof BridgeRequestError) {
        return {
          connected: false,
          errorCode: isSafePingErrorCode(error.code) ? error.code : "BRIDGE_REQUEST_FAILED",
          ...(error.stage === undefined ? {} : { errorStage: error.stage }),
        };
      }
      return { connected: false, errorCode: "BRIDGE_REQUEST_FAILED" };
    }
  }

  private connectionState(): BridgeHealth["connectionState"] {
    const connection = this.activeConnection;
    if (connection) {
      if (connection.socket.readyState === WebSocket.CLOSING) return "closing";
      if (connection.authenticated && connection.socket.readyState === WebSocket.OPEN) return "connected";
      return "connecting";
    }
    return this.connections.size > 0 ? "connecting" : "disconnected";
  }

  private recordError(error: unknown, fallbackReason = "bridge transport error"): void {
    this.recordErrorCode(
      diagnosticErrorCode(error),
      error instanceof Error ? error.message : fallbackReason,
    );
  }

  private recordErrorCode(code: string, reason: string): void {
    this.lastError = {
      at: diagnosticTimestamp(),
      code: code.slice(0, 64),
      reason: diagnosticReason(reason),
    };
  }

  private recordClose(code: number, reason: unknown): void {
    this.lastClose = {
      at: diagnosticTimestamp(),
      code: Number.isInteger(code) && code >= 0 ? code : 1006,
      reason: diagnosticReason(reason),
    };
  }

  private recordReceivedMessage(): void {
    this.lastMessageAt = diagnosticTimestamp();
  }

  private recordSentMessage(message: BridgeMessage): void {
    this.lastMessageAt = diagnosticTimestamp();
    if (message.kind === "response" && message.method === "ping") {
      this.lastHeartbeatRespondedAt = diagnosticTimestamp();
    }
  }

  private recordHeartbeat(): void {
    this.lastHeartbeatAtMs = Date.now();
    this.lastHeartbeatAt = diagnosticTimestamp(this.lastHeartbeatAtMs);
  }

  public async requestExtension<M extends Exclude<BridgeMethod, "hello">>(
    method: M,
    payload: BridgePayloadByMethod[M],
  ): Promise<Record<string, unknown>> {
    await this.waitForExtension();
    // Also for a request that was still waiting for Chrome when a newer version took over.
    if (this.leaving) throw new BridgeRequestError("BRIDGE_MOVING", "A newer version is taking over. Nothing was done yet", "bridge_peer", false);
    const connection = this.activeConnection;
    if (
      this.stopping ||
      !connection?.authenticated ||
      connection.socket.readyState !== WebSocket.OPEN
    ) {
      throw new BridgeRequestError("EXTENSION_NOT_CONNECTED", "The God's Hand Chrome extension is not connected. Open Chrome and check that Gods Hand is installed and switched on at chrome://extensions");
    }
    // The store updates the extension later than npm updates this server, and an
    // extension that meets an unknown request drops the connection.
    if (neededCapabilities(method, payload).some((name) => !connection.capabilities.includes(name))) {
      throw new BridgeRequestError("EXTENSION_OUTDATED", `This needs a newer Gods Hand extension. The one running in Chrome is ${connection.extensionVersion ?? UNSTATED_VERSION}. Ask the user to reload it at chrome://extensions. Until then use page_computer and page_steps`);
    }
    const traceId = randomUUID();
    return this.sendRequest(connection, createRequest(method, payload, undefined, traceId));
  }

  private extensionReady(): boolean {
    return this.activeConnection?.authenticated === true && this.activeConnection.socket.readyState === WebSocket.OPEN;
  }

  /**
   * The extension polls for this server, so right after startup or a drop it is
   * usually seconds away. Past that window it is absent, and callers fail at once.
   */
  private async waitForExtension(): Promise<void> {
    if (this.extensionReady() || this.stopping || this.extensionWaitMs === 0) return;
    const opened = await this.openBrowser?.().catch(() => false);
    const remaining = opened ? this.extensionWaitMs : Math.max(this.startedAt, this.disconnectedAtMs) + this.extensionWaitMs - Date.now();
    if (remaining <= 0 || this.extensionReady()) return;
    await new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); this.extensionWaiters.delete(done); resolve(); };
      const timer = setTimeout(done, remaining);
      this.extensionWaiters.add(done);
    });
  }

  private releaseExtensionWaiters(): void {
    for (const release of [...this.extensionWaiters]) release();
  }

  /** Other God's Hand processes of the same user. Browsers always send Origin, so web pages cannot reach this. */
  private handlePeerUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const supplied = Buffer.from(typeof request.headers.authorization === "string" ? request.headers.authorization : "");
    const expected = Buffer.from(`Bearer ${this.peerSecret ?? ""}`);
    if (this.peerSecret === undefined || request.headers.origin !== undefined ||
      supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      this.rejectUpgrade(socket, 403);
      return;
    }
    if (this.peers.size >= this.maxConnections) {
      this.rejectUpgrade(socket, 503);
      return;
    }
    this.webSocketServer.handleUpgrade(request, socket, head, (peer) => {
      this.peers.add(peer);
      peer.on("close", () => this.peers.delete(peer));
      peer.on("error", () => undefined);
      peer.on("message", (data: RawData) => { void this.handlePeerMessage(peer, rawDataToText(data)); });
    });
  }

  private async handlePeerMessage(peer: WebSocket, text: string): Promise<void> {
    let id: unknown;
    let reply: Record<string, unknown>;
    try {
      const message = JSON.parse(text) as Record<string, unknown>;
      id = message.id;
      let payload: unknown;
      if (message.op === "health") payload = this.health();
      else if (message.op === "ping") payload = await this.pingExtension();
      else if (message.op === "yield") {
        const yields = this.onYield !== undefined && typeof message.version === "string" && compareVersions(message.version, this.version) > 0;
        payload = { yields };
        // Let this answer and any work in progress out first.
        if (yields) void (async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          // A tune can take two minutes. Work goes on here until there is a gap.
          for (const end = Date.now() + 130_000; Date.now() < end && this.pending.size > 0;) await new Promise((resolve) => setTimeout(resolve, 25));
          this.leaving = true;
          // Messages already on their way get an answer, so their senders know nothing was done.
          await new Promise((resolve) => setTimeout(resolve, 150));
          this.onYield?.();
        })();
      }
      else {
        // Re-read through the normal protocol parser so a peer gets no looser validation.
        if (this.leaving) throw new BridgeRequestError("BRIDGE_MOVING", "A newer version is taking over. Nothing was done yet", "bridge_peer", false);
        const request = parseBridgeMessage(JSON.stringify({ kind: "request", id: randomUUID(), method: message.method, payload: message.payload }));
        if (request.kind !== "request" || request.method === "hello") throw new BridgeProtocolError("UNKNOWN_METHOD", "Unknown bridge method");
        payload = await this.requestExtension(request.method, request.payload as never);
      }
      reply = { id, ok: true, payload };
    } catch (error) {
      const details = error as Partial<BridgeRequestError>;
      reply = { id, ok: false, error: {
        code: typeof details.code === "string" ? details.code : "BRIDGE_REQUEST_FAILED",
        message: error instanceof Error ? error.message : "bridge request failed",
        stage: details.stage, inputMayHaveBeenDispatched: details.inputMayHaveBeenDispatched, observability: details.observability,
      } };
    }
    if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify(reply));
  }

  private handleHttpRequest(request: IncomingMessage, response: ServerResponse): void {
    if (this.stopping) {
      writeJson(response, 503, { error: "bridge_shutting_down" });
      return;
    }
    if (!this.isValidHttpHost(request)) {
      writeJson(response, 400, { error: "invalid_host" });
      return;
    }

    if (request.method === "GET" && request.url === "/healthz") {
      const originHeader = request.headers.origin;
      if (
        originHeader !== undefined &&
        (typeof originHeader !== "string" || !isAllowedOrigin(originHeader, this.allowedOrigins))
      ) {
        writeJson(response, 403, { error: "origin_forbidden" });
        return;
      }
      writeJson(response, 200, this.health());
      return;
    }
    writeJson(response, 404, { error: "not_found" });
  }

  private handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    if (this.stopping || !this.started) {
      this.rejectUpgrade(socket, 503);
      return;
    }
    if (!this.isValidHttpHost(request)) {
      this.rejectUpgrade(socket, 400);
      return;
    }
    if (request.url === "/peer") {
      this.handlePeerUpgrade(request, socket, head);
      return;
    }
    if (request.url !== "/bridge") {
      this.rejectUpgrade(socket, 404);
      return;
    }

    const origin = request.headers.origin;
    if (typeof origin !== "string" || !isAllowedOrigin(origin, this.allowedOrigins)) {
      this.rejectUpgrade(socket, 403);
      return;
    }
    if (this.connections.size + this.pendingUpgrades >= this.maxConnections) {
      this.rejectUpgrade(socket, 503);
      return;
    }

    this.pendingUpgrades += 1;
    try {
      this.webSocketServer.handleUpgrade(request, socket, head, (client) => {
        this.pendingUpgrades = Math.max(0, this.pendingUpgrades - 1);
        if (this.stopping) {
          this.terminateSocket(client);
          return;
        }
        this.webSocketServer.emit("connection", client, request);
      });
    } catch {
      this.pendingUpgrades = Math.max(0, this.pendingUpgrades - 1);
      socket.destroy();
    }
  }

  private isValidHttpHost(request: IncomingMessage): boolean {
    const port = this.boundPort;
    const host = request.headers.host;
    return (
      !this.stopping &&
      this.started &&
      port !== null &&
      typeof host === "string" &&
      host === `${LOOPBACK_HOST}:${port}` &&
      isLoopbackPeer(request.socket.remoteAddress)
    );
  }

  private rejectUpgrade(socket: Duplex, statusCode: number): void {
    try {
      socket.write(`HTTP/1.1 ${statusCode} ${statusCode === 403 ? "Forbidden" : statusCode === 503 ? "Service Unavailable" : statusCode === 404 ? "Not Found" : "Bad Request"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      // The peer may have already gone away.
    }
    socket.destroy();
  }

  private handleConnection(socket: WebSocket, request: IncomingMessage): void {
    if (this.stopping || this.connections.size >= this.maxConnections) {
      this.terminateSocket(socket);
      return;
    }

    const origin = request.headers.origin;
    const originId = typeof origin === "string" ? chromeExtensionIdFromOrigin(origin) : null;
    if (!originId) {
      this.terminateSocket(socket);
      return;
    }

    let connection: ClientConnection;
    connection = {
      socket,
      authenticated: false,
      originId,
      clientId: null,
      sessionId: null,
      capabilities: [],
      helloTimer: setTimeout(() => {
        if (!connection.authenticated) {
          this.closeConnection(connection, 1008, "hello required");
        }
      }, this.helloTimeoutMs),
      closeTimer: null,
      expiredRequests: new Map(),
      closed: false,
    };
    this.connectionAttempts += 1;
    this.connections.set(socket, connection);

    socket.on("message", (data: RawData, isBinary: boolean) => {
      void this.handleMessage(connection, data, isBinary).catch(() => {
        this.closeConnection(connection, 1008, "invalid bridge state");
      });
    });
    socket.on("close", (code, reason) => this.handleClose(connection, code, reason));
    socket.on("error", (error) => {
      this.recordError(error);
      // The close event owns connection teardown and records the definitive
      // close code/reason. Calling teardown here would replace a useful close
      // code with a synthetic 1006 before the close event arrives.
    });
  }

  private async handleMessage(connection: ClientConnection, data: RawData, isBinary: boolean): Promise<void> {
    if (this.stopping || connection.socket.readyState !== WebSocket.OPEN || !this.connections.has(connection.socket)) {
      return;
    }
    if (isBinary) {
      this.closeConnection(connection, 1003, "text messages only");
      return;
    }

    this.recordReceivedMessage();

    let message: BridgeMessage;
    try {
      message = parseBridgeMessage(rawDataToText(data));
    } catch (error) {
      const protocolError = error instanceof BridgeProtocolError
        ? error
        : new BridgeProtocolError("INVALID_MESSAGE", "invalid bridge message");
      this.recordError(protocolError);
      this.closeConnection(connection, 1007, protocolError.code);
      return;
    }

    if (message.kind === "response") {
      if (!connection.authenticated) {
        this.closeConnection(connection, 1008, "authentication required");
        return;
      }
      this.handleResponse(connection, message);
      return;
    }
    await this.handleRequest(connection, message);
  }

  private async handleRequest(connection: ClientConnection, request: BridgeRequest): Promise<void> {
    if (this.stopping) {
      this.closeConnection(connection, 1001, "bridge shutdown");
      return;
    }

    if (!connection.authenticated) {
      if (request.method !== "hello") {
        this.sendErrorAndClose(connection, request, "AUTH_REQUIRED", "hello must be completed first");
        return;
      }
      if (request.payload.clientId !== connection.originId) {
        this.sendErrorAndClose(connection, request, "CLIENT_ID_MISMATCH", "client identity rejected");
        return;
      }

      const active = this.activeConnection;
      if (
        active &&
        active !== connection &&
        active.authenticated &&
        active.socket.readyState !== WebSocket.CLOSED
      ) {
        this.sendErrorAndClose(connection, request, "BUSY", "another extension is already connected");
        return;
      }

      clearTimeout(connection.helloTimer);
      connection.authenticated = true;
      connection.clientId = connection.originId;
      connection.sessionId = randomUUID();
      connection.capabilities = request.payload.capabilities;
      connection.extensionVersion = request.payload.version ?? UNSTATED_VERSION;
      this.activeConnection = connection;
      if (this.connectedAt !== null) this.reconnectCount += 1;
      this.connectedAt = diagnosticTimestamp();
      this.sendSuccess(connection.socket, request, {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        sessionId: connection.sessionId,
        serverName: "gods-hand-broker",
        capabilities: ["ping", "health"],
      });
      this.releaseExtensionWaiters();
      return;
    }

    if (request.method === "ping") {
      this.recordHeartbeat();
      this.sendSuccess(connection.socket, request, {
        nonce: request.payload.nonce,
        serverTime: new Date().toISOString(),
      });
      return;
    }

    this.sendErrorAndClose(connection, request, "ALREADY_AUTHENTICATED", "hello is only valid during pairing");
  }

  private handleResponse(connection: ClientConnection, response: BridgeResponse): void {
    const pending = this.pending.get(response.id);
    if (!pending) {
      this.pruneExpiredRequests(connection);
      const expired = connection.expiredRequests.get(response.id);
      if (expired && this.responseMatches(response, expired)) {
        // Keep the tombstone until its bounded retention ends. Even duplicate
        // late replies must not disrupt unrelated requests on the live socket.
        return;
      }
      this.rejectPendingForSocket(connection.socket, "RESPONSE_MISMATCH", "bridge response did not match a pending request");
      this.closeConnection(connection, 1008, "invalid bridge response");
      return;
    }
    if (pending.socket !== connection.socket) {
      this.rejectPendingForSocket(connection.socket, "RESPONSE_MISMATCH", "bridge response did not match a pending request");
      this.closeConnection(connection, 1008, "invalid bridge response");
      return;
    }

    this.pending.delete(response.id);
    clearTimeout(pending.timer);

    if (!this.responseMatches(response, pending)) {
      pending.reject(new BridgeRequestError("RESPONSE_MISMATCH", "bridge response did not match request"));
      this.closeConnection(connection, 1008, "invalid bridge response");
      return;
    }
    // A response can arrive after the deadline but before the timer's callback
    // runs (for example after a busy event loop). Treat it as known late too.
    if (Date.now() >= pending.deadlineAt) {
      this.rememberExpiredRequest(connection, response.id, pending);
      this.recordErrorCode("BRIDGE_TIMEOUT", "extension did not answer in time");
      pending.reject(new BridgeRequestError("BRIDGE_TIMEOUT", "extension did not answer in time", "bridge_response", undefined, this.traceFor(pending)));
      return;
    }
    if (response.method === "ping" && response.ok) this.recordHeartbeat();
    if (!response.ok) {
      this.recordErrorCode(response.error.code, "extension request failed");
      pending.reject(new BridgeRequestError(
        response.error.code,
        response.error.message,
        response.error.stage,
        response.error.inputMayHaveBeenDispatched,
        this.traceFor(pending, response.observability),
      ));
      return;
    }
    pending.resolve({
      ...response.payload,
      __godsHandTrace: this.traceFor(pending, response.observability),
    });
  }

  private traceFor(pending: PendingRequest, extensionTrace?: TraceMetadata): TraceMetadata {
    const bridgeDuration = elapsedMs(pending.startedAt);
    return boundedTrace({
      traceId: pending.traceId,
      totalMs: bridgeDuration,
      spans: [
        ...(extensionTrace?.spans ?? []),
        { stage: "bridge.round_trip", durationMs: bridgeDuration },
      ],
    });
  }

  private responseMatches(
    response: BridgeResponse,
    request: Pick<PendingRequest, "method" | "nonce">,
  ): boolean {
    if (response.method !== request.method) return false;
    return !response.ok || request.method !== "ping" ||
      (response.payload.nonce === request.nonce && isIsoTimestamp(response.payload.clientTime));
  }

  private pruneExpiredRequests(connection: ClientConnection): void {
    const now = Date.now();
    for (const [id, expired] of connection.expiredRequests) {
      if (expired.discardAt <= now) connection.expiredRequests.delete(id);
    }
  }

  private rememberExpiredRequest(
    connection: ClientConnection,
    id: string,
    request: Pick<PendingRequest, "method" | "nonce">,
  ): void {
    if (this.stopping || !this.connections.has(connection.socket)) return;
    this.pruneExpiredRequests(connection);
    while (connection.expiredRequests.size >= MAX_EXPIRED_REQUESTS_PER_CONNECTION) {
      const oldestId = connection.expiredRequests.keys().next().value;
      if (oldestId === undefined) break;
      connection.expiredRequests.delete(oldestId);
    }
    // Only correlation metadata is retained, never browser payloads/results.
    connection.expiredRequests.set(id, {
      method: request.method,
      nonce: request.nonce,
      discardAt: Date.now() + EXPIRED_REQUEST_RETENTION_MS,
    });
  }

  private rejectPendingForSocket(socket: WebSocket, code: string, message: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.socket === socket) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(new BridgeRequestError(code, message));
      }
    }
  }

  private handleClose(connection: ClientConnection, code = 1006, reason: unknown = "connection closed"): void {
    if (connection.closed) return;
    connection.closed = true;
    const wasAuthenticated = connection.authenticated;
    clearTimeout(connection.helloTimer);
    connection.expiredRequests.clear();
    connection.authenticated = false;
    if (connection.closeTimer) {
      clearTimeout(connection.closeTimer);
      connection.closeTimer = null;
    }
    this.connections.delete(connection.socket);
    if (this.activeConnection === connection) {
      this.activeConnection = null;
    }
    if (wasAuthenticated) {
      this.disconnectedAtMs = Date.now();
      this.disconnectedAt = diagnosticTimestamp(this.disconnectedAtMs);
    }
    this.recordClose(code, Buffer.isBuffer(reason) ? reason.toString("utf8") : reason);
    this.rejectPendingForSocket(
      connection.socket,
      "EXTENSION_DISCONNECTED",
      "extension disconnected",
    );
  }

  private sendSuccess(
    socket: WebSocket,
    request: Pick<BridgeRequest, "id" | "method">,
    payload: Record<string, unknown>,
  ): void {
    this.send(socket, createSuccessResponse(request, payload));
  }

  private sendError(
    socket: WebSocket,
    request: Pick<BridgeRequest, "id" | "method">,
    code: string,
    message: string,
  ): void {
    this.send(socket, createErrorResponse(request, code, message));
  }

  private sendErrorAndClose(
    connection: ClientConnection,
    request: Pick<BridgeRequest, "id" | "method">,
    code: string,
    message: string,
  ): void {
    try {
      this.sendError(connection.socket, request, code, message);
    } catch {
      // The close below still enforces the state transition if the peer is gone.
    }
    this.closeConnection(connection, 1008, "bridge request rejected");
  }

  private send(socket: WebSocket, message: BridgeMessage): void {
    if (socket.readyState !== WebSocket.OPEN) {
      throw new BridgeRequestError("EXTENSION_DISCONNECTED", "extension is not ready");
    }

    const encoded = encodeBridgeMessage(message);
    const bytes = Buffer.byteLength(encoded, "utf8");
    if (socket.bufferedAmount + bytes > this.maxBufferedOutputBytes) {
      throw new BridgeRequestError("OUTPUT_LIMIT", "bridge output buffer is full");
    }
    let totalBuffered = bytes;
    for (const connection of this.connections.values()) {
      if (connection.socket.readyState === WebSocket.OPEN) {
        totalBuffered += connection.socket.bufferedAmount;
      }
    }
    if (totalBuffered > this.maxBufferedOutputBytes) {
      throw new BridgeRequestError("OUTPUT_LIMIT", "bridge output buffer is full");
    }
    socket.send(encoded);
    this.recordSentMessage(message);
  }

  private closeConnection(connection: ClientConnection, code: number, reason: string): void {
    clearTimeout(connection.helloTimer);
    if (connection.socket.readyState === WebSocket.CLOSED) {
      this.handleClose(connection, code, reason);
      return;
    }

    try {
      if (connection.socket.readyState === WebSocket.OPEN || connection.socket.readyState === WebSocket.CONNECTING) {
        connection.socket.close(code, reason);
      } else if (connection.socket.readyState !== WebSocket.CLOSING) {
        this.terminateSocket(connection.socket);
        return;
      }
    } catch {
      this.terminateSocket(connection.socket);
      return;
    }

    if (!this.stopping && connection.closeTimer === null) {
      connection.closeTimer = setTimeout(() => {
        connection.closeTimer = null;
        if (connection.socket.readyState !== WebSocket.CLOSED) {
          this.terminateSocket(connection.socket);
        }
      }, SOCKET_CLOSE_GRACE_MS);
    }
  }

  private closeSocket(socket: WebSocket, code: number, reason: string): void {
    if (socket.readyState === WebSocket.CLOSED) {
      return;
    }
    try {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(code, reason);
      } else if (socket.readyState !== WebSocket.CLOSING) {
        this.terminateSocket(socket);
      }
    } catch {
      this.terminateSocket(socket);
    }
  }

  private terminateSocket(socket: WebSocket): void {
    try {
      if (socket.readyState !== WebSocket.CLOSED) {
        socket.terminate();
      }
    } catch {
      // The peer is already gone.
    }
  }

  private sendRequest(
    connection: ClientConnection,
    request: BridgeRequest,
    timeoutMs = this.timeoutFor(request.method),
  ): Promise<Record<string, unknown>> {
    if (this.stopping || !connection.authenticated || connection.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new BridgeRequestError("EXTENSION_NOT_CONNECTED", "extension is not ready"));
    }
    if (this.pending.size >= this.maxInflightRequests) {
      return Promise.reject(new BridgeRequestError("BRIDGE_BUSY", "bridge request capacity reached"));
    }

    let deadline: OperationDeadline;
    let remainingMs: number;
    try {
      const outerDeadline = OperationDeadline.after(timeoutMs);
      deadline = request.deadlineAt === undefined
        ? outerDeadline
        : new OperationDeadline(Math.min(new OperationDeadline(request.deadlineAt).deadlineAt, outerDeadline.deadlineAt));
      remainingMs = deadline.remainingMs("bridge_response");
    } catch (error) {
      if (error instanceof OperationDeadlineError) {
        return Promise.reject(new BridgeRequestError(
          error.code === "OPERATION_TIMEOUT" ? "BRIDGE_TIMEOUT" : error.code,
          error.code === "OPERATION_TIMEOUT" ? "extension request deadline has expired" : error.message,
          error.stage,
        ));
      }
      return Promise.reject(new BridgeRequestError("BRIDGE_REQUEST_FAILED", "unable to budget bridge request"));
    }

    const nonce = request.method === "ping" ? request.payload.nonce : null;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.pending.get(request.id);
        if (!current || current.socket !== connection.socket) {
          return;
        }
        this.pending.delete(request.id);
        this.rememberExpiredRequest(connection, request.id, current);
        this.recordErrorCode("BRIDGE_TIMEOUT", "extension did not answer in time");
        current.reject(new BridgeRequestError("BRIDGE_TIMEOUT", "extension did not answer in time", "bridge_response", undefined, this.traceFor(current)));
      }, remainingMs);
      const pending: PendingRequest = {
        socket: connection.socket,
        method: request.method,
        nonce,
        deadlineAt: deadline.deadlineAt,
        resolve,
        reject,
        timer,
        traceId: request.traceId ?? request.id,
        startedAt: performance.now(),
      };
      this.pending.set(request.id, pending);
      try {
        this.send(connection.socket, { ...request, deadlineAt: deadline.deadlineAt } as BridgeRequest);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(request.id);
        if (error instanceof BridgeRequestError) this.recordErrorCode(error.code, "unable to send bridge request");
        reject(error instanceof Error ? error : new BridgeRequestError("BRIDGE_REQUEST_FAILED", "unable to send bridge request"));
      }
    });
  }

  private timeoutFor(method: BridgeRequest["method"]): number {
    if (method in BRIDGE_REQUEST_TIMEOUTS) {
      return BRIDGE_REQUEST_TIMEOUTS[method as BridgeRequestTimeoutMethod];
    }
    return this.requestTimeoutMs;
  }
}
