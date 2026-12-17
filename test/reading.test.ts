import { describe, expect, it } from "vitest";
import { MAC_OPEN } from "../src/browser.js";
import { neededCapabilities } from "../src/bridge.js";
import { namesAnAct } from "../src/observation/fetch.js";
import { pickLines } from "../src/observation/lines.js";
import { redactPlainSecrets } from "../src/observation/redaction.js";
import { parseBridgeMessage, unreadableRequest } from "../src/protocol.js";

describe("a long text", () => {
  const log = Array.from({ length: 5_000 }, (_, index) => `${index + 1} ${index % 1_000 === 0 ? "ERROR disk" : "ok"}`).join("\n");

  it("gives the newest lines of a log", () => {
    expect(pickLines(log, { tail: 2 })).toEqual({ text: "4999 ok\n5000 ok", lines: 5_000 });
  });

  it("finds words anywhere, with line numbers, first or last", () => {
    expect(pickLines(log, { find: "error  DISK" })).toMatchObject({ matches: 5, text: expect.stringMatching(/^1: 1 ERROR disk\n1001: /) as string });
    expect(pickLines(log, { find: "error", tail: 1 })).toMatchObject({ matches: 5, text: "4001: 4001 ERROR disk", more: expect.any(String) as string });
    expect(pickLines(log, { find: "nothing" })).toMatchObject({ matches: 0, text: "" });
  });

  it("shows only the surroundings of a match in one endless line, and ends", () => {
    const line = `{"a":"${"x".repeat(50_000)}","error":"no disk","b":"${"y".repeat(50_000)}","error":"no net"}`;
    const { text, matches } = pickLines(line, { find: "error" });
    expect(matches).toBe(2);
    expect(text).toContain("no disk"); expect(text).toContain("no net"); expect(text.length).toBeLessThan(1_500);
  });

  it("keeps the end when the last lines are still too long", () => {
    const picked = pickLines(Array.from({ length: 300 }, (_, index) => `${index}${"z".repeat(200)}`).join("\n") + "\nthe end", { tail: 300 });
    expect(picked.text.endsWith("the end")).toBe(true);
    expect(picked.text.length).toBeLessThanOrEqual(12_000);
    expect(picked.more).toBeTruthy();
  });
});

describe("versions that differ", () => {
  it("can answer a request it cannot read", () => {
    const newer = JSON.stringify({ kind: "request", id: "r1", method: "debug_read", payload: { include: ["something-new"] } });
    expect(() => parseBridgeMessage(newer)).toThrow();
    expect(unreadableRequest(newer)).toEqual({ id: "r1", method: "debug_read" });
    expect(unreadableRequest(JSON.stringify({ kind: "request", id: "r2", method: "brand_new", payload: {} }))).toEqual({ id: "r2", method: "brand_new" });
    for (const junk of ["{", "[]", '{"kind":"response","id":"r","method":"ping"}', '{"kind":"request","method":"ping"}']) expect(unreadableRequest(junk)).toBeUndefined();
  });

  it("asks only for what a request really uses", () => {
    expect(neededCapabilities("debug_read", { include: ["requests"] })).toEqual([]);
    expect(neededCapabilities("debug_read", { include: ["caught"] })).toEqual(["debug.caught"]);
    expect(neededCapabilities("computer", { action: "wait", duration: 3 })).toEqual([]);
    expect(neededCapabilities("computer", { action: "type", text: "hi" })).toEqual([]);
    expect(neededCapabilities("computer", { action: "wait", text: "Done" })).toEqual(["page.wait"]);
    expect(neededCapabilities("read_page", { query: "Save" })).toEqual([]);
    expect(neededCapabilities("read_page", { tail: 5 })).toEqual(["page.find"]);
    expect(neededCapabilities("fetch_page", { url: "/x" })).toEqual(["page.fetch"]);
  });
});

describe("reading with the user's sign-in", () => {
  it("hides secrets in logs and settings files, and leaves the rest readable", () => {
    const text = ["DB_PASSWORD=hunter2 started", "export API_KEY='abc def'", "  jwt_secret: s3cr3t value", 'AccountName=shop;AccountKey=Zm9v==;Suffix=x', "postgres://app:p4ss@w0rd@db:5432/shop", '{"accountKey": "qq11", "name": "shop"}', "-----BEGIN RSA PRIVATE KEY-----", "MIIabc", "-----END RSA PRIVATE KEY-----", "end"].join("\n");
    const safe = redactPlainSecrets(text);
    for (const secret of ["hunter2", "abc def", "s3cr3t", "Zm9v", "p4ss", "w0rd", "qq11", "MIIabc"]) expect(safe).not.toContain(secret);
    for (const kept of ["DB_PASSWORD=", "started", "AccountName=shop", "Suffix=x", "@db:5432/shop", '"name": "shop"', "end"]) expect(safe).toContain(kept);
    const harmless = "token=undefined\npassword: null\n12:30:01 GET /orders?page=2 200\nthe password was wrong\nhttp://localhost:3000/a@b";
    expect(redactPlainSecrets(harmless)).toBe(harmless);
  });

  it("refuses addresses that name an act, and not ordinary ones", () => {
    const act = (path: string) => namesAnAct(new URL(path, "https://x.dev"));
    for (const path of ["/logout", "/auth/sign-out?next=/", "/users/5/delete", "/deleteUser?id=5", "/%64elete", "/index.php?action=delete", "/?logout=1", "/api/reset_password"]) expect(act(path), path).toBeTruthy();
    for (const path of ["/api/orders?limit=5", "/search?q=delete", "/app.log", "/api/cancelled-orders", "/blog/outlook", "/settings"]) expect(act(path), path).toBeUndefined();
  });
});

it("starts Chrome behind the app the user is in", () => { expect(MAC_OPEN).toContain("-g"); });
