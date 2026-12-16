import { afterEach, describe, expect, it } from "vitest";
import { BridgeServer } from "../src/bridge.js";
import { access, covered, denied, isBlocked, siteName } from "../src/extension/access.js";

describe("where agents may work", () => {
  afterEach(() => { Object.assign(access, { mode: "all", on: false, blocked: [] }); });

  it("covers every website while the main switch is on, and nothing while it is off", () => {
    expect(covered("https://example.com/")).toBe(false);
    expect(denied("https://example.com/")).toBe("SWITCHED_OFF");
    access.on = true;
    expect(covered("https://example.com/")).toBe(true);
    for (const url of ["chrome://settings", "file:///etc/hosts", "about:blank", undefined]) expect(covered(url)).toBe(false);
  });

  it("blocks a site with its subdomains, but not lookalikes", () => {
    const sites = ["bank.com", "mail.google.com"];
    for (const url of ["https://bank.com/", "https://www.bank.com/x", "http://login.bank.com:8080/", "https://mail.google.com/mail/u/0", "https://bank.com./"]) expect(isBlocked(url, sites), url).toBe(true);
    for (const url of ["https://mybank.com/", "https://bank.com.evil.net/", "https://docs.google.com/", "https://a.com/?u=bank.com"]) expect(isBlocked(url, sites), url).toBe(false);
    expect(siteName("https://www.Bank.com/a")).toBe("bank.com");
  });

  it("lets a block win in the tab-by-tab mode too", () => {
    Object.assign(access, { mode: "chosen", on: false, blocked: ["bank.com"] });
    expect(denied("https://example.com/")).toBeUndefined();
    expect(denied("https://bank.com/")).toBe("SITE_BLOCKED");
    expect(covered("https://example.com/")).toBe(false);
  });
});

describe("starting the browser", () => {
  const server = (openBrowser: () => Promise<boolean>): BridgeServer => new BridgeServer({ port: 0, allowedOrigins: ["chrome-extension://abcdefghijklmnopabcdefghijklmnop"], extensionWaitMs: 400, openBrowser });

  it("waits for a browser it just started, and not for one that is open without the extension", async () => {
    for (const [started, atLeast, atMost] of [[true, 350, 2_000], [false, 0, 300]] as const) {
      let asked = 0;
      const bridge = server(async () => { asked += 1; return started; });
      await bridge.start();
      await new Promise((resolve) => setTimeout(resolve, 450));
      const begin = Date.now();
      await expect(bridge.requestExtension("tabs_list", {})).rejects.toMatchObject({ code: "EXTENSION_NOT_CONNECTED" });
      const took = Date.now() - begin;
      expect(asked).toBe(1);
      expect(took).toBeGreaterThanOrEqual(atLeast);
      expect(took).toBeLessThan(atMost);
      await bridge.close();
    }
  });
});
