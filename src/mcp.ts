import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BridgeServer } from "./bridge.js";

function textResult(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(value),
      },
    ],
  };
}

export function createMcpServer(bridge: BridgeServer): McpServer {
  const server = new McpServer({
    name: "gods-hand",
    version: "0.1.0",
  });

  server.registerTool(
    "bridge_health",
    {
      title: "Bridge health",
      description: "Read the local God's Hand broker health state. This tool does not inspect a web page.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => textResult(bridge.health()),
  );

  server.registerTool(
    "bridge_ping",
    {
      title: "Ping extension",
      description: "Check whether the paired Phase 1 extension is connected. This tool does not inspect or modify a web page.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => textResult(await bridge.pingExtension()),
  );

  return server;
}
