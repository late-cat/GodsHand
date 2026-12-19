#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { extensionFolder, refreshExtension } from "./extension-folder.js";
import { openChrome } from "./browser.js";
import { createMcpServer, VERSION } from "./mcp.js";
import { retireOlderServer } from "./retire.js";
import { localExtensionOrigins, parseAllowedOrigins, unpackedExtensionOrigin } from "./security.js";
import { npxCommand, refreshSkills, setup } from "./setup.js";
import { readPeerSecret, SharedBridge } from "./shared-bridge.js";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const fromNpx = /[\\/]_npx[\\/]/.test(moduleDirectory);
for (const envPath of [join(process.cwd(), ".env"), join(moduleDirectory, "../.env")]) {
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
    break;
  }
}

const EXTENSION_WAIT_MS = 35_000;

function readPort(value: string | undefined): number {
  const port = Number(value ?? "8765");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("GODS_HAND_BRIDGE_PORT must be an integer between 0 and 65535");
  }
  return port;
}

if (process.argv[2] === "setup" || process.argv[2] === "init") {
  // An npx run lives in a cache that gets cleared, so point editors at npx itself.
  const self = fileURLToPath(import.meta.url);
  const server = fromNpx ? npxCommand() : { command: process.execPath, args: [self] };
  await setup(process.argv[3], server, join(moduleDirectory, "../skills"), join(moduleDirectory, "extension"));
} else if (process.argv[2] === "run") {
  process.exit(await (await import("./run.js")).runCommand(process.argv.slice(3)));
} else {
  await startServer();
}

function trustedOrigins(): string[] {
  const explicit = process.env.GODS_HAND_ALLOWED_ORIGINS;
  const extension = join(moduleDirectory, "extension");
  const origins = parseAllowedOrigins(explicit, extension);
  const folder = unpackedExtensionOrigin(extensionFolder());
  return explicit?.trim() ? origins : [...new Set([...origins, ...localExtensionOrigins(fromNpx ? undefined : extension), ...(folder === undefined ? [] : [folder])])];
}

async function startServer() {
const bridge = new SharedBridge({
  port: readPort(process.env.GODS_HAND_BRIDGE_PORT),
  allowedOrigins: trustedOrigins(),
  extensionWaitMs: EXTENSION_WAIT_MS,
  // The tests switch this off: they have a browser of their own and must not touch the user's.
  ...(process.env.GODS_HAND_OPEN_CHROME === "0" ? {} : { openBrowser: openChrome }),
  retireOlder: retireOlderServer,
  peerSecret: readPeerSecret(),
  version: VERSION,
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
  refreshSkills(join(moduleDirectory, "../skills"));
  refreshExtension(join(moduleDirectory, "extension"));
  // The port is settled in the background; tools explain themselves if it never is.
  bridge.start();
  await mcpServer.connect(stdioTransport);
} catch (error) {
  console.error(error instanceof Error ? error.message : "God's Hand broker failed to start");
  await shutdown("startup failure");
  process.exit(1);
}
}
