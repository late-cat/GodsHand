import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  BridgeProtocolError,
  createRequest,
  createSuccessResponse,
  encodeBridgeMessage,
  MAX_BRIDGE_MESSAGE_BYTES,
  parseBridgeMessage,
} from "../src/protocol.js";
import { BridgeServer } from "../src/bridge.js";
import { assertLoopbackHost, isAllowedOrigin } from "../src/security.js";

const extensionOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const logger = { info: () => undefined, warn: () => undefined };

const servers: BridgeServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function createServer(): BridgeServer {
  const server = new BridgeServer({
    port: 0,
    allowedOrigins: [extensionOrigin],
    logger,
  });
  servers.push(server);
  return server;
}

async function openClient(server: BridgeServer): Promise<WebSocket> {
  await server.start();
  const health = server.health();
  const client = new WebSocket(`ws://127.0.0.1:${health.port}/bridge`, {
    origin: extensionOrigin,
  });
  await new Promise<void>((resolve, reject) => {
    client.once("open", () => resolve());
    client.once("error", reject);
  });
  return client;
}

async function nextMessage(client: WebSocket): Promise<ReturnType<typeof parseBridgeMessage>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("timed out waiting for bridge message")), 1_000);
    client.once("message", (data) => {
      clearTimeout(timeout);
      try {
        resolve(parseBridgeMessage(data.toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function pairClient(client: WebSocket, clientId = extensionOrigin.slice("chrome-extension://".length)): Promise<void> {
  const hello = createRequest("hello", {
    protocolVersion: 1,
    clientType: "extension",
    clientId,
    capabilities: ["phase1.ping"],
  });
  client.send(encodeBridgeMessage(hello));
  const response = await nextMessage(client);
  expect(response.kind).toBe("response");
  if (response.kind === "response") {
    expect(response.ok).toBe(true);
    expect(response.method).toBe("hello");
  }
}

describe("Phase 1 protocol", () => {
  it("round-trips a bounded hello request", () => {
    const request = createRequest("hello", {
      protocolVersion: 1,
      clientType: "extension",
      clientId: "extension-under-test",
      capabilities: ["phase1.ping"],
    });
    expect(parseBridgeMessage(encodeBridgeMessage(request))).toEqual(request);
  });

  it("rejects malformed and oversized messages without executing them", () => {
    expect(() => parseBridgeMessage("not-json")).toThrowError(BridgeProtocolError);
    const oversized = JSON.stringify({ kind: "request", id: "x", method: "ping", payload: { nonce: "x".repeat(MAX_BRIDGE_MESSAGE_BYTES) } });
    expect(() => parseBridgeMessage(oversized)).toThrowError(/size limit/);
  });
});

describe("Phase 1 security", () => {
  it("accepts only the configured extension Origin", () => {
    expect(isAllowedOrigin(extensionOrigin, [extensionOrigin])).toBe(true);
    expect(isAllowedOrigin("https://evil.example", [extensionOrigin])).toBe(false);
    expect(isAllowedOrigin(undefined, [extensionOrigin])).toBe(false);
    expect(() => assertLoopbackHost("0.0.0.0")).toThrowError(/non-loopback/);
  });
});

describe("Phase 1 bridge", () => {
  it("reports health, authenticates an extension, and proxies ping", async () => {
    const server = createServer();
    const client = await openClient(server);
    await pairClient(client);

    client.on("message", (data) => {
      const message = parseBridgeMessage(data.toString("utf8"));
      if (message.kind === "request" && message.method === "ping") {
        client.send(encodeBridgeMessage(createSuccessResponse(message, {
          nonce: message.payload.nonce,
          clientTime: "2026-01-01T00:00:00.000Z",
        })));
      }
    });

    const result = await server.pingExtension();
    expect(result.connected).toBe(true);
    expect(result.clientTime).toBe("2026-01-01T00:00:00.000Z");
    expect(server.health()).toMatchObject({
      connected: true,
      clientType: "extension",
      host: "127.0.0.1",
    });

    const healthResponse = await fetch(`http://127.0.0.1:${server.health().port}/healthz`);
    expect(healthResponse.status).toBe(200);
    const healthBody = (await healthResponse.json()) as Record<string, unknown>;
    expect(healthBody.connected).toBe(true);

    client.close();
    await new Promise<void>((resolve) => client.once("close", () => resolve()));
    for (let attempt = 0; attempt < 20 && server.health().connected; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    expect(server.health().connected).toBe(false);
  });

  it("names an old extension instead of sending it something it would hang up on", async () => {
    const server = createServer();
    const client = await openClient(server);
    await pairClient(client);
    const received: string[] = [];
    client.on("message", (data) => received.push(data.toString("utf8")));
    expect(server.health().extensionVersion).toBe("older than 0.3.5");
    await expect(server.requestExtension("debug_read", { include: ["caught"] })).rejects.toMatchObject({ code: "EXTENSION_OUTDATED", message: expect.stringContaining("older than 0.3.5") as string });
    expect(received).toEqual([]);
    expect(server.health().connected).toBe(true);
    client.close();
  });

  it("rejects a client whose ID does not match its Origin", async () => {
    const server = createServer();
    const client = await openClient(server);
    const closePromise = new Promise<number>((resolve) => client.once("close", (code) => resolve(code)));
    await pairClient(client, "some-other-extension").catch(() => undefined);
    expect(await closePromise).toBe(1008);
    expect(server.health().connected).toBe(false);
  });
});
