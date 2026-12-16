import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocket } from "ws";
import { BridgeRequestError, BridgeServer, compareVersions, type BridgeClient, type BridgeHealth, type BridgeServerOptions, type ExtensionPingResult } from "./bridge.js";
import { MAX_BRIDGE_MESSAGE_BYTES, type BridgeMethod, type BridgePayloadByMethod } from "./protocol.js";
import { LOOPBACK_HOST } from "./security.js";
import { BRIDGE_REQUEST_TIMEOUTS, type BridgeRequestTimeoutMethod } from "./timeouts.js";

const RETRY_DELAY_MS = 250;
const PEER_CONNECT_TIMEOUT_MS = 2_000;
const READY_WAIT_MS = 10_000;

/** Readable only by this OS user, so other accounts cannot drive the browser. */
export function readPeerSecret(path = join(homedir(), ".config", "gods-hand", "peer-secret")): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  chmodSync(path, 0o600);
  const secret = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error(`Invalid God's Hand peer secret; delete ${path} and try again`);
  return secret;
}

interface PendingCall {
  resolve: (payload: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Every editor session starts its own server process, but the extension talks to
 * one port. The first process owns that port; the rest relay through it, and one
 * of them takes over when the owner exits.
 */
export class SharedBridge implements BridgeClient {
  private owner: BridgeServer | null = null;
  private peer: WebSocket | null = null;
  private readonly calls = new Map<string, PendingCall>();
  private readonly readyWaiters = new Set<() => void>();
  private closed = false;
  private outdatedOwner = false;
  private lastFailure = "God's Hand is still starting";
  private loop: Promise<void> | null = null;

  public constructor(private readonly options: BridgeServerOptions & { peerSecret: string }) {}

  public get role(): "owner" | "peer" | "none" {
    return this.owner ? "owner" : this.peer ? "peer" : "none";
  }

  public start(): void {
    this.loop ??= this.elect().finally(() => { this.loop = null; });
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.peer?.terminate();
    await this.owner?.close();
    await this.loop;
  }

  public async health(): Promise<BridgeHealth> {
    await this.ready();
    return this.owner ? this.owner.health() : await this.callPeer({ op: "health" }, 5_000) as BridgeHealth;
  }

  public async pingExtension(): Promise<ExtensionPingResult> {
    await this.ready();
    return this.owner ? this.owner.pingExtension() : await this.callPeer({ op: "ping" }, 5_000) as ExtensionPingResult;
  }

  public async requestExtension<M extends Exclude<BridgeMethod, "hello">>(method: M, payload: BridgePayloadByMethod[M]): Promise<Record<string, unknown>> {
    await this.ready();
    if (this.owner) return this.owner.requestExtension(method, payload);
    const budget = BRIDGE_REQUEST_TIMEOUTS[method as BridgeRequestTimeoutMethod] + (this.options.extensionWaitMs ?? 0) + 1_000;
    try {
      return await this.callPeer({ op: "request", method, payload }, budget) as Record<string, unknown>;
    } catch (error) {
      // An older server in charge does not know how to open Chrome, so this one does it.
      if (this.outdatedOwner && (error as { code?: string }).code === "EXTENSION_NOT_CONNECTED" && await this.options.openBrowser?.().catch(() => false)) {
        for (const end = Date.now() + (this.options.extensionWaitMs ?? 0); Date.now() < end;) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          if ((await this.pingExtension()).connected) return await this.callPeer({ op: "request", method, payload }, budget) as Record<string, unknown>;
        }
      }
      if (this.outdatedOwner && ["INVALID_FIELD", "UNKNOWN_METHOD"].includes((error as { code?: string }).code ?? "")) {
        throw new BridgeRequestError("OLDER_SERVER_RUNNING", "Another open editor is running an older God's Hand that does not know this action. Ask the user to quit and reopen their other editors, then try again");
      }
      throw error;
    }
  }

  private async elect(): Promise<void> {
    while (!this.closed && !this.owner && !this.peer) {
      const server: BridgeServer = new BridgeServer({ ...this.options, onYield: () => { void this.yield(server); } });
      try {
        await server.start();
        if (this.closed) { await server.close(); return; }
        this.owner = server;
      } catch (error) {
        await server.close().catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") this.lastFailure = (error as Error).message;
        else if (await this.joinPeer()) { await this.replaceOlderOwner(); break; }
        else this.lastFailure = `Port ${this.options.port} is used by another program or an older God's Hand. Stop it, or set GODS_HAND_BRIDGE_PORT`;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
    for (const release of [...this.readyWaiters]) release();
  }

  /** A newer process wants the port: hand it over and relay through it instead. */
  private async yield(server: BridgeServer): Promise<void> {
    if (this.owner !== server || this.closed) return;
    this.owner = null;
    await server.close().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (!this.closed) this.start();
  }

  /** npm updates each editor at its next restart, so different versions meet here. The newest should own the port. */
  private async replaceOlderOwner(): Promise<void> {
    if (this.options.version === undefined) return;
    try {
      const { version } = await this.callPeer({ op: "health" }, 3_000) as { version?: string };
      this.outdatedOwner = compareVersions(this.options.version, version) > 0;
      // Versions before 0.2.1 do not know how to step aside.
      if (this.outdatedOwner && version !== undefined) await this.callPeer({ op: "yield", version: this.options.version }, 3_000);
    } catch { /* The relay still works; only newer requests would be refused. */ }
  }

  private joinPeer(): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = new WebSocket(`ws://${LOOPBACK_HOST}:${this.options.port}/peer`, {
        headers: { authorization: `Bearer ${this.options.peerSecret}` },
        handshakeTimeout: PEER_CONNECT_TIMEOUT_MS,
        maxPayload: MAX_BRIDGE_MESSAGE_BYTES * 2,
      });
      socket.once("open", () => {
        if (this.closed) { socket.terminate(); resolve(false); return; }
        this.peer = socket;
        resolve(true);
      });
      socket.on("error", () => resolve(false));
      socket.on("message", (data) => this.settle(String(data)));
      socket.on("close", () => {
        resolve(false);
        if (this.peer !== socket) return;
        this.peer = null;
        // The owner may already have dispatched this; callers must not replay it blindly.
        for (const call of this.calls.values()) {
          clearTimeout(call.timer);
          call.reject(new BridgeRequestError("BRIDGE_CLOSED", "The God's Hand process that owned the connection exited", "bridge_peer", true));
        }
        this.calls.clear();
        if (!this.closed) queueMicrotask(() => this.start());
      });
    });
  }

  private settle(text: string): void {
    const message = JSON.parse(text) as { id: string; ok: boolean; payload?: unknown; error?: { code: string; message: string; stage?: string; inputMayHaveBeenDispatched?: boolean; observability?: never } };
    const call = this.calls.get(message.id);
    if (!call) return;
    this.calls.delete(message.id);
    clearTimeout(call.timer);
    if (message.ok) call.resolve(message.payload);
    else call.reject(new BridgeRequestError(message.error?.code ?? "BRIDGE_REQUEST_FAILED", message.error?.message ?? "bridge request failed",
      message.error?.stage, message.error?.inputMayHaveBeenDispatched, message.error?.observability));
  }

  private callPeer(message: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const socket = this.peer;
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new BridgeRequestError("BRIDGE_CLOSED", this.lastFailure));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new BridgeRequestError("BRIDGE_TIMEOUT", "God's Hand did not answer in time", "bridge_peer"));
      }, timeoutMs);
      this.calls.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, ...message }));
    });
  }

  private async ready(): Promise<void> {
    if (this.role !== "none") return;
    if (this.closed) throw new BridgeRequestError("BRIDGE_CLOSED", "bridge is shutting down");
    this.start();
    await new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); this.readyWaiters.delete(done); resolve(); };
      const timer = setTimeout(done, READY_WAIT_MS);
      this.readyWaiters.add(done);
    });
    if (this.role === "none") throw new BridgeRequestError("BRIDGE_UNAVAILABLE", this.lastFailure);
  }
}
