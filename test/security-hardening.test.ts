import { describe, expect, it } from "vitest";
import {
  assertLoopbackHost,
  isAllowedOrigin,
  parseAllowedOrigins,
  requirePairingToken,
  tokensEqual,
  validateAllowedOrigins,
} from "../src/security.js";

const extensionId = "abcdefghijklmnopabcdefghijklmnop";
const extensionOrigin = `chrome-extension://${extensionId}`;

describe("bridge security policy", () => {
  it("requires exact Chrome extension IDs and no implicit wildcard", () => {
    expect(() => parseAllowedOrigins(undefined)).toThrow();
    expect(() => parseAllowedOrigins(" ")).toThrow();
    expect(() => parseAllowedOrigins("chrome-extension://*")).toThrow();
    expect(() => parseAllowedOrigins("chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")).toThrow();
    expect(parseAllowedOrigins(extensionOrigin)).toEqual([extensionOrigin]);
    expect(isAllowedOrigin(extensionOrigin, [extensionOrigin])).toBe(true);
    expect(isAllowedOrigin("chrome-extension://abcdefghijklmnopabcdefghijklmnopx", [extensionOrigin])).toBe(false);
    expect(isAllowedOrigin(undefined, [extensionOrigin])).toBe(false);
  });

  it("validates constructor-facing credentials and loopback authority", () => {
    expect(() => validateAllowedOrigins([])).toThrow();
    expect(() => validateAllowedOrigins([extensionOrigin, extensionOrigin])).toThrow();
    expect(() => requirePairingToken(undefined)).toThrow();
    expect(() => requirePairingToken("short")).toThrow();
    expect(requirePairingToken("a-secure-token-1234")).toBe("a-secure-token-1234");
    expect(tokensEqual("a-secure-token-1234", "a-secure-token-1234")).toBe(true);
    expect(tokensEqual("a-secure-token-1234", "wrong-token-1234")).toBe(false);
    expect(() => assertLoopbackHost("localhost")).toThrowError(/non-loopback/);
    expect(() => assertLoopbackHost("0.0.0.0")).toThrowError(/non-loopback/);
  });
});
