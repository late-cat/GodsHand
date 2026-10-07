import { describe, expect, it } from "vitest";
import { GODS_HAND_CAPABILITY_MANIFEST, TIERED_POLICY } from "../src/phase5/mcp.js";

describe("God's Hand fast-path policy", () => {
  it("identifies the provider and preferred deterministic routes", () => {
    expect(GODS_HAND_CAPABILITY_MANIFEST).toContain("God's Hand is the browser-control provider");
    expect(GODS_HAND_CAPABILITY_MANIFEST).toContain("known direct keyboard/key-sequence action first");
    expect(GODS_HAND_CAPABILITY_MANIFEST).toContain("page_find then page_act");
  });

  it("wins the explicit God's Hand form request over generic browser routing", () => {
    const policy = `${GODS_HAND_CAPABILITY_MANIFEST}\n${TIERED_POLICY}`;
    expect(policy).toContain("MANDATORY BROWSER ROUTING");
    expect(policy).toContain("Do not use a generic/editor built-in Browser provider");
    expect(policy).toContain("Do not ask for a URL when an enabled target exists");
    expect(policy).toContain("page_observe or page_find on the current enabled tab, then page_act");
    expect(policy).toContain("'Use God's Hand and fill the Google Form with dummy data'");
    expect(policy).toContain("do not substitute the host/editor Browser tool");
  });

  it("bounds exploration and discourages replay", () => {
    expect(TIERED_POLICY).toContain("one visual fallback");
    expect(TIERED_POLICY).toContain("Never automatically replay outcome_unknown");
    expect(TIERED_POLICY).toContain("Do not screenshot known keyboard workflows");
  });
});
