import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { BridgeServer } from "../src/bridge.js";
import { createRequest, createSuccessResponse, encodeBridgeMessage, parseBridgeMessage } from "../src/protocol.js";

const extensionOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const extensionId = extensionOrigin.slice("chrome-extension://".length);
const logger = { info: () => undefined, warn: () => undefined };
const servers: BridgeServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function waitForClose(client: WebSocket): Promise<void> {
  return new Promise((resolve) => client.once("close", () => resolve()));
}

function nextMessage(client: WebSocket): Promise<ReturnType<typeof parseBridgeMessage>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for bridge message")), 1_000);
    client.once("message", (data) => {
      clearTimeout(timer);
      try {
        resolve(parseBridgeMessage(data.toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
  });
}

describe("bridge diagnostics", () => {
  it("reports lifecycle, heartbeat, reconnect, and bounded close state", async () => {
    const server = new BridgeServer({ port: 0, allowedOrigins: [extensionOrigin], logger });
    servers.push(server);

    expect(server.health()).toMatchObject({
      lifecycleState: "stopped",
      connectionState: "disconnected",
      transportState: "down",
      lastClose: null,
      lastError: null,
      reconnectCount: 0,
    });

    await server.start();
    expect(server.health()).toMatchObject({ lifecycleState: "listening", transportState: "down" });

    const client = new WebSocket(`ws://127.0.0.1:${server.health().port}/bridge`, { origin: extensionOrigin });
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.send(encodeBridgeMessage(createRequest("hello", {
      protocolVersion: 1,
      clientType: "extension",
      clientId: extensionId,
      capabilities: ["phase1.ping"],
    })));
    const hello = await nextMessage(client);
    expect(hello.kind === "response" && hello.ok).toBe(true);

    client.send(encodeBridgeMessage(createRequest("ping", { nonce: "heartbeat-nonce" })));
    const ping = await nextMessage(client);
    expect(ping.kind === "response" && ping.ok).toBe(true);

    const connected = server.health();
    expect(connected).toMatchObject({
      connected: true,
      lifecycleState: "listening",
      connectionState: "connected",
      transportState: "open",
      connectionAttempts: 1,
      reconnectCount: 0,
      heartbeat: { status: "healthy" },
    });
    expect(connected.lastHeartbeatAt).toEqual(expect.any(String));
    expect(connected.lastMessageAt).toEqual(expect.any(String));

    client.close(4000, "diagnostic close");
    await waitForClose(client);
    for (let attempt = 0; attempt < 20 && server.health().lastCloseCode === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(server.health()).toMatchObject({
      connected: false,
      connectionState: "disconnected",
      transportState: "down",
      lastCloseCode: 4000,
      lastCloseReason: "diagnostic close",
      lastClose: { code: 4000, reason: "diagnostic close" },
    });
  });

  it("does not retain message contents in diagnostics", async () => {
    const server = new BridgeServer({ port: 0, allowedOrigins: [extensionOrigin], logger });
    servers.push(server);
    await server.start();

    const client = new WebSocket(`ws://127.0.0.1:${server.health().port}/bridge`, { origin: extensionOrigin });
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.send(encodeBridgeMessage(createRequest("hello", {
      protocolVersion: 1,
      clientType: "extension",
      clientId: extensionId,
      capabilities: ["private-page-content-should-not-be-retained"],
    })));
    await nextMessage(client);
    client.close(4001, "diagnostic close");
    await waitForClose(client);

    const serialized = JSON.stringify(server.health());
    expect(serialized).not.toContain("private-page-content-should-not-be-retained");
  });

  it("propagates bounded correlation and timing metadata", async () => {
    const server = new BridgeServer({ port: 0, allowedOrigins: [extensionOrigin], logger });
    servers.push(server);
    await server.start();

    const client = new WebSocket(`ws://127.0.0.1:${server.health().port}/bridge`, { origin: extensionOrigin });
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.send(encodeBridgeMessage(createRequest("hello", {
      protocolVersion: 1,
      clientType: "extension",
      clientId: extensionId,
      capabilities: ["phase1.ping"],
    })));
    await nextMessage(client);

    const onMessage = (data: WebSocket.RawData): void => {
      const request = parseBridgeMessage(data.toString("utf8"));
      if (request.kind !== "request" || request.method !== "observe") return;
      client.send(encodeBridgeMessage(createSuccessResponse(request, { ok: true }, {
        traceId: request.traceId ?? request.id,
        totalMs: 3,
        spans: [{ stage: "agent.observe", durationMs: 3 }],
      })));
    };
    client.on("message", onMessage);
    const result = await server.requestExtension("observe", { limit: 1 });
    client.off("message", onMessage);

    const trace = result.__godsHandTrace as { traceId: string; totalMs: number; spans: Array<{ stage: string }> };
    expect(trace.traceId).toEqual(expect.any(String));
    expect(trace.totalMs).toBeGreaterThanOrEqual(0);
    expect(trace.spans.map((span) => span.stage)).toEqual(expect.arrayContaining(["agent.observe", "bridge.round_trip"]));
  });
});
