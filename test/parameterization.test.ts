import { describe, expect, it } from "vitest";
import { parameterizeSemanticTrace } from "../src/recipes/parameterization.js";

describe("semantic trace parameterization", () => {
  it("compiles a labelled form and never stores entered private values", () => {
    const compiled = parameterizeSemanticTrace([
      { query: "Email address", role: "textbox", action: { kind: "fill", value: "person@example.com" } },
      { query: "Full name", role: "textbox", action: { kind: "fill", value: "Ada Lovelace" } },
      { query: "Country", role: "combobox", action: { kind: "select", value: "United Kingdom" } },
      { query: "Submit", role: "button", action: { kind: "click" } },
    ]);
    expect(compiled?.family).toBe("form");
    const json = JSON.stringify(compiled);
    expect(json).toContain("{{email_address}}");
    expect(json).toContain("{{full_name}}");
    expect(json).toContain("{{country}}");
    expect(json).not.toContain("person@example.com");
    expect(json).not.toContain("Ada Lovelace");
    expect(json).not.toContain("United Kingdom");
    const token = parameterizeSemanticTrace([
      { query: "Access token", role: "textbox", action: { kind: "fill", value: "tok_live_very_private" } },
    ]);
    expect(JSON.stringify(token)).not.toContain("tok_live_very_private");
  });

  it("preserves safe public scroll constants and parameterizes typed keys", () => {
    const compiled = parameterizeSemanticTrace([
      { query: "Results list", role: "region", action: { kind: "scroll", direction: "down", amount: 480 } },
      { query: "Search", role: "textbox", action: { kind: "press", key: "Enter" } },
    ]);
    expect(compiled?.family).toBe("semantic.control_action");
    expect(compiled?.steps).toContainEqual(expect.objectContaining({ act: { kind: "scroll", direction: "down", amount: 480 } }));
    expect(compiled?.steps).toContainEqual(expect.objectContaining({ act: { kind: "press", key: "{{key}}" } }));
  });

  it("classifies a scroll-only trace", () => {
    const compiled = parameterizeSemanticTrace([
      { query: "Results", role: "region", action: { kind: "scroll", direction: "down", amount: 300 } },
    ]);
    expect(compiled?.family).toBe("scroll");
  });

  it("compiles structured semantic drag/drop and rejects coordinate-only traces", () => {
    const drag = parameterizeSemanticTrace([
      {
        query: "Move card",
        action: {
          kind: "drag_drop",
          source: { query: "Card A", role: "listitem" },
          target: { query: "Done", role: "region" },
        },
      },
    ]);
    expect(drag?.family).toBe("drag_drop");
    expect(drag?.steps).toEqual([{
      kind: "semantic_drag_drop",
      source: { query: "Card A", role: "listitem", limit: 1 },
      target: { query: "Done", role: "region", limit: 1 },
    }]);

    expect(parameterizeSemanticTrace([{
      query: "Move card",
      action: { kind: "drag_drop", source: { x: 12, y: 20 }, target: { x: 80, y: 90 } },
    }])).toBeUndefined();
    expect(parameterizeSemanticTrace([{
      query: "A9f4d2e1c7b8a6f5e4d3c2b1a0987654",
      action: { kind: "click" },
    }])).toBeUndefined();
  });

  it("supports the full sixteen-step schema and distils adjacent overwrites", () => {
    const events = Array.from({ length: 8 }, (_, index) => ({
      query: `Field ${index + 1}`,
      role: "textbox",
      action: { kind: "fill", value: `value-${index}` },
    }));
    events.splice(1, 0,
      { query: "Field 1", role: "textbox", action: { kind: "fill", value: "retry-1" } },
      { query: "Field 1", role: "textbox", action: { kind: "fill", value: "final-1" } });
    const compiled = parameterizeSemanticTrace(events);
    expect(compiled?.steps).toHaveLength(8);
    expect(compiled?.steps[0]).toMatchObject({ act: { value: "{{field_1}}" } });
    expect(parameterizeSemanticTrace(Array.from({ length: 17 }, (_, index) => ({
      query: `Field ${index}`,
      action: { kind: "click" },
    })))).toBeUndefined();
  });
});
