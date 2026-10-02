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
import { assertLoopbackHost, isAllowedOrigin, tokensEqual } from "../src/security.js";

const extensionOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const pairingToken = "phase-one-token-1234";
const logger = { info: () => undefined, warn: () => undefined };

const servers: BridgeServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function createServer(): BridgeServer {
  const server = new BridgeServer({
    port: 0,
    pairingToken,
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

async function pairClient(client: WebSocket, token = pairingToken): Promise<void> {
  const hello = createRequest("hello", {
    protocolVersion: 1,
    clientType: "extension",
    clientId: "test-extension",
    token,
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
      token: pairingToken,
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

  it("compares pairing tokens without exposing their value", () => {
    expect(tokensEqual(pairingToken, pairingToken)).toBe(true);
    expect(tokensEqual(pairingToken, "wrong-token")).toBe(false);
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
          serverTime: "client-observed",
        })));
      }
    });

    const result = await server.pingExtension();
    expect(result.connected).toBe(true);
    expect(result.serverTime).toBe("client-observed");
    expect(server.health()).toMatchObject({
      connected: true,
      clientType: "extension",
      host: "127.0.0.1",
    });

    const healthResponse = await fetch(`http://127.0.0.1:${server.health().port}/healthz`);
    expect(healthResponse.status).toBe(200);
    const healthBody = (await healthResponse.json()) as Record<string, unknown>;
    expect(healthBody).not.toHaveProperty("pairingToken");
    expect(healthBody.connected).toBe(true);

    client.close();
    await new Promise<void>((resolve) => client.once("close", () => resolve()));
    for (let attempt = 0; attempt < 20 && server.health().connected; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    expect(server.health().connected).toBe(false);
  });

  it("rejects an invalid pairing token", async () => {
    const server = createServer();
    const client = await openClient(server);
    const closePromise = new Promise<number>((resolve) => client.once("close", (code) => resolve(code)));
    await pairClient(client, "not-the-pairing-token").catch(() => undefined);
    expect(await closePromise).toBe(1008);
    expect(server.health().connected).toBe(false);
  });
});
