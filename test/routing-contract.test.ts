import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../src/mcp.js";

function fakeBridge(): {
  requests: Array<{ method: string; payload: Record<string, unknown> }>;
  health: () => Record<string, unknown>;
  pingExtension: () => Promise<Record<string, unknown>>;
  requestExtension: (method: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
} {
  const requests: Array<{ method: string; payload: Record<string, unknown> }> = [];
  return {
    requests,
    health: () => ({ connected: true }),
    pingExtension: async () => ({ connected: true }),
    requestExtension: async (method, payload) => {
      requests.push({ method, payload });
      return { status: "ok", selectedTabId: 42, enabled: true };
    },
  };
}

describe("God's Hand routing contract", () => {
  it("publishes God's Hand-only tools with no generic Browser or URL route", async () => {
    const bridge = fakeBridge();
    const server = createMcpServer(bridge as never);
    const client = new Client({ name: "routing-contract-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);

      expect(client.getServerVersion()).toMatchObject({ name: "gods-hand" });
      expect(client.getInstructions()).toContain("Do not use a generic/editor built-in Browser provider");
      expect(names).not.toContain("browser");
      expect(names).not.toContain("browser_navigate");
      expect(listed.tools.every((tool) => tool.name.startsWith("page_") || tool.name.startsWith("bridge_") || tool.name.startsWith("recipe_") || tool.name.startsWith("supabase_"))).toBe(true);
      for (const tool of listed.tools) {
        const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
        expect(properties).not.toHaveProperty("url");
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("routes a URL-free page request to the selected-tab path", async () => {
    const bridge = fakeBridge();
    const server = createMcpServer(bridge as never);
    const client = new Client({ name: "selected-tab-contract-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      await client.callTool({ name: "page_find", arguments: { query: "Continue" } });

      expect(bridge.requests).toEqual([{ method: "find", payload: { query: "Continue" } }]);
      expect(bridge.requests[0]?.payload).not.toHaveProperty("url");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
