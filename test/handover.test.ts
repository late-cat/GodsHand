import { afterEach, expect, it } from "vitest";
import { compareVersions } from "../src/bridge.js";
import { SharedBridge } from "../src/shared-bridge.js";

const open: SharedBridge[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((bridge) => bridge.close())); });
const port = 20_000 + Math.floor(Math.random() * 20_000);
const start = (version?: string): SharedBridge => {
  const bridge = new SharedBridge({ port, allowedOrigins: ["chrome-extension://abcdefghijklmnopabcdefghijklmnop"], peerSecret: "a".repeat(64), logger: { info: () => undefined, warn: () => undefined }, ...(version === undefined ? {} : { version }) });
  open.push(bridge);
  bridge.start();
  return bridge;
};
const until = async (check: () => boolean): Promise<void> => { for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50)); expect(check()).toBe(true); };

it("compares versions by number", () => {
  expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
  expect(compareVersions("0.2.1", "0.2.1")).toBe(0);
  expect(compareVersions(undefined, "0.2.0")).toBeLessThan(0);
});

it("hands the connection to the newest server and keeps the older one working", async () => {
  const older = start("0.2.1");
  await until(() => older.role === "owner");
  const same = start("0.2.1");
  await until(() => same.role === "peer");
  expect(older.role).toBe("owner");
  const newer = start("0.3.0");
  await until(() => newer.role === "owner" && older.role === "peer" && same.role === "peer");
  expect((await older.health()).version).toBe("0.3.0");
});

it("explains itself when an older server that cannot step aside is in charge", async () => {
  const ancient = start();
  await until(() => ancient.role === "owner");
  const newer = start("0.2.1");
  await until(() => newer.role === "peer");
  expect(ancient.role).toBe("owner");
  await newer.health();
  await expect(newer.requestExtension("computer", { action: "something new" } as never)).rejects.toMatchObject({ code: "OLDER_SERVER_RUNNING" });
});

it("opens the browser itself when an older server in charge cannot", async () => {
  const ancient = start();
  await until(() => ancient.role === "owner");
  let asked = 0;
  const newer = new SharedBridge({ port, allowedOrigins: ["chrome-extension://abcdefghijklmnopabcdefghijklmnop"], peerSecret: "a".repeat(64), logger: { info: () => undefined, warn: () => undefined }, version: "0.3.1", extensionWaitMs: 600, openBrowser: async () => { asked += 1; return true; } });
  open.push(newer);
  newer.start();
  await until(() => newer.role === "peer");
  await newer.health();
  await expect(newer.requestExtension("tabs_list", {})).rejects.toMatchObject({ code: "EXTENSION_NOT_CONNECTED" });
  expect(asked).toBe(1);
});

it("holds a request back while it takes over, so none is lost", async () => {
  const older = start("0.3.0");
  await until(() => older.role === "owner");
  const newer = start("0.3.2");
  // Sent at once, as an editor does when the user is already waiting.
  const answers = await Promise.all([newer.health(), newer.health()]);
  expect(answers.map(({ version }) => version)).toEqual(["0.3.2", "0.3.2"]);
  expect(newer.role).toBe("owner");
});
