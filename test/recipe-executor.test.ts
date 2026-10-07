import { describe, expect, it } from "vitest";
import type { BridgeServer } from "../src/bridge.js";
import { RecipeExecutor } from "../src/recipes/executor.js";
import { RecipeService } from "../src/recipes/service.js";
import type { RecipeRecord, RecipeRepository } from "../src/recipes/types.js";
import { recipeStepsSchema } from "../src/recipes/definition.js";

const baseRecipe: RecipeRecord = {
  id: "recipe-1",
  family: "music.keyboard_sequence",
  scope: "shared",
  origin: "www.musicca.com",
  pageSignature: "/piano",
  capabilities: ["keyboard-input"],
  steps: [{ kind: "input_sequence", events: "{{events}}" }],
  verificationMode: "dispatch",
  status: "approved",
  successRate: 1,
  createdAt: "2026-10-07T00:00:00.000Z",
  updatedAt: "2026-10-07T00:00:00.000Z",
};

function repository(recipe: RecipeRecord = baseRecipe): RecipeRepository {
  return {
    configured: true,
    async get() { return recipe; },
    async search() { return [recipe]; },
    async recordRun() { /* best effort */ },
  };
}

describe("recipe executor", () => {
  function semanticRecipe(steps: unknown[]): RecipeRecord {
    return { ...baseRecipe, id: "semantic-1", family: "semantic.form", origin: "forms.example", pageSignature: "/edit", steps, verificationMode: "strict" };
  }

  it("executes a parameterised keyboard sequence through the existing bridge path", async () => {
    const calls: Array<{ method: string; payload: unknown }> = [];
    const bridge = {
      async requestExtension(method: string, payload: unknown) {
        calls.push({ method, payload });
        if (method === "session_status") return { selectedTabId: 11, tab: { url: "https://www.musicca.com/piano" } };
        if (method === "input_sequence_start") return { sequenceId: "generated", status: "queued", state: "queued", eventCount: 2, dispatchedEvents: 0, inputMayHaveBeenDispatched: false, cleanup: { status: "not_required" }, durationMs: 100 };
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as BridgeServer;
    const executor = new RecipeExecutor(bridge, new RecipeService(repository()));
    const result = await executor.execute({ recipeId: "recipe-1", parameters: {
      events: [{ type: "keyDown", atMs: 0, key: "q", code: "KeyQ" }, { type: "keyUp", atMs: 100, key: "q", code: "KeyQ" }],
    } });

    expect(result).toMatchObject({ status: "submitted", recipeId: "recipe-1", tabId: 11 });
    expect(calls.map((call) => call.method)).toEqual(["session_status", "input_sequence_start"]);
    expect(calls[1]?.payload).toMatchObject({ tabId: 11, events: [{ key: "q" }, { key: "q" }] });
  });

  it("refuses a recipe that does not match the current tab", async () => {
    const bridge = {
      async requestExtension() { return { selectedTabId: 11, tab: { url: "https://example.com/other" } }; },
    } as unknown as BridgeServer;
    const executor = new RecipeExecutor(bridge, new RecipeService(repository()));
    await expect(executor.execute({ recipeId: "recipe-1" })).rejects.toMatchObject({ code: "RECIPE_CONTEXT_MISMATCH" });
  });

  it("executes Google Form-like fill and select with only runtime values", async () => {
    const recipe = semanticRecipe([
      { kind: "semantic_action", find: { query: "Email", role: "textbox" }, act: { kind: "fill", value: "{{email}}" } },
      { kind: "semantic_action", find: { query: "Country", role: "combobox" }, act: { kind: "select", value: "{{country}}" } },
    ]);
    const calls: Array<{ method: string; payload: any }> = [];
    const bridge = { async requestExtension(method: string, payload: any) {
      calls.push({ method, payload });
      if (method === "session_status") return { selectedTabId: 2, tab: { url: "https://forms.example/edit" } };
      if (method === "find") return { matches: [{ frame: { frameId: 0 }, snapshot: { snapshotId: "fresh", revision: 4, nodes: [{ ref: "ephemeral" }] } }] };
      if (method === "act") return { action: { status: "ok", kind: payload.kind, actionId: payload.actionId, verified: true } };
      throw new Error(`unexpected method ${method}`);
    } } as unknown as BridgeServer;
    const result = await new RecipeExecutor(bridge, new RecipeService(repository(recipe))).execute({ recipeId: "semantic-1", parameters: { email: "private@example.com", country: "US" } });
    expect(result.status).toBe("completed");
    expect(calls.filter((call) => call.method === "act").map((call) => call.payload.value)).toEqual(["private@example.com", "US"]);
  });

  it("executes bounded semantic scrolling with a fresh snapshot guard", async () => {
    const recipe = semanticRecipe([{ kind: "semantic_action", find: { query: "Questions" }, act: { kind: "scroll", direction: "down", amount: 600 } }]);
    const calls: Array<{ method: string; payload: any }> = [];
    const bridge = { async requestExtension(method: string, payload: any) {
      calls.push({ method, payload });
      if (method === "session_status") return { selectedTabId: 2, tab: { url: "https://forms.example/edit" } };
      if (method === "find") return { matches: [{ frame: { frameId: 0 }, snapshot: { snapshotId: "fresh", revision: 8, nodes: [{ ref: "volatile-ref" }] } }] };
      if (method === "scroll") return { snapshot: {} };
      throw new Error(`unexpected method ${method}`);
    } } as unknown as BridgeServer;
    await new RecipeExecutor(bridge, new RecipeService(repository(recipe))).execute({ recipeId: "semantic-1" });
    expect(calls.find((call) => call.method === "scroll")?.payload).toMatchObject({ ref: "volatile-ref", snapshotId: "fresh", revision: 8, direction: "down", amount: 600 });
  });

  it("resolves drag/drop selectors afresh and rejects stale-coordinate recipe definitions", async () => {
    const recipe = semanticRecipe([{ kind: "semantic_drag_drop", source: { query: "Upload" }, target: { query: "Drop files" }, durationMs: 300 }]);
    const calls: Array<{ method: string; payload: any }> = [];
    const bridge = { async requestExtension(method: string, payload: any) {
      calls.push({ method, payload });
      if (method === "session_status") return { selectedTabId: 2, tab: { url: "https://forms.example/edit" } };
      if (method === "find") return { matches: [{ frame: { frameId: 0 }, snapshot: { snapshotId: "fresh", revision: 9, nodes: [{ ref: "fresh-ref" }] } }] };
      if (method === "semantic_drag") return { action: { status: "ok", kind: "drag", verified: true } };
      throw new Error(`unexpected method ${method}`);
    } } as unknown as BridgeServer;
    await new RecipeExecutor(bridge, new RecipeService(repository(recipe))).execute({ recipeId: "semantic-1" });
    expect(calls.find((call) => call.method === "semantic_drag")?.payload).toMatchObject({ source: { query: "Upload", limit: 1 }, target: { query: "Drop files", limit: 1 } });
    expect(recipeStepsSchema.safeParse([{ kind: "semantic_drag_drop", source: { query: "Upload", ref: "stale" }, target: { query: "Drop files" } }]).success).toBe(false);
  });

  it("does not replay an uncertain drag failure", async () => {
    const fallback = semanticRecipe([{ kind: "semantic_action", find: { query: "Save" }, act: { kind: "click" } }]);
    const recipe = { ...semanticRecipe([{ kind: "semantic_drag_drop", source: { query: "A" }, target: { query: "B" } }]), status: "champion" as const, fallbackRecipeId: "fallback" };
    const calls: string[] = [];
    const bridge = { async requestExtension(method: string, payload: any) {
      calls.push(method);
      if (method === "session_status") return { selectedTabId: 2, tab: { url: "https://forms.example/edit" } };
      if (method === "find") return { matches: [{ frame: { frameId: 0 }, snapshot: { snapshotId: "fresh", revision: 1, nodes: [{ ref: "ref" }] } }] };
      if (method === "semantic_drag") throw Object.assign(new Error("unknown"), { inputMayHaveBeenDispatched: true });
      throw new Error(`unexpected method ${method}`);
    } } as unknown as BridgeServer;
    const repo: RecipeRepository = { ...repository(recipe), async get(id) { return id === "fallback" ? fallback : recipe; } };
    await expect(new RecipeExecutor(bridge, new RecipeService(repo)).execute({ recipeId: recipe.id })).rejects.toMatchObject({ inputMayHaveBeenDispatched: true });
    expect(calls).not.toContain("act");
  });
});
