import { describe, expect, it, vi } from "vitest";
import type { BridgeServer } from "../src/bridge.js";
import { RecipeExecutor } from "../src/recipes/executor.js";
import { RecipeService } from "../src/recipes/service.js";
import type { RecipeMetrics, RecipeRecord, RecipeRepository, RecipeRunInput } from "../src/recipes/types.js";

const context = {
  scope: "shared" as const,
  origin: "example.com",
  pageSignature: "/editor",
  capabilities: ["semantic-dom"],
  verificationMode: "strict",
  createdAt: "2026-10-07T00:00:00.000Z",
  updatedAt: "2026-10-07T00:00:00.000Z",
};

function recipe(id: string, status: RecipeRecord["status"], steps: unknown[] = [{ kind: "semantic_action" }], fallbackRecipeId: string | null = null): RecipeRecord {
  return { id, family: "semantic.button_click", ...context, steps, status, fallbackRecipeId, successRate: 1 };
}

function metrics(recipeId: string, overrides: Partial<RecipeMetrics> = {}): RecipeMetrics {
  return {
    recipeId,
    sampleCount: 3,
    successCount: 3,
    failureCount: 0,
    uncertainCount: 0,
    successRate: 1,
    measuredReplayCount: 3,
    measuredSuccessCount: 3,
    replaySuccessRate: 1,
    verifiedSuccessCount: 3,
    fallbackCount: 0,
    p50Ms: 80,
    p95Ms: 80,
    recentSuccesses: 3,
    ...overrides,
  };
}

function promotionRepository(store: RecipeRecord[], metricStore: Map<string, RecipeMetrics>, runs: RecipeRunInput[] = []): RecipeRepository {
  return {
    configured: true,
    async get(id) { return store.find((item) => item.id === id); },
    async search(query) { return store.filter((item) => item.origin === query.origin && item.pageSignature === query.pageSignature && item.family === query.family); },
    async recordRun(input) { runs.push(input); },
    async metrics(id) { return metricStore.get(id) ?? metrics(id, { sampleCount: 0, measuredReplayCount: 0, measuredSuccessCount: 0, replaySuccessRate: 0, p95Ms: null, p50Ms: null }); },
    async promote(id, fallbackRecipeId) {
      const selected = store.find((item) => item.id === id);
      if (selected) {
        selected.status = "champion";
        selected.fallbackRecipeId = fallbackRecipeId ?? null;
      }
      const prior = store.find((item) => item.id === fallbackRecipeId);
      if (prior) prior.status = "retired";
    },
    async degrade(id) {
      const selected = store.find((item) => item.id === id);
      if (selected) selected.status = "degraded";
    },
  };
}

describe("recipe evaluation and promotion", () => {
  it("keeps candidate creation trial-only and does not promote without replay evidence", async () => {
    const store: RecipeRecord[] = [];
    const repository: RecipeRepository = {
      configured: true,
      async get(id) { return store.find((item) => item.id === id); },
      async search() { return store; },
      async recordRun() { /* no-op */ },
      async createCandidate(input) {
        expect(input.status).toBe("trial");
        const created = recipe("candidate-1", input.status ?? "candidate");
        store.push(created);
        return created;
      },
      async metrics(id) { return metrics(id, { sampleCount: 0, measuredReplayCount: 0, measuredSuccessCount: 0, replaySuccessRate: 0, p95Ms: null, p50Ms: null }); },
    };
    const service = new RecipeService(repository);
    const candidate = await service.createCandidate({ family: "semantic.button_click", origin: context.origin, pageSignature: context.pageSignature, capabilities: context.capabilities, steps: [{ kind: "semantic_action", find: { query: "Save" }, act: { kind: "click" } }], status: "champion" });
    expect(candidate.status).toBe("trial");
    await expect(service.promote(candidate.id)).resolves.toMatchObject({ status: "not_ready", reason: "insufficient_measured_replays" });
  });

  it("promotes a reliable faster trial and preserves the prior champion", async () => {
    const candidate = recipe("candidate-1", "trial");
    const champion = recipe("champion-1", "champion", [{}, {}]);
    const store = [candidate, champion];
    const repository = promotionRepository(store, new Map([
      [candidate.id, metrics(candidate.id, { p95Ms: 80 })],
      [champion.id, metrics(champion.id, { p95Ms: 120 })],
    ]));
    const result = await new RecipeService(repository).promote(candidate.id);
    expect(result).toMatchObject({ status: "promoted", reason: "lower_p95_latency" });
    expect(candidate).toMatchObject({ status: "champion", fallbackRecipeId: champion.id });
    expect(champion.status).toBe("retired");
  });

  it("does not replace a reliable champion with a faster unreliable trial", async () => {
    const candidate = recipe("candidate-1", "trial");
    const champion = recipe("champion-1", "champion");
    const repository = promotionRepository([candidate, champion], new Map([
      [candidate.id, metrics(candidate.id, { measuredSuccessCount: 2, replaySuccessRate: 2 / 3, p95Ms: 20 })],
      [champion.id, metrics(champion.id, { p95Ms: 100 })],
    ]));
    await expect(new RecipeService(repository).promote(candidate.id)).resolves.toMatchObject({ status: "not_ready", reason: "reliability_floor_not_met" });
    expect(candidate.status).toBe("trial");
    expect(champion.status).toBe("champion");
  });
});

describe("recipe degradation and bounded fallback", () => {
  it("does not record or promote a pending keyboard dispatch", async () => {
    const trial = recipe("trial-1", "trial", [{ kind: "input_sequence", events: [{ type: "keyDown", atMs: 0, key: "q" }, { type: "keyUp", atMs: 10, key: "q" }] }]);
    trial.family = "music.keyboard_sequence";
    trial.capabilities = ["keyboard-input"];
    trial.verificationMode = "dispatch";
    const runs: RecipeRunInput[] = [];
    const repository = promotionRepository([trial], new Map(), runs);
    let promoted = false;
    const originalPromote = repository.promote;
    repository.promote = async (...args) => { promoted = true; await originalPromote?.(...args); };
    const bridge = {
      async requestExtension(method: string) {
        if (method === "session_status") return { selectedTabId: 1, tab: { url: "https://example.com/editor" } };
        if (method === "input_sequence_start") return { sequenceId: "sequence-1", status: "queued", state: "queued", eventCount: 2, dispatchedEvents: 0, inputMayHaveBeenDispatched: false, cleanup: { status: "pending" }, durationMs: 1 };
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as BridgeServer;

    const result = await new RecipeExecutor(bridge, new RecipeService(repository)).execute({ recipeId: trial.id });
    expect(result).toMatchObject({ status: "submitted" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runs).toHaveLength(0);
    expect(promoted).toBe(false);
  });

  it("records and promotes only after a sequence reaches terminal completion", async () => {
    const trial = recipe("trial-1", "trial", [{ kind: "input_sequence", events: [{ type: "keyDown", atMs: 0, key: "q", code: "KeyQ" }, { type: "keyUp", atMs: 1, key: "q", code: "KeyQ" }] }]);
    trial.family = "music.keyboard_sequence";
    trial.capabilities = ["keyboard-input"];
    trial.verificationMode = "dispatch";
    const runs: RecipeRunInput[] = [];
    const repository = promotionRepository([trial], new Map(), runs);
    let state = "running";
    const bridge = {
      async requestExtension(method: string) {
        if (method === "session_status") return { selectedTabId: 1, tab: { url: "https://example.com/editor" } };
        if (method === "input_sequence_start") return { sequenceId: "sequence-1", status: "queued", state: "queued", eventCount: 2, dispatchedEvents: 0, inputMayHaveBeenDispatched: false, cleanup: { status: "pending" }, durationMs: 1 };
        if (method === "input_sequence_status") return { sequenceId: "sequence-1", status: state, state, eventCount: 2, dispatchedEvents: state === "completed" ? 2 : 0, inputMayHaveBeenDispatched: state === "completed", cleanup: { status: "completed" }, durationMs: 1 };
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as BridgeServer;

    const result = await new RecipeExecutor(bridge, new RecipeService(repository)).execute({ recipeId: trial.id });
    expect(result).toMatchObject({ status: "submitted" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runs).toHaveLength(0);
    state = "completed";
    await vi.waitFor(() => expect(runs).toHaveLength(1), { timeout: 1_000 });
    expect(runs[0]).toMatchObject({ recipeId: trial.id, success: true, measuredReplay: true });
  });

  it("does not replay or degrade after an uncertain input failure", async () => {
    const champion = recipe("champion-1", "champion", [{ kind: "semantic_action", find: { query: "Save" }, act: { kind: "click" } }], "fallback-1");
    const fallback = recipe("fallback-1", "retired", [{ kind: "input_sequence", events: [{ type: "keyDown", atMs: 0, key: "q" }] }]);
    const runs: RecipeRunInput[] = [];
    const repository = promotionRepository([champion, fallback], new Map(), runs);
    const calls: string[] = [];
    const bridge = {
      async requestExtension(method: string) {
        calls.push(method);
        if (method === "session_status") return { selectedTabId: 1, tab: { url: "https://example.com/editor" } };
        if (method === "find") return { matches: [{ snapshot: { snapshotId: "fresh", revision: 1, nodes: [{ ref: "save" }] }, frame: { frameId: 0 } }] };
        throw Object.assign(new Error("verification failed after click"), { inputMayHaveBeenDispatched: true });
      },
    } as unknown as BridgeServer;
    await expect(new RecipeExecutor(bridge, new RecipeService(repository)).execute({ recipeId: champion.id })).rejects.toThrow("verification failed after click");
    expect(calls).toEqual(["session_status", "find", "act"]);
    expect(champion.status).toBe("champion");
    expect(runs[0]).toMatchObject({ uncertainOutcome: true, measuredReplay: true });
  });

  it("does not replay when a mutating error omits input disposition", async () => {
    const champion = recipe("champion-1", "champion", [{ kind: "semantic_action", find: { query: "Save" }, act: { kind: "click" } }], "fallback-1");
    const fallback = recipe("fallback-1", "retired", [{ kind: "input_sequence", events: [{ type: "keyDown", atMs: 0, key: "q" }] }]);
    const runs: RecipeRunInput[] = [];
    const repository = promotionRepository([champion, fallback], new Map(), runs);
    const calls: string[] = [];
    const bridge = {
      async requestExtension(method: string) {
        calls.push(method);
        if (method === "session_status") return { selectedTabId: 1, tab: { url: "https://example.com/editor" } };
        if (method === "find") return { matches: [{ snapshot: { snapshotId: "fresh", revision: 1, nodes: [{ ref: "save" }] }, frame: { frameId: 0 } }] };
        throw new Error("mutating error without disposition");
      },
    } as unknown as BridgeServer;
    await expect(new RecipeExecutor(bridge, new RecipeService(repository)).execute({ recipeId: champion.id })).rejects.toThrow("mutating error without disposition");
    expect(calls).toEqual(["session_status", "find", "act"]);
    expect(champion.status).toBe("champion");
  });

  it("does not replay after an earlier successful mutation", async () => {
    const champion = recipe("champion-1", "champion", [
      { kind: "semantic_action", find: { query: "Save" }, act: { kind: "click" } },
      { kind: "semantic_action", find: { query: "Missing" }, act: { kind: "click" } },
    ], "fallback-1");
    const fallback = recipe("fallback-1", "retired", [{ kind: "input_sequence", events: [{ type: "keyDown", atMs: 0, key: "q" }] }]);
    const runs: RecipeRunInput[] = [];
    const repository = promotionRepository([champion, fallback], new Map(), runs);
    const calls: string[] = [];
    const bridge = {
      async requestExtension(method: string, payload: any) {
        calls.push(method);
        if (method === "session_status") return { selectedTabId: 1, tab: { url: "https://example.com/editor" } };
        if (method === "find") return payload.query === "Save" ? { matches: [{ snapshot: { snapshotId: "fresh", revision: 1, nodes: [{ ref: "save" }] }, frame: { frameId: 0 } }] } : { matches: [] };
        if (method === "act") return { action: { status: "ok", taskSuccessVerified: false } };
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as BridgeServer;
    await expect(new RecipeExecutor(bridge, new RecipeService(repository)).execute({ recipeId: champion.id })).rejects.toThrow("target was not found");
    expect(calls).toEqual(["session_status", "find", "act", "find"]);
    expect(champion.status).toBe("champion");
  });

  it("does not mark an unverified semantic success as verified", async () => {
    const trial = recipe("trial-1", "trial", [{ kind: "semantic_action", find: { query: "Save" }, act: { kind: "click" } }]);
    const runs: RecipeRunInput[] = [];
    const repository = promotionRepository([trial], new Map(), runs);
    const bridge = {
      async requestExtension(method: string) {
        if (method === "session_status") return { selectedTabId: 1, tab: { url: "https://example.com/editor" } };
        if (method === "find") return { matches: [{ snapshot: { snapshotId: "fresh", revision: 1, nodes: [{ ref: "save" }] }, frame: { frameId: 0 } }] };
        if (method === "act") return { action: { status: "ok", verificationState: "not_requested", taskSuccessVerified: false } };
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as BridgeServer;
    await new RecipeExecutor(bridge, new RecipeService(repository)).execute({ recipeId: trial.id });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0]).toMatchObject({ success: true, measuredReplay: true, verifiedSuccess: false });
  });

  it("records a returned failed sequence as failure", async () => {
    const trial = recipe("trial-1", "trial", [{ kind: "input_sequence", events: [{ type: "keyDown", atMs: 0, key: "q", code: "KeyQ" }, { type: "keyUp", atMs: 1, key: "q", code: "KeyQ" }] }]);
    trial.family = "music.keyboard_sequence";
    const runs: RecipeRunInput[] = [];
    const repository = promotionRepository([trial], new Map(), runs);
    const bridge = {
      async requestExtension(method: string) {
        if (method === "session_status") return { selectedTabId: 1, tab: { url: "https://example.com/editor" } };
        if (method === "input_sequence_start") return { sequenceId: "sequence-1", status: "failed", state: "failed_before_input", inputMayHaveBeenDispatched: false };
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as BridgeServer;
    await expect(new RecipeExecutor(bridge, new RecipeService(repository)).execute({ recipeId: trial.id })).rejects.toThrow("did not complete successfully");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0]).toMatchObject({ success: false, measuredReplay: true, verifiedSuccess: false, uncertainOutcome: false });
  });

  it("degrades a champion after a verified failure and uses its retained fallback once", async () => {
    const champion = recipe("champion-1", "champion", [{ kind: "semantic_action", find: { query: "Missing" }, act: { kind: "click" } }], "fallback-1");
    const fallback = recipe("fallback-1", "retired", [{ kind: "input_sequence", events: [{ type: "keyDown", atMs: 0, key: "q" }, { type: "keyUp", atMs: 1, key: "q" }] }]);
    const runs: RecipeRunInput[] = [];
    const repository = promotionRepository([champion, fallback], new Map(), runs);
    const calls: string[] = [];
    const bridge = {
      async requestExtension(method: string) {
        calls.push(method);
        if (method === "session_status") return { selectedTabId: 1, tab: { url: "https://example.com/editor" } };
        if (method === "find") return { matches: [] };
        if (method === "input_sequence_start") return { sequenceId: "fresh-seq", status: "completed", state: "completed", eventCount: 2, dispatchedEvents: 2, inputMayHaveBeenDispatched: true, cleanup: { status: "not_required" }, durationMs: 5 };
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as BridgeServer;
    const result = await new RecipeExecutor(bridge, new RecipeService(repository)).execute({ recipeId: champion.id });
    expect(result).toMatchObject({ status: "fallback_completed", degradedRecipeId: champion.id, fallbackRecipeId: fallback.id });
    expect(champion.status).toBe("degraded");
    expect(calls).toEqual(["session_status", "find", "session_status", "input_sequence_start"]);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ recipeId: fallback.id, fallbackUsed: true, measuredReplay: true });
  });
});
