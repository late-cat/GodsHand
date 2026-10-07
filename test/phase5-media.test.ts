import { describe, expect, it } from "vitest";
import { phase5Schemas } from "../src/phase5/schemas.js";

describe("Phase 5 media controls", () => {
  it("accepts bounded volume control requests", () => {
    expect(phase5Schemas.media_control.safeParse({ control: "setVolume", volume: 0.5 }).success).toBe(true);
    expect(phase5Schemas.media_control.safeParse({ control: "setVolume", volume: 1.1 }).success).toBe(false);
  });

  it("accepts idempotent playback controls without a volume", () => {
    expect(phase5Schemas.media_control.safeParse({ control: "ensureUnmuted" }).success).toBe(true);
    expect(phase5Schemas.media_control.safeParse({ control: "ensurePlaying" }).success).toBe(true);
  });
});
