import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  createRequest,
  createSuccessResponse,
  encodeBridgeMessage,
  parseBridgeMessage,
  type BridgeMessage,
  type BridgeResponse,
} from "../src/protocol.js";
import { BridgeServer, type BridgeServerOptions } from "../src/bridge.js";

const extensionId = "abcdefghijklmnopabcdefghijklmnop";
const extensionOrigin = `chrome-extension://${extensionId}`;
const pairingToken = "phase-one-hardening-token";
const logger = { info: () => undefined, warn: () => undefined };
const servers: BridgeServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function createServer(options: Partial<BridgeServerOptions> = {}): BridgeServer {
  const server = new BridgeServer({
    port: 0,
    pairingToken,
    allowedOrigins: [extensionOrigin],
    logger,
    ...options,
  });
  servers.push(server);
  return server;
}

async function openClient(
  server: BridgeServer,
  options: { origin?: string; host?: string } = {},
): Promise<WebSocket> {
  if (server.health().port === 0) {
    await server.start();
  }
  const client = new WebSocket(`ws://127.0.0.1:${server.health().port}/bridge`, {
    origin: options.origin ?? extensionOrigin,
    ...(options.host === undefined ? {} : { headers: { Host: options.host } }),
  });
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      client.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      client.off("open", onOpen);
      reject(error);
    };
    client.once("open", onOpen);
    client.once("error", onError);
  });
  return client;
}

async function rejectedClient(
  server: BridgeServer,
  options: { origin?: string; host?: string } = {},
): Promise<WebSocket> {
  await server.start();
  const client = new WebSocket(`ws://127.0.0.1:${server.health().port}/bridge`, {
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.host === undefined ? {} : { headers: { Host: options.host } }),
  });
  await new Promise<void>((resolve) => {
    const finish = () => resolve();
    client.once("error", finish);
    client.once("close", finish);
    client.once("open", () => client.close());
  });
  client.on("error", () => undefined);
  return client;
}

function nextMessage(client: WebSocket, timeoutMs = 500): Promise<BridgeMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for bridge message")), timeoutMs);
    const onMessage = (data: WebSocket.RawData) => {
      clearTimeout(timer);
      try {
        resolve(parseBridgeMessage(data.toString()));
      } catch (error) {
        reject(error);
      }
    };
    client.once("message", onMessage);
  });
}

function waitForClose(client: WebSocket, timeoutMs = 800): Promise<number> {
  if (client.readyState === WebSocket.CLOSED) {
    return Promise.resolve(1000);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for socket close")), timeoutMs);
    client.once("error", () => undefined);
    client.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function pairClient(client: WebSocket, token = pairingToken, clientId = extensionId): Promise<BridgeResponse> {
  const hello = createRequest("hello", {
    protocolVersion: 1,
    clientType: "extension",
    clientId,
    token,
    capabilities: ["phase1.ping"],
  });
  client.send(encodeBridgeMessage(hello));
  const response = await nextMessage(client);
  expect(response.kind).toBe("response");
  if (response.kind !== "response") {
    throw new Error("expected a response");
  }
  return response;
}

function respondToPing(client: WebSocket, transform: (request: Extract<BridgeMessage, { kind: "request" }>) => Record<string, unknown>): void {
  client.on("message", (data: WebSocket.RawData) => {
    const message = parseBridgeMessage(data.toString());
    if (message.kind === "request" && message.method === "ping") {
      client.send(encodeBridgeMessage(createSuccessResponse(message, transform(message))));
    }
  });
}

function httpGet(
  port: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1",
      port,
      path: "/healthz",
      method: "GET",
      headers,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end();
  });
}

async function openStalledRawWebSocket(server: BridgeServer): Promise<import("node:net").Socket> {
  await server.start();
  const port = server.health().port;
  const socket = createConnection(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const key = createHash("sha256").update("phase1-stalled-peer").digest("base64").slice(0, 22);
  socket.write(
    `GET /bridge HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nOrigin: ${extensionOrigin}\r\n\r\n`,
  );
  await new Promise<void>((resolve, reject) => {
    let response = "";
    const onData = (chunk: Buffer) => {
      response += chunk.toString("utf8");
      if (response.includes("\r\n\r\n")) {
        socket.off("data", onData);
        resolve();
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
  return socket;
}

describe("bridge transport hardening", () => {
  it("rejects missing, non-extension, and wrong-host WebSocket upgrades", async () => {
    const server = createServer();
    const missingOrigin = await rejectedClient(server);
    const badOrigin = await rejectedClient(server, { origin: "https://evil.example" });
    const badHost = await rejectedClient(server, { origin: extensionOrigin, host: `localhost:${server.health().port}` });
    expect(missingOrigin.readyState).not.toBe(WebSocket.OPEN);
    expect(badOrigin.readyState).not.toBe(WebSocket.OPEN);
    expect(badHost.readyState).not.toBe(WebSocket.OPEN);
  });

  it("validates HTTP Host and optional Origin while allowing originless local health", async () => {
    const server = createServer();
    await server.start();
    const port = server.health().port;
    expect((await httpGet(port)).status).toBe(200);
    expect((await httpGet(port, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await httpGet(port, { Host: `localhost:${port}` })).status).toBe(400);
    expect((await httpGet(port, { Origin: extensionOrigin, Host: `127.0.0.1:${port}` })).status).toBe(200);
  });

  it("rejects invalid credentials, binds client identity, and expires idle handshakes", async () => {
    const server = createServer({ helloTimeoutMs: 35 });
    const wrongTokenClient = await openClient(server);
    const wrongTokenResponse = await pairClient(wrongTokenClient, "wrong-token-123456");
    expect(wrongTokenResponse).toMatchObject({ kind: "response", ok: false, error: { code: "AUTH_FAILED" } });
    await waitForClose(wrongTokenClient);

    const wrongIdClient = await openClient(server);
    const wrongIdResponse = await pairClient(wrongIdClient, pairingToken, "not-the-origin-id");
    expect(wrongIdResponse).toMatchObject({ kind: "response", ok: false, error: { code: "CLIENT_ID_MISMATCH" } });
    await waitForClose(wrongIdClient);

    const idleClient = await openClient(server);
    expect(await waitForClose(idleClient)).toBe(1008);
  });

  it("keeps one authenticated client and keeps health secret-free", async () => {
    const server = createServer();
    const first = await openClient(server);
    const helloResponse = await pairClient(first);
    expect(helloResponse.ok).toBe(true);
    const sessionId = helloResponse.ok && typeof helloResponse.payload.sessionId === "string"
      ? helloResponse.payload.sessionId
      : "";

    const second = await openClient(server);
    const busyResponse = await pairClient(second);
    expect(busyResponse).toMatchObject({ kind: "response", ok: false, error: { code: "BUSY" } });
    await waitForClose(second);
    expect(server.health().connected).toBe(true);

    const health = await httpGet(server.health().port);
    expect(health.status).toBe(200);
    const body = JSON.parse(health.body) as Record<string, unknown>;
    expect(body).not.toHaveProperty("sessionId");
    expect(body).not.toHaveProperty("clientId");
    expect(body).not.toHaveProperty("origin");
    expect(body).not.toHaveProperty("url");
    expect(body).not.toHaveProperty("pairingToken");
    expect(health.body).not.toContain(pairingToken);
    expect(health.body).not.toContain(extensionId);
    expect(health.body).not.toContain(sessionId);
  });

  it("returns a checked ping with client time and round trip duration", async () => {
    const server = createServer();
    const client = await openClient(server);
    await pairClient(client);
    respondToPing(client, (request) => ({
      nonce: request.payload.nonce,
      clientTime: new Date().toISOString(),
    }));

    const result = await server.pingExtension();
    expect(result.connected).toBe(true);
    expect(result.nonce).toBeTypeOf("string");
    expect(result.clientTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.roundTripMs).toBeGreaterThanOrEqual(0);
    expect(result).not.toHaveProperty("serverTime");
  });

  it("rejects ping nonce, method, and time mismatches without exposing remote errors", async () => {
    const server = createServer({ requestTimeoutMs: 100 });
    const client = await openClient(server);
    await pairClient(client);
    client.on("message", (data: WebSocket.RawData) => {
      const message = parseBridgeMessage(data.toString());
      if (message.kind === "request" && message.method === "ping") {
        client.send(encodeBridgeMessage({
          kind: "response",
          id: message.id,
          method: "hello",
          ok: true,
          payload: { nonce: "wrong", clientTime: "not-a-time", secret: pairingToken },
        }));
      }
    });
    const result = await server.pingExtension();
    expect(result).toEqual({ connected: false, errorCode: "RESPONSE_MISMATCH" });
    await waitForClose(client);

    const secondServer = createServer({ requestTimeoutMs: 25 });
    const secondClient = await openClient(secondServer);
    await pairClient(secondClient);
    const timeoutResult = await secondServer.pingExtension();
    expect(timeoutResult).toEqual({ connected: false, errorCode: "BRIDGE_TIMEOUT" });
  });

  it("rejects binary and pre-auth response frames", async () => {
    const server = createServer();
    const binaryClient = await openClient(server);
    binaryClient.send(Buffer.from("{}"));
    expect(await waitForClose(binaryClient)).toBe(1003);

    const responseClient = await openClient(server);
    responseClient.send(encodeBridgeMessage({
      kind: "response",
      id: "pre-auth-response",
      method: "ping",
      ok: true,
      payload: {},
    }));
    expect(await waitForClose(responseClient)).toBe(1008);
  });

  it("bounds sockets, validates timeout options, and shuts down a stalled peer once", async () => {
    expect(() => createServer({ helloTimeoutMs: 0 })).toThrow();
    expect(() => createServer({ requestTimeoutMs: Infinity })).toThrow();
    expect(() => createServer({ maxConnections: 0 })).toThrow();

    const server = createServer({ shutdownTimeoutMs: 40, maxConnections: 1 });
    const stalledPeer = await openStalledRawWebSocket(server);
    const start = Date.now();
    await Promise.all([server.close(), server.close(), server.close()]);
    expect(Date.now() - start).toBeLessThan(500);
    await new Promise<void>((resolve) => {
      if (stalledPeer.destroyed || stalledPeer.readableEnded) {
        resolve();
        return;
      }
      stalledPeer.once("close", () => resolve());
      setTimeout(resolve, 100);
    });
    expect(stalledPeer.destroyed || stalledPeer.readableEnded).toBe(true);
    await server.close();
  });
});
