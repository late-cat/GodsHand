import { expect, it } from "vitest";
import { auditTraffic, type Exchange } from "../src/extension/traffic-audit.js";

const one = (method: string, path: string, startedAt: number, endedAt: number, caller = "f (app.js:1)"): Exchange => ({ method, url: `https://shop.test${path}`, startedAt, endedAt, caller });

it("finds orders sent twice, but not statistics, reads or later repeats", () => {
  expect(auditTraffic([one("POST", "/api/order", 0, 50), one("POST", "/api/order", 3, 60)])[0]).toContain("POST /api/order was sent 2 times");
  expect(auditTraffic([one("POST", "/track", 0, 50), one("POST", "/track", 3, 60), one("GET", "/api/cart", 0, 9), one("GET", "/api/cart", 1, 9)])).toEqual([]);
  expect(auditTraffic([one("POST", "/api/order", 0, 50), one("POST", "/api/order", 2_000, 2_060)])).toEqual([]);
});

it("finds an old answer that arrives last", () => {
  expect(auditTraffic([one("GET", "/s?q=t", 0, 900), one("GET", "/s?q=tea", 200, 300)])[0]).toContain("/s?q=t was asked before /s?q=tea");
  expect(auditTraffic([one("GET", "/s?q=t", 0, 100), one("GET", "/s?q=tea", 200, 300)])).toEqual([]);
  expect(auditTraffic([one("GET", "/s?q=t", 0, 900, "a"), one("GET", "/s?page=2", 200, 300, "b")])).toEqual([]);
});

it("finds a list loaded one by one", () => {
  const list = Array.from({ length: 10 }, (_, index) => one("GET", `/p/${index + 1}`, index * 60, index * 60 + 58));
  expect(auditTraffic(list)[0]).toMatch(/10 separate requests for \/p\/:id, each waiting/);
  expect(auditTraffic(list.slice(0, 5))).toEqual([]);
});
