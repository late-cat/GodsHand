import { afterEach, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createRequest, createSuccessResponse, encodeBridgeMessage, parseBridgeMessage } from "../src/protocol.js";
import { SharedBridge } from "../src/shared-bridge.js";

const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const open: SharedBridge[] = [];
let stop = (): void => undefined;
afterEach(async () => { stop(); await Promise.all(open.splice(0).map((bridge) => bridge.close())); });
const port = 41_000 + Math.floor(Math.random() * 9_000);
const start = (version: string): SharedBridge => {
  const bridge = new SharedBridge({ port, allowedOrigins: [EXTENSION], peerSecret: "b".repeat(64), version, extensionWaitMs: 4_000, logger: { info: () => undefined, warn: () => undefined } });
  open.push(bridge); bridge.start();
  return bridge;
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Stands in for Chrome: reconnects whenever the server changes, and counts what it was asked to do. */
function browser(): { done: string[] } {
  const done: string[] = [];
  let stopped = false; let socket: WebSocket | undefined;
  const connect = (): void => {
    if (stopped) return;
    socket = new WebSocket(`ws://127.0.0.1:${port}/bridge`, { origin: EXTENSION });
    const mine = socket;
    mine.on("open", () => mine.send(encodeBridgeMessage(createRequest("hello", { protocolVersion: 1, clientType: "extension", clientId: EXTENSION.slice(19), capabilities: [] } as never))));
    mine.on("message", (data) => {
      const message = parseBridgeMessage(String(data));
      if (message.kind !== "request") return;
      setTimeout(() => {
        if (message.method === "computer") done.push(String((message.payload as { text?: string }).text));
        if (mine.readyState === WebSocket.OPEN) mine.send(encodeBridgeMessage(createSuccessResponse(message, { status: "ok" })));
      }, 15);
    });
    mine.on("error", () => undefined);
    mine.on("close", () => setTimeout(connect, 60));
  };
  connect();
  stop = () => { stopped = true; socket?.terminate(); };
  return { done };
}

it("keeps every editor working, and does each action once, while versions come and go", async () => {
  const chrome = browser();
  const editors = [start("0.3.0"), start("0.3.1"), start("0.3.1")];
  const sent: string[] = [];
  const failures: string[] = [];
  let running = true;
  const work = (who: SharedBridge, name: string) => (async () => {
    for (let i = 0; running; i += 1) {
      const text = `${name}-${i}`;
      sent.push(text);
      await who.requestExtension("computer", { action: "type", text } as never).catch((error: Error & { code?: string }) => { failures.push(`${text}: ${error.code} ${error.message}`); });
    }
  })();
  const jobs = editors.map((editor, index) => work(editor, `e${index}`));
  await sleep(900);
  const newest = ["0.3.2", "0.4.0", "0.3.3"].map((version) => { const editor = start(version); editors.push(editor); return editor; });
  jobs.push(...newest.map((editor, index) => work(editor, `n${index}`)));
  await sleep(3_500);
  running = false;
  await Promise.all(jobs);
  expect(failures).toEqual([]);
  expect(new Set(chrome.done).size).toBe(chrome.done.length);
  expect([...chrome.done].sort()).toEqual([...sent].sort());
  expect(editors.filter((editor) => editor.role === "owner")).toHaveLength(1);
  expect(newest[1]!.role).toBe("owner");
  expect((await editors[0]!.health()).version).toBe("0.4.0");
}, 20_000);
