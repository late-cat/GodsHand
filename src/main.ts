#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BridgeServer } from "./bridge.js";
import { createMcpServer } from "./mcp.js";
import { parseAllowedOrigins } from "./security.js";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
for (const envPath of [join(process.cwd(), ".env"), join(moduleDirectory, "../.env")]) {
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
    break;
  }
}

const PORT_RETRY_COUNT = 20;
const PORT_RETRY_DELAY_MS = 100;

function readPort(value: string | undefined): number {
  const port = Number(value ?? "8765");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("GODS_HAND_BRIDGE_PORT must be an integer between 0 and 65535");
  }
  return port;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

if (process.argv[2] === "init") {
  import("node:crypto").then(({ randomBytes }) => {
    const token = randomBytes(24).toString("hex");
    console.log("God's Hand Setup Wizard");
    console.log("=======================\n");
    console.log("No token needed! Just add this exact configuration block to your MCP Client (OmniRush, Claude Desktop, Cursor):\n");
    console.log(JSON.stringify({
      mcpServers: {
        "gods-hand": {
          command: "npx",
          args: ["-y", "godshand"]
        }
      }
    }, null, 2));
    console.log("\nReady! Your agent will now have superhuman browser control.\n");
    process.exit(0);
  });
} else {
  startServer();
}

async function startServer() {
const allowedOrigins = parseAllowedOrigins(process.env.GODS_HAND_ALLOWED_ORIGINS);
const bridge = new BridgeServer({
  port: readPort(process.env.GODS_HAND_BRIDGE_PORT),
  allowedOrigins,
  logger: {
    info: (...args: unknown[]) => console.error(...args),
    warn: (...args: unknown[]) => console.error(...args),
  },
});
const mcpServer = createMcpServer(bridge);
const stdioTransport = new StdioServerTransport();

let shutdownPromise: Promise<void> | null = null;
let shuttingDown = false;

async function shutdown(reason: string): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    console.error(`God's Hand broker shutting down: ${reason}`);
    await Promise.allSettled([
      mcpServer.close(),
      stdioTransport.close(),
      bridge.close(),
    ]);
  })();
  return shutdownPromise;
}

function requestShutdown(reason: string, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  void shutdown(reason).finally(() => process.exit(exitCode));
}

process.once("SIGINT", () => requestShutdown("SIGINT"));
process.once("SIGTERM", () => requestShutdown("SIGTERM"));
process.once("SIGHUP", () => requestShutdown("SIGHUP"));
process.stdin.once("end", () => requestShutdown("stdio EOF"));
process.stdin.once("close", () => requestShutdown("stdio closed"));
stdioTransport.onclose = () => requestShutdown("MCP transport closed");

try {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await bridge.start();
      break;
    } catch (error) {
      const isPortBusy = typeof error === "object" && error !== null && "code" in error && error.code === "EADDRINUSE";
      if (!isPortBusy || attempt >= PORT_RETRY_COUNT - 1) {
        throw new Error(
          isPortBusy
            ? `bridge port ${process.env.GODS_HAND_BRIDGE_PORT ?? "8765"} is still in use; stop the previous God's Hand broker before retrying`
            : error instanceof Error ? error.message : "unable to start God's Hand broker",
        );
      }
      await sleep(PORT_RETRY_DELAY_MS);
    }
  }
  await mcpServer.connect(stdioTransport);
} catch (error) {
  console.error(error instanceof Error ? error.message : "God's Hand broker failed to start");
  await shutdown("startup failure");
  process.exit(1);
}
}
