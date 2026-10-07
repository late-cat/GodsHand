import { describe, expect, it } from "vitest";
import { parseBridgeMessage } from "../src/protocol.js";

function actMessage(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: "request",
    id: "verification-test",
    method: "act",
    payload: { actionId: "a1", ref: "r1", kind: "click", ...extra },
  });
}

describe("semantic verification policy", () => {
  it("accepts a direct dispatch-only action", () => {
    const message = parseBridgeMessage(actMessage({ verificationMode: "none" }));
    expect(message.kind === "request" && message.payload).toMatchObject({ verificationMode: "none" });
  });

  it("rejects contradictory verification settings", () => {
    expect(() => parseBridgeMessage(actMessage({ verificationMode: "none", expected: { kind: "stable", stableMs: 100 } }))).toThrow("verificationMode none");
    expect(() => parseBridgeMessage(actMessage({ verificationMode: "strict" }))).toThrow("strict verification");
  });
});
