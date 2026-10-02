import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeServer } from "./bridge.js";
import { createMcpServer } from "./mcp.js";
import { parseAllowedOrigins, requirePairingToken } from "./security.js";

function readPort(value: string | undefined): number {
  const port = Number(value ?? "8765");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("GODS_HAND_BRIDGE_PORT must be an integer between 0 and 65535");
  }
  return port;
}

const pairingToken = requirePairingToken(process.env.GODS_HAND_PAIRING_TOKEN);
const allowedOrigins = parseAllowedOrigins(process.env.GODS_HAND_ALLOWED_ORIGINS);
const bridge = new BridgeServer({
  port: readPort(process.env.GODS_HAND_BRIDGE_PORT),
  pairingToken,
  allowedOrigins,
  logger: {
    info: (...args: unknown[]) => console.error(...args),
    warn: (...args: unknown[]) => console.error(...args),
  },
});
const mcpServer = createMcpServer(bridge);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.error(`God's Hand broker received ${signal}; shutting down`);
  await Promise.allSettled([mcpServer.close(), bridge.close()]);
}

process.once("SIGINT", () => {
  void shutdown("SIGINT").finally(() => process.exit(0));
});
process.once("SIGTERM", () => {
  void shutdown("SIGTERM").finally(() => process.exit(0));
});

await bridge.start();
await mcpServer.connect(new StdioServerTransport());
