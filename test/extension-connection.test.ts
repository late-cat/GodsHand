import { describe, expect, it, vi } from "vitest";
import {
  createRequest,
  encodeBridgeMessage,
  type BridgeMessage,
} from "../src/protocol.js";
import {
  CONNECTION_STATUS_KEY,
  DEFAULT_BRIDGE_URL,
  RECONNECT_ALARM_NAME,
  STORAGE_KEYS,
  validateBridgeUrl,
  type ExtensionStorageArea,
} from "../src/extension/settings.js";
import {
  ExtensionConnectionController,
  HEARTBEAT_INTERVAL_MS,
  MIN_RECONNECT_DELAY_MS,
  type ExtensionChromeApi,
  type SocketEventType,
  type SocketLike,
  type TimerScheduler,
} from "../src/extension/connection.js";

class FakeEvent<T> {
  private readonly listeners: Array<(value: T) => void> = [];

  public addListener(listener: (value: T) => void): void {
    this.listeners.push(listener);
  }

  public emit(value: T): void {
    for (const listener of [...this.listeners]) {
      listener(value);
    }
  }
}

class FakeStorage implements ExtensionStorageArea {
  public readonly values = new Map<string, unknown>();
  public trustedContextCalls = 0;

  public async get(keys?: unknown): Promise<Record<string, unknown>> {
    if (typeof keys === "string") {
      return { [keys]: this.values.get(keys) };
    }
    const result: Record<string, unknown> = {};
    if (typeof keys === "object" && keys !== null && !Array.isArray(keys)) {
      for (const [key, fallback] of Object.entries(keys)) {
        result[key] = this.values.has(key) ? this.values.get(key) : fallback;
      }
      return result;
    }
    for (const [key, value] of this.values) {
      result[key] = value;
    }
    return result;
  }

  public async set(items: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(items)) {
      this.values.set(key, value);
    }
  }

  public async setAccessLevel(): Promise<void> {
    this.trustedContextCalls += 1;
  }
}

interface ScheduledTask {
  id: number;
  due: number;
  callback: () => void;
}

class FakeTimers implements TimerScheduler {
  private nowValue = 0;
  private nextId = 1;
  private readonly tasks = new Map<number, ScheduledTask>();

  public setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.tasks.set(id, { id, due: this.nowValue + delayMs, callback });
    return id;
  }

  public clearTimeout(handle: unknown): void {
    if (typeof handle === "number") {
      this.tasks.delete(handle);
    }
  }

  public now(): number {
    return this.nowValue;
  }

  public random(): number {
    return 0.5;
  }

  public advanceBy(delayMs: number): void {
    const target = this.nowValue + delayMs;
    while (true) {
      const due = [...this.tasks.values()]
        .filter((task) => task.due <= target)
        .sort((left, right) => left.due - right.due || left.id - right.id)[0];
      if (due === undefined) {
        break;
      }
      this.tasks.delete(due.id);
      this.nowValue = due.due;
      due.callback();
    }
    this.nowValue = target;
  }
}

class FakeSocket implements SocketLike {
  public readyState = 0;
  public readonly sent: string[] = [];
  public closeCode: number | undefined;
  private readonly listeners = new Map<SocketEventType, Array<(event: { data: unknown }) => void>>();

  public addEventListener(type: SocketEventType, listener: (event: { data: unknown }) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  public send(data: string): void {
    this.sent.push(data);
  }

  public close(code?: number): void {
    this.closeCode = code;
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.emit("close", { data: undefined });
  }

  public open(): void {
    this.readyState = 1;
    this.emit("open", { data: undefined });
  }

  public receive(message: BridgeMessage): void {
    this.emit("message", { data: encodeBridgeMessage(message) });
  }

  private emit(type: SocketEventType, event: { data: unknown }): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

function createHarness(): {
  controller: ExtensionConnectionController;
  local: FakeStorage;
  session: FakeStorage;
  timers: FakeTimers;
  sockets: FakeSocket[];
  alarms: FakeEvent<{ name: string }>;
  alarmCreate: ReturnType<typeof vi.fn>;
} {
  const local = new FakeStorage();
  const session = new FakeStorage();
  local.values.set(STORAGE_KEYS.bridgeUrl, DEFAULT_BRIDGE_URL);
  local.values.set(STORAGE_KEYS.pairingToken, "phase-one-token-1234");
  local.values.set(STORAGE_KEYS.reconnectEnabled, true);
  local.values.set(STORAGE_KEYS.reconnectBlocked, false);
  const timers = new FakeTimers();
  const sockets: FakeSocket[] = [];
  const alarms = new FakeEvent<{ name: string }>();
  const alarmCreate = vi.fn(async () => undefined);
  const api: ExtensionChromeApi = {
    runtime: { id: "abcdefghijklmnopabcdefghijklmnop" },
    storage: { local, session },
    alarms: {
      create: alarmCreate,
      clear: vi.fn(async () => true),
      onAlarm: alarms,
    },
  };
  const controller = new ExtensionConnectionController({
    api,
    timers,
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  });
  return { controller, local, session, timers, sockets, alarms, alarmCreate };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function messageAt(socket: FakeSocket, index: number): BridgeMessage {
  return JSON.parse(socket.sent[index] ?? "") as BridgeMessage;
}

async function pair(socket: FakeSocket): Promise<BridgeMessage> {
  socket.open();
  const hello = messageAt(socket, 0);
  if (hello.kind !== "request" || hello.method !== "hello") {
    throw new Error("expected hello request");
  }
  socket.receive({
    kind: "response",
    id: hello.id,
    method: "hello",
    ok: true,
    payload: {
      protocolVersion: 1,
      sessionId: "session-1",
      serverName: "gods-hand-broker",
      capabilities: ["ping", "health"],
    },
  });
  await flush();
  return hello;
}

describe("MV3 extension connection hardening", () => {
  it("accepts only the fixed numeric loopback endpoint", () => {
    expect(validateBridgeUrl("ws://127.0.0.1:8765/bridge")).toBe(DEFAULT_BRIDGE_URL);
    expect(validateBridgeUrl("ws://localhost:8765/bridge")).toBeNull();
    expect(validateBridgeUrl("ws://127.0.0.1:8765/bridge?token=secret")).toBeNull();
    expect(validateBridgeUrl("ws://user:pass@127.0.0.1:8765/bridge")).toBeNull();
    expect(validateBridgeUrl("ws://127.0.0.1:8765/other")).toBeNull();
    expect(validateBridgeUrl("ws://127.0.0.1/bridge")).toBeNull();
  });

  it("validates the hello response and runs a nonce-matched JSON heartbeat", async () => {
    const harness = createHarness();
    await harness.controller.start();
    expect(harness.local.trustedContextCalls).toBe(1);
    expect(harness.sockets).toHaveLength(1);
    const socket = harness.sockets[0];
    if (socket === undefined) {
      throw new Error("socket was not created");
    }
    await pair(socket);

    harness.timers.advanceBy(HEARTBEAT_INTERVAL_MS);
    const heartbeat = messageAt(socket, 1);
    if (heartbeat.kind !== "request" || heartbeat.method !== "ping") {
      throw new Error("expected heartbeat ping");
    }
    socket.receive({
      kind: "response",
      id: heartbeat.id,
      method: "ping",
      ok: true,
      payload: { nonce: heartbeat.payload.nonce, clientTime: new Date(0).toISOString() },
    });
    await flush();

    const status = await harness.session.get({ [CONNECTION_STATUS_KEY]: null });
    expect(status[CONNECTION_STATUS_KEY]).toMatchObject({
      state: "connected",
      extensionId: "abcdefghijklmnopabcdefghijklmnop",
      sessionId: "session-1",
    });
    expect(JSON.stringify(status)).not.toContain("phase-one-token-1234");
  });

  it("blocks an invalid hello payload and a mismatched heartbeat nonce", async () => {
    const invalidHelloHarness = createHarness();
    await invalidHelloHarness.controller.start();
    const invalidHelloSocket = invalidHelloHarness.sockets[0];
    if (invalidHelloSocket === undefined) {
      throw new Error("socket was not created");
    }
    invalidHelloSocket.open();
    const hello = messageAt(invalidHelloSocket, 0);
    if (hello.kind !== "request") {
      throw new Error("expected hello request");
    }
    invalidHelloSocket.receive({
      kind: "response",
      id: hello.id,
      method: "hello",
      ok: true,
      payload: {
        protocolVersion: 2,
        sessionId: "session-1",
        serverName: "gods-hand-broker",
        capabilities: ["ping", "health"],
      },
    });
    await flush();
    expect((await invalidHelloHarness.local.get({ [STORAGE_KEYS.reconnectBlocked]: false }))[STORAGE_KEYS.reconnectBlocked]).toBe(true);

    const heartbeatHarness = createHarness();
    await heartbeatHarness.controller.start();
    const heartbeatSocket = heartbeatHarness.sockets[0];
    if (heartbeatSocket === undefined) {
      throw new Error("socket was not created");
    }
    await pair(heartbeatSocket);
    heartbeatHarness.timers.advanceBy(HEARTBEAT_INTERVAL_MS);
    const heartbeat = messageAt(heartbeatSocket, 1);
    if (heartbeat.kind !== "request" || heartbeat.method !== "ping") {
      throw new Error("expected heartbeat ping");
    }
    heartbeatSocket.receive({
      kind: "response",
      id: heartbeat.id,
      method: "ping",
      ok: true,
      payload: { nonce: "wrong-nonce", clientTime: new Date(0).toISOString() },
    });
    await flush();
    expect((await heartbeatHarness.local.get({ [STORAGE_KEYS.reconnectBlocked]: false }))[STORAGE_KEYS.reconnectBlocked]).toBe(true);
  });

  it("blocks authentication/protocol rejection until the user reconnects", async () => {
    const harness = createHarness();
    await harness.controller.start();
    const socket = harness.sockets[0];
    if (socket === undefined) {
      throw new Error("socket was not created");
    }
    socket.open();
    const hello = messageAt(socket, 0);
    if (hello.kind !== "request") {
      throw new Error("expected hello request");
    }
    socket.receive({
      kind: "response",
      id: hello.id,
      method: "hello",
      ok: false,
      error: { code: "AUTH_FAILED", message: "rejected" },
    });
    await flush();

    expect((await harness.local.get({ [STORAGE_KEYS.reconnectBlocked]: false }))[STORAGE_KEYS.reconnectBlocked]).toBe(true);
    expect((await harness.session.get({ [CONNECTION_STATUS_KEY]: null }))[CONNECTION_STATUS_KEY]).toMatchObject({
      state: "blocked",
      reason: "authentication",
    });
    harness.timers.advanceBy(60_000);
    expect(harness.sockets).toHaveLength(1);

    await harness.controller.connectNow();
    expect((await harness.local.get({ [STORAGE_KEYS.reconnectBlocked]: true }))[STORAGE_KEYS.reconnectBlocked]).toBe(false);
    expect(harness.sockets).toHaveLength(2);
  });

  it("reconnects with bounded jitter and leaves an alarms wakeup", async () => {
    const harness = createHarness();
    await harness.controller.start();
    const socket = harness.sockets[0];
    if (socket === undefined) {
      throw new Error("socket was not created");
    }
    await pair(socket);
    socket.close(1006);
    await flush();
    expect(harness.alarmCreate).toHaveBeenCalledWith(RECONNECT_ALARM_NAME, {
      delayInMinutes: expect.any(Number),
    });
    const alarmDelay = harness.alarmCreate.mock.calls[0]?.[1].delayInMinutes as number;
    expect(alarmDelay).toBeGreaterThanOrEqual(0.5);
    expect(harness.sockets).toHaveLength(1);

    harness.timers.advanceBy(MIN_RECONNECT_DELAY_MS - 1);
    expect(harness.sockets).toHaveLength(1);
    harness.timers.advanceBy(1);
    await flush();
    expect(harness.sockets).toHaveLength(2);
  });

  it("disconnects without reconnecting and ignores stale socket events", async () => {
    const harness = createHarness();
    await harness.controller.start();
    const first = harness.sockets[0];
    if (first === undefined) {
      throw new Error("socket was not created");
    }
    await harness.controller.disconnect();
    expect(first.closeCode).toBe(1000);
    harness.timers.advanceBy(60_000);
    expect(harness.sockets).toHaveLength(1);
    expect((await harness.local.get({ [STORAGE_KEYS.reconnectEnabled]: true }))[STORAGE_KEYS.reconnectEnabled]).toBe(false);

    await harness.controller.connectNow();
    const second = harness.sockets[1];
    if (second === undefined) {
      throw new Error("second socket was not created");
    }
    first.open();
    expect(first.sent).toHaveLength(0);
    await pair(second);
    expect(second.sent).toHaveLength(1);

    const newUrl = "ws://127.0.0.1:9876/bridge";
    await harness.local.set({ [STORAGE_KEYS.bridgeUrl]: newUrl });
    await harness.controller.configurationUpdated();
    const third = harness.sockets[2];
    if (third === undefined) {
      throw new Error("third socket was not created");
    }
    second.open();
    expect(second.sent).toHaveLength(1);
    expect((await harness.local.get({ [STORAGE_KEYS.bridgeUrl]: "" }))[STORAGE_KEYS.bridgeUrl]).toBe(newUrl);
    expect(third.readyState).toBe(0);
  });

  it("responds to a broker ping with the same nonce", async () => {
    const harness = createHarness();
    await harness.controller.start();
    const socket = harness.sockets[0];
    if (socket === undefined) {
      throw new Error("socket was not created");
    }
    await pair(socket);
    const request = createRequest("ping", { nonce: "broker-nonce" });
    socket.receive(request);
    const response = messageAt(socket, 1);
    expect(response).toMatchObject({
      kind: "response",
      id: request.id,
      method: "ping",
      ok: true,
      payload: { nonce: "broker-nonce" },
    });
  });
});
