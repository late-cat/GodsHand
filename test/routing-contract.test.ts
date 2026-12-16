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
    const server = createMcpServer(bridge as never, { advanced: true });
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
      expect(listed.tools.every((tool) => tool.name.startsWith("page_") || tool.name.startsWith("bridge_") || tool.name.startsWith("recipe_") || tool.name.startsWith("supabase_") || tool.name.startsWith("computer_"))).toBe(true);
      for (const tool of listed.tools) {
        const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
        // Navigation belongs to page_computer alone, where tab access is enforced.
        if (tool.name !== "page_computer") expect(properties).not.toHaveProperty("url");
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("offers a small tool set with short instructions by default", async () => {
    const server = createMcpServer(fakeBridge() as never);
    const client = new Client({ name: "simple-contract-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "computer_keys", "computer_volume", "page_computer", "page_debug", "page_explore", "page_inspect", "page_play", "page_read", "page_reload", "page_steps", "page_tabs_list", "page_target_select", "page_write",
      ]);
      expect(JSON.stringify(tools).length).toBeLessThan(22_000);
      expect(client.getInstructions()!.length).toBeLessThan(2_400);
    } finally { await client.close(); await server.close(); }
  });

  it("runs calls sent together in order and drops the rest when one fails", async () => {
    const done: string[] = [];
    const bridge = { ...fakeBridge(), requestExtension: async (_method: string, payload: Record<string, unknown>) => {
      await new Promise((resolve) => setTimeout(resolve, payload.text === "one" ? 20 : 1));
      if (payload.text === "bad") throw Object.assign(new Error("refused"), { code: "SCREENSHOT_REQUIRED" });
      done.push(String(payload.text ?? payload.action));
      return { status: "ok", tabId: 1 };
    } };
    const server = createMcpServer(bridge as never);
    const client = new Client({ name: "order-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const type = (...texts: string[]) => client.callTool({ name: "page_steps", arguments: { steps: texts.map((value) => ({ action: "type", text: value })) } });
      const results = await Promise.all([type("one", "two"), type("three", "bad", "never"), type("four"), type("five")]);
      expect(results.map((result) => result.isError === true)).toEqual([false, true, true, true]);
      expect(done).toEqual(["one", "two", "three", "screenshot"]);
      expect((await type("after")).isError).not.toBe(true);
    } finally { await client.close(); await server.close(); }
  });

  it("routes a URL-free page request to the selected-tab path", async () => {
    const bridge = fakeBridge();
    const server = createMcpServer(bridge as never, { advanced: true });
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
