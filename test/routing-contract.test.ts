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
      expect(listed.tools.every((tool) => tool.name.startsWith("page_") || tool.name.startsWith("bridge_") || tool.name.startsWith("computer_"))).toBe(true);
      for (const tool of listed.tools) {
        const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
        // Navigation belongs to page_computer alone, where tab access is enforced.
        // page_fetch cannot leave the site of the tab, which the page itself checks.
        if (!["page_computer", "page_fetch", "page_watch"].includes(tool.name)) expect(properties).not.toHaveProperty("url");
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
        "computer_keys", "computer_volume", "page_break", "page_computer", "page_debug", "page_explore", "page_fetch", "page_inspect", "page_learn", "page_play", "page_read", "page_reload", "page_rewind", "page_safety", "page_steps", "page_tabs_list", "page_target_select", "page_watch", "page_write",
      ]);
      expect(JSON.stringify(tools).length).toBeLessThan(26_000);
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

  it("never types into another tab when the one it worked in is gone", async () => {
    const sent: Array<{ method: string; payload: Record<string, unknown> }> = [];
    let closed = false;
    const bridge = { ...fakeBridge(), requestExtension: async (method: string, payload: Record<string, unknown>) => {
      sent.push({ method, payload });
      if (closed && payload.tabId === 7) throw Object.assign(new Error("gone"), { code: "TAB_CLOSED" });
      return { status: "ok", tabId: payload.tabId ?? (closed ? 1 : 7) };
    } };
    const server = createMcpServer(bridge as never);
    const client = new Client({ name: "closed-tab-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      await call("page_computer", { action: "open_tab", url: "https://example.com" });
      closed = true;
      for (const [name, args] of [["page_computer", { action: "type", text: "secret plans" }], ["page_write", { content: "secret plans" }]] as const) {
        // Puts the closed tab back as the one being worked in.
        closed = false; await call("page_read", { tabId: 7 }); closed = true; sent.length = 0;
        expect((await call(name, args)).errorCode).toBe("TAB_CLOSED");
        expect(sent.every(({ payload }) => payload.tabId === 7)).toBe(true);
      }
      closed = false; await call("page_read", { tabId: 7 }); closed = true;
      expect(await call("page_read", {})).toMatchObject({ tabId: 1 });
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
