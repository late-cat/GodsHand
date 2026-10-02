import {
  createErrorResponse,
  createRequest,
  encodeBridgeMessage,
  parseBridgeMessage,
  type BridgeMessage,
  type BridgeRequest,
  type BridgeResponse,
} from "../protocol.js";
import {
  CONNECTION_STATUS_KEY,
  isNonEmptyString,
  isSafeBridgeUrl,
  readExtensionSettings,
  RECONNECT_ALARM_NAME,
  STORAGE_KEYS,
  type ExtensionSettings,
  type ExtensionStorageArea,
} from "./settings.js";

export const CONNECT_TIMEOUT_MS = 5_000;
export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_TIMEOUT_MS = 5_000;
export const MIN_RECONNECT_DELAY_MS = 250;
export const MAX_RECONNECT_DELAY_MS = 30_000;

const SOCKET_OPEN = 1;

export type ConnectionState =
  | "disabled"
  | "needs-configuration"
  | "connecting"
  | "connected"
  | "disconnected"
  | "blocked";

export type ConnectionStatusReason = "configuration" | "transport" | "authentication" | "protocol" | "disabled";

export interface ConnectionStatus {
  state: ConnectionState;
  extensionId: string;
  sessionId?: string;
  reason?: ConnectionStatusReason;
}

export interface ExtensionEvent<T> {
  addListener(listener: (value: T) => void): void;
}

export interface ExtensionChromeApi {
  runtime: { id: string };
  storage: {
    local: ExtensionStorageArea;
    session: ExtensionStorageArea;
  };
  alarms: {
    create(name: string, info: { delayInMinutes: number }): Promise<void>;
    clear(name: string): Promise<boolean>;
    onAlarm: ExtensionEvent<{ name: string }>;
  };
}

export interface SocketMessageEvent {
  data: unknown;
}

export type SocketEventType = "open" | "message" | "error" | "close";

export interface SocketLike {
  readonly readyState: number;
  addEventListener(type: SocketEventType, listener: (event: SocketMessageEvent) => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string) => SocketLike;

export interface TimerScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
  random(): number;
}

export interface ConnectionControllerOptions {
  api: ExtensionChromeApi;
  socketFactory?: SocketFactory;
  timers?: TimerScheduler;
}

interface SocketRecord {
  generation: number;
  socket: SocketLike;
  configRevision: number;
  active: boolean;
  phase: "connecting" | "handshake" | "connected";
  handshakeRequestId?: string;
  connectTimer?: unknown;
  handshakeTimer?: unknown;
  heartbeatTimer?: unknown;
  heartbeatDeadline?: unknown;
  heartbeat?: { id: string; nonce: string };
  sessionId?: string;
}

const defaultTimers: TimerScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
  random: () => Math.random(),
};

function defaultSocketFactory(url: string): SocketLike {
  return new globalThis.WebSocket(url) as unknown as SocketLike;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || Number.isNaN(Date.parse(value))) {
    return false;
  }
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

export function isValidHelloResponsePayload(payload: unknown): boolean {
  if (!isRecord(payload)) {
    return false;
  }
  const capabilities = payload.capabilities;
  return (
    payload.protocolVersion === 1 &&
    isNonEmptyString(payload.sessionId, 128) &&
    payload.serverName === "gods-hand-broker" &&
    Array.isArray(capabilities) &&
    capabilities.every((capability) => typeof capability === "string") &&
    capabilities.includes("ping") &&
    capabilities.includes("health")
  );
}

export function isValidPingResponsePayload(payload: unknown, expectedNonce: string): boolean {
  if (!isRecord(payload)) {
    return false;
  }
  return payload.nonce === expectedNonce && isIsoDate(payload.clientTime);
}

function isSocketOpen(socket: SocketLike): boolean {
  return socket.readyState === SOCKET_OPEN;
}

function hasPromise(value: unknown): value is PromiseLike<unknown> {
  return isRecord(value) && typeof value.then === "function";
}

export class ExtensionConnectionController {
  private readonly api: ExtensionChromeApi;
  private readonly socketFactory: SocketFactory;
  private readonly timers: TimerScheduler;
  private readonly extensionId: string;
  private record: SocketRecord | null = null;
  private settings: ExtensionSettings | null = null;
  private startPromise: Promise<void> | null = null;
  private attemptInFlight = false;
  private reconnectTimer: unknown | null = null;
  private reconnectAttempt = 0;
  private generation = 0;
  private configRevision = 0;
  private statusWriteChain: Promise<void> = Promise.resolve();
  private localWriteChain: Promise<void> = Promise.resolve();
  private status: ConnectionStatus;

  public constructor(options: ConnectionControllerOptions) {
    this.api = options.api;
    this.socketFactory = options.socketFactory ?? defaultSocketFactory;
    this.timers = options.timers ?? defaultTimers;
    this.extensionId = options.api.runtime.id;
    this.status = { state: "disconnected", extensionId: this.extensionId };

    this.api.alarms.onAlarm.addListener((alarm) => {
      this.runEvent(() => this.handleAlarm(alarm.name));
    });
  }

  public start(): Promise<void> {
    if (this.startPromise === null) {
      this.startPromise = this.initialize();
    }
    return this.startPromise;
  }

  public async connectNow(): Promise<void> {
    await this.start();
    this.configRevision += 1;
    this.reconnectAttempt = 0;
    this.clearReconnectSchedule();
    this.retireCurrentSocket(1000, "user reconnect");

    await this.persistLocalState({
      [STORAGE_KEYS.reconnectEnabled]: true,
      [STORAGE_KEYS.reconnectBlocked]: false,
    });
    const settings = await this.readSettingsSafely();
    if (settings === null) {
      this.publishStatus("needs-configuration", "configuration");
      return;
    }
    settings.reconnectEnabled = true;
    settings.reconnectBlocked = false;
    this.settings = settings;
    await this.connectIfEligible();
  }

  public async disconnect(): Promise<void> {
    await this.start();
    this.configRevision += 1;
    this.clearReconnectSchedule();
    this.retireCurrentSocket(1000, "user disconnected");
    this.reconnectAttempt = 0;
    if (this.settings !== null) {
      this.settings.reconnectEnabled = false;
      this.settings.reconnectBlocked = false;
    }
    await this.persistLocalState({
      [STORAGE_KEYS.reconnectEnabled]: false,
      [STORAGE_KEYS.reconnectBlocked]: false,
    });
    this.publishStatus("disabled", "disabled");
  }

  /** Called after the options page saves a URL or replacement token. */
  public async configurationUpdated(): Promise<void> {
    await this.start();
    this.configRevision += 1;
    this.clearReconnectSchedule();
    this.retireCurrentSocket(1000, "configuration changed");
    this.reconnectAttempt = 0;
    await this.persistLocalState({ [STORAGE_KEYS.reconnectBlocked]: false });

    const settings = await this.readSettingsSafely();
    if (settings === null) {
      this.publishStatus("needs-configuration", "configuration");
      return;
    }
    settings.reconnectBlocked = false;
    this.settings = settings;
    await this.connectIfEligible();
  }

  private async initialize(): Promise<void> {
    await this.setTrustedContext();
    const settings = await this.readSettingsSafely();
    if (settings === null) {
      this.publishStatus("needs-configuration", "configuration");
      return;
    }
    this.settings = settings;

    if (!settings.reconnectEnabled) {
      this.publishStatus("disabled", "disabled");
      return;
    }
    if (settings.reconnectBlocked) {
      this.publishStatus("blocked", "authentication");
      return;
    }
    await this.connectIfEligible();
  }

  private async setTrustedContext(): Promise<void> {
    if (this.api.storage.local.setAccessLevel === undefined) {
      return;
    }
    try {
      await this.api.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    } catch {
      // Older test doubles may not implement access-level changes. Chrome 120+
      // supports the call, and no secret is moved into another storage area.
    }
  }

  private async readSettingsSafely(): Promise<ExtensionSettings | null> {
    try {
      return await readExtensionSettings(this.api.storage.local);
    } catch {
      return null;
    }
  }

  private async connectIfEligible(): Promise<void> {
    const settings = this.settings;
    if (
      settings === null ||
      !settings.reconnectEnabled ||
      settings.reconnectBlocked ||
      this.record !== null ||
      this.attemptInFlight
    ) {
      if (settings?.reconnectEnabled === false) {
        this.publishStatus("disabled", "disabled");
      } else if (settings?.reconnectBlocked === true) {
        this.publishStatus("blocked", "authentication");
      }
      return;
    }

    if (settings.pairingToken.length === 0 || !isSafeBridgeUrl(settings.bridgeUrl)) {
      this.publishStatus("needs-configuration", "configuration");
      return;
    }

    const revision = this.configRevision;
    this.attemptInFlight = true;
    this.publishStatus("connecting");

    try {
      if (revision !== this.configRevision) {
        return;
      }

      const candidate = this.socketFactory(settings.bridgeUrl);
      const record: SocketRecord = {
        generation: ++this.generation,
        socket: candidate,
        configRevision: revision,
        active: true,
        phase: "connecting",
      };
      this.record = record;
      this.installSocketListeners(record);
      record.connectTimer = this.timers.setTimeout(() => {
        this.runEvent(() => this.handleConnectDeadline(record));
      }, CONNECT_TIMEOUT_MS);

      if (isSocketOpen(candidate)) {
        this.runEvent(() => this.handleOpen(record));
      }
    } catch {
      if (revision === this.configRevision) {
        this.publishStatus("disconnected", "transport");
        this.scheduleReconnect();
      }
    } finally {
      this.attemptInFlight = false;
    }
  }

  private installSocketListeners(record: SocketRecord): void {
    record.socket.addEventListener("open", () => {
      this.runEvent(() => this.handleOpen(record));
    });
    record.socket.addEventListener("message", (event) => {
      this.runEvent(() => this.handleMessage(record, event.data));
    });
    record.socket.addEventListener("error", () => {
      // The close event or the connect deadline owns recovery. Error events
      // do not contain useful, secret-free diagnostics for the status view.
    });
    record.socket.addEventListener("close", () => {
      this.runEvent(() => this.handleClose(record));
    });
  }

  private handleOpen(record: SocketRecord): void {
    if (!this.isCurrent(record) || record.phase !== "connecting") {
      return;
    }
    this.clearRecordTimer(record, "connectTimer");
    record.phase = "handshake";
    const hello = createRequest("hello", {
      protocolVersion: 1,
      clientType: "extension",
      clientId: this.extensionId,
      token: this.settings?.pairingToken ?? "",
      capabilities: ["phase1.ping"],
    });
    record.handshakeRequestId = hello.id;
    record.handshakeTimer = this.timers.setTimeout(() => {
      this.runEvent(() => this.handleHandshakeDeadline(record));
    }, HANDSHAKE_TIMEOUT_MS);
    this.trySend(record, hello);
  }

  private handleConnectDeadline(record: SocketRecord): void {
    if (!this.isCurrent(record) || record.phase !== "connecting") {
      return;
    }
    this.transportFailure(record, "connect deadline");
  }

  private handleHandshakeDeadline(record: SocketRecord): void {
    if (!this.isCurrent(record) || record.phase !== "handshake") {
      return;
    }
    this.transportFailure(record, "handshake deadline");
  }

  private handleMessage(record: SocketRecord, rawData: unknown): void {
    if (!this.isCurrent(record) || typeof rawData !== "string") {
      if (this.isCurrent(record)) {
        this.protocolFailure(record, "non-text bridge message");
      }
      return;
    }

    let message: BridgeMessage;
    try {
      message = parseBridgeMessage(rawData);
    } catch {
      this.protocolFailure(record, "invalid bridge message");
      return;
    }

    if (message.kind === "response") {
      this.handleResponse(record, message);
      return;
    }
    this.handleRequest(record, message);
  }

  private handleResponse(record: SocketRecord, response: BridgeResponse): void {
    if (!this.isCurrent(record)) {
      return;
    }

    if (record.phase === "handshake" && response.id === record.handshakeRequestId) {
      this.clearRecordTimer(record, "handshakeTimer");
      if (response.method !== "hello" || !response.ok || !isValidHelloResponsePayload(response.payload)) {
        this.authenticationFailure(record);
        return;
      }

      record.phase = "connected";
      record.sessionId = response.payload.sessionId as string;
      this.reconnectAttempt = 0;
      this.clearReconnectSchedule();
      this.publishStatus("connected", undefined, record.sessionId);
      this.scheduleHeartbeat(record);
      return;
    }

    const heartbeat = record.heartbeat;
    if (record.phase === "connected" && heartbeat !== undefined && response.id === heartbeat.id) {
      this.clearRecordTimer(record, "heartbeatDeadline");
      if (
        response.method !== "ping" ||
        !response.ok ||
        !isValidPingResponsePayload(response.payload, heartbeat.nonce)
      ) {
        this.protocolFailure(record, "invalid heartbeat response");
        return;
      }
      delete record.heartbeat;
      this.scheduleHeartbeat(record);
    }
  }

  private handleRequest(record: SocketRecord, request: BridgeRequest): void {
    if (!this.isCurrent(record)) {
      return;
    }
    if (record.phase !== "connected" || request.method !== "ping") {
      this.trySend(record, createErrorResponse(request, "AUTH_REQUIRED", "extension is not paired"));
      this.protocolFailure(record, "unexpected bridge request");
      return;
    }

    this.trySend(record, {
      kind: "response",
      id: request.id,
      method: "ping",
      ok: true,
      payload: {
        nonce: request.payload.nonce,
        clientTime: new Date(this.timers.now()).toISOString(),
      },
    });
  }

  private scheduleHeartbeat(record: SocketRecord): void {
    if (!this.isCurrent(record) || record.phase !== "connected") {
      return;
    }
    this.clearRecordTimer(record, "heartbeatTimer");
    record.heartbeatTimer = this.timers.setTimeout(() => {
      this.runEvent(() => this.sendHeartbeat(record));
    }, HEARTBEAT_INTERVAL_MS);
  }

  private sendHeartbeat(record: SocketRecord): void {
    if (!this.isCurrent(record) || record.phase !== "connected") {
      return;
    }
    const nonce = this.createNonce();
    const ping = createRequest("ping", { nonce });
    record.heartbeat = { id: ping.id, nonce };
    record.heartbeatDeadline = this.timers.setTimeout(() => {
      this.runEvent(() => this.handleHeartbeatDeadline(record));
    }, HEARTBEAT_TIMEOUT_MS);
    this.trySend(record, ping);
  }

  private handleHeartbeatDeadline(record: SocketRecord): void {
    if (!this.isCurrent(record) || record.phase !== "connected") {
      return;
    }
    this.transportFailure(record, "heartbeat deadline");
  }

  private createNonce(): string {
    try {
      return globalThis.crypto.randomUUID();
    } catch {
      return `${this.extensionId}-${this.timers.now()}-${Math.floor(this.timers.random() * 1_000_000)}`;
    }
  }

  private handleClose(record: SocketRecord): void {
    if (!this.isCurrent(record)) {
      return;
    }
    const shouldReconnect = this.shouldReconnect();
    this.retireRecord(record);
    if (shouldReconnect) {
      this.publishStatus("disconnected", "transport");
      this.scheduleReconnect();
    } else if (this.settings?.reconnectEnabled === false) {
      this.publishStatus("disabled", "disabled");
    }
  }

  private handleAlarm(name: string): void {
    if (name !== RECONNECT_ALARM_NAME) {
      return;
    }
    this.clearReconnectTimerOnly();
    if (!this.shouldReconnect()) {
      return;
    }
    void this.connectIfEligible().catch(() => {
      this.publishStatus("disconnected", "transport");
      this.scheduleReconnect();
    });
  }

  private authenticationFailure(record: SocketRecord): void {
    this.protocolFailure(record, "authentication or protocol rejection", "authentication");
  }

  private protocolFailure(
    record: SocketRecord,
    _reason: string,
    statusReason: ConnectionStatusReason = "protocol",
  ): void {
    if (!this.isCurrent(record)) {
      return;
    }
    if (this.settings !== null) {
      this.settings.reconnectBlocked = true;
    }
    void this.persistLocalState({
      [STORAGE_KEYS.reconnectEnabled]: true,
      [STORAGE_KEYS.reconnectBlocked]: true,
    });
    this.clearReconnectSchedule();
    this.publishStatus("blocked", statusReason);
    this.retireRecord(record, 1008, "bridge rejected connection");
  }

  private transportFailure(record: SocketRecord, _reason: string): void {
    if (!this.isCurrent(record)) {
      return;
    }
    const shouldReconnect = this.shouldReconnect();
    this.retireRecord(record, 1001, "bridge unavailable");
    if (shouldReconnect) {
      this.publishStatus("disconnected", "transport");
      this.scheduleReconnect();
    }
  }

  private trySend(record: SocketRecord, message: BridgeMessage): boolean {
    if (!this.isCurrent(record) || !isSocketOpen(record.socket)) {
      return false;
    }
    try {
      record.socket.send(encodeBridgeMessage(message));
      return true;
    } catch {
      this.transportFailure(record, "send failed");
      return false;
    }
  }

  private isCurrent(record: SocketRecord): boolean {
    return record.active && this.record === record && record.generation === this.generation;
  }

  private retireCurrentSocket(code: number, reason: string): void {
    const record = this.record;
    if (record !== null) {
      this.retireRecord(record, code, reason);
    }
  }

  private retireRecord(record: SocketRecord, code?: number, reason?: string): void {
    if (!record.active) {
      return;
    }
    record.active = false;
    this.clearRecordTimers(record);
    if (this.record === record) {
      this.record = null;
    }
    try {
      record.socket.close(code, reason);
    } catch {
      // A failed close is already represented by the retired generation.
    }
  }

  private clearRecordTimers(record: SocketRecord): void {
    this.clearRecordTimer(record, "connectTimer");
    this.clearRecordTimer(record, "handshakeTimer");
    this.clearRecordTimer(record, "heartbeatTimer");
    this.clearRecordTimer(record, "heartbeatDeadline");
  }

  private clearRecordTimer(record: SocketRecord, key: "connectTimer" | "handshakeTimer" | "heartbeatTimer" | "heartbeatDeadline"): void {
    const handle = record[key];
    if (handle !== undefined) {
      this.timers.clearTimeout(handle);
      delete record[key];
    }
  }

  private shouldReconnect(): boolean {
    return this.settings?.reconnectEnabled === true && this.settings.reconnectBlocked === false;
  }

  private scheduleReconnect(): void {
    if (!this.shouldReconnect() || this.reconnectTimer !== null) {
      return;
    }

    const exponent = Math.min(this.reconnectAttempt, 8);
    const baseDelay = Math.min(MAX_RECONNECT_DELAY_MS, MIN_RECONNECT_DELAY_MS * 2 ** exponent);
    const random = Math.min(1, Math.max(0, this.timers.random()));
    const jitteredDelay = Math.round(baseDelay * (0.8 + random * 0.4));
    const delay = Math.min(MAX_RECONNECT_DELAY_MS, Math.max(MIN_RECONNECT_DELAY_MS, jitteredDelay));
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 8);

    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectIfEligible().catch(() => {
        this.publishStatus("disconnected", "transport");
        this.scheduleReconnect();
      });
    }, delay);

    void Promise.resolve()
      .then(() =>
        this.api.alarms.create(RECONNECT_ALARM_NAME, {
          // Chrome 120 guarantees alarms are retained and honored at this
          // minimum cadence; the in-memory timer gives quicker retries while
          // the worker remains alive.
          delayInMinutes: Math.max(0.5, delay / 60_000),
        }),
      )
      .catch(() => undefined);
  }

  private clearReconnectTimerOnly(): void {
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearReconnectSchedule(): void {
    this.clearReconnectTimerOnly();
    void Promise.resolve(this.api.alarms.clear(RECONNECT_ALARM_NAME)).catch(() => undefined);
  }

  private persistLocalState(items: Record<string, unknown>): Promise<void> {
    const operation = this.localWriteChain.then(() => this.api.storage.local.set(items));
    this.localWriteChain = operation.catch(() => undefined);
    return operation.catch(() => undefined);
  }

  private publishStatus(
    state: ConnectionState,
    reason?: ConnectionStatusReason,
    sessionId?: string,
  ): void {
    const next: ConnectionStatus = { state, extensionId: this.extensionId };
    if (reason !== undefined) {
      next.reason = reason;
    }
    if (sessionId !== undefined) {
      next.sessionId = sessionId;
    }
    this.status = next;
    const snapshot = { ...next };
    const operation = this.statusWriteChain.then(() =>
      this.api.storage.session.set({ [CONNECTION_STATUS_KEY]: snapshot }),
    );
    this.statusWriteChain = operation.catch(() => undefined);
  }

  private runEvent(action: () => unknown): void {
    try {
      const result = action();
      if (hasPromise(result)) {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      const record = this.record;
      if (record !== null) {
        this.transportFailure(record, "event handler failed");
      }
    }
  }
}
