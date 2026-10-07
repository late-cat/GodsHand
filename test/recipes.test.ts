import { describe, expect, it } from "vitest";
import { RecipeService } from "../src/recipes/service.js";
import { SupabaseRecipeRepository } from "../src/recipes/supabase-repository.js";
import type { RecipeRepository } from "../src/recipes/types.js";

describe("recipe registry", () => {
  it("reads bounded recipe records from Supabase REST", async () => {
    let requestedUrl = "";
    const repository = new SupabaseRecipeRepository({
      url: "https://example.supabase.co",
      key: "publishable-test-key",
      fetcher: async (input) => {
        requestedUrl = String(input);
        return new Response(JSON.stringify([{
          id: "recipe-1",
          family: "music.keyboard_sequence",
          scope: "shared",
          origin: "www.musicca.com",
          page_signature: "/piano",
          capabilities: ["keyboard-input"],
          steps: [{ tool: "page_key_press" }],
          verification_mode: "dispatch",
          status: "approved",
          success_rate: 0.99,
          created_at: "2026-10-07T00:00:00.000Z",
          updated_at: "2026-10-07T00:00:00.000Z",
        }]), { status: 200 });
      },
    });

    const recipes = await repository.search({ origin: "www.musicca.com", pageSignature: "/piano" });
    expect(requestedUrl).toContain("origin=eq.www.musicca.com");
    expect(requestedUrl).toContain("page_signature=eq.%2Fpiano");
    expect(recipes[0]).toMatchObject({ id: "recipe-1", family: "music.keyboard_sequence", successRate: 0.99 });
  });

  it("decorates tab listings with short hints without failing browser work", async () => {
    const repository: RecipeRepository = {
      configured: true,
      async get() { return undefined; },
      async search() {
        return [{
          id: "recipe-1",
          family: "semantic.button_click",
          scope: "shared",
          origin: "the-internet.herokuapp.com",
          pageSignature: "/add_remove_elements/",
          capabilities: ["semantic-dom"],
          steps: [{ tool: "page_find" }, { tool: "page_act" }],
          verificationMode: "lightweight",
          status: "approved",
          successRate: 1,
          createdAt: "2026-10-07T00:00:00.000Z",
          updatedAt: "2026-10-07T00:00:00.000Z",
        }];
      },
      async recordRun() { /* best effort */ },
    };
    const service = new RecipeService(repository);
    const result = await service.decorateTabListing({ tabs: [{ url: "https://the-internet.herokuapp.com/add_remove_elements/" }] });
    expect(result.tabs[0]).toMatchObject({ recipeHints: [{ id: "recipe-1", family: "semantic.button_click" }] });
    expect(result.tabs[0]).not.toHaveProperty("recipeHints[0].steps");
  });

  it("selects a champion before a newer trial for the matching fast path", async () => {
    const records = [
      {
        id: "trial-1", family: "semantic.button_click", scope: "shared" as const, origin: "example.com", pageSignature: "/editor", capabilities: ["semantic-dom"], steps: [], verificationMode: "dispatch", status: "trial" as const, fallbackRecipeId: null, successRate: 1, createdAt: "2026-10-07T00:00:00.000Z", updatedAt: "2026-10-08T00:00:00.000Z",
      },
      {
        id: "champion-1", family: "semantic.button_click", scope: "shared" as const, origin: "example.com", pageSignature: "/editor", capabilities: ["semantic-dom"], steps: [], verificationMode: "dispatch", status: "champion" as const, fallbackRecipeId: null, successRate: 0.99, createdAt: "2026-10-07T00:00:00.000Z", updatedAt: "2026-10-07T00:00:00.000Z",
      },
    ];
    const repository: RecipeRepository = {
      configured: true,
      async get(id) { return records.find((item) => item.id === id); },
      async search() { return records; },
      async recordRun() { /* no-op */ },
    };
    await expect(new RecipeService(repository).best({ origin: "example.com", pageSignature: "/editor" })).resolves.toMatchObject({ id: "champion-1" });
  });

  it("writes new candidates as trials and computes replay latency metrics", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const repository = new SupabaseRecipeRepository({
      url: "https://example.supabase.co",
      key: "publishable-test-key",
      fetcher: async (input, init) => {
        const url = String(input);
        requests.push({ url, init });
        if (url.includes("recipe_runs?")) {
          return new Response(JSON.stringify([
            { success: true, execution_time_ms: 30, measured_replay: true, verified_success: true, uncertain_outcome: false },
            { success: true, execution_time_ms: 10, measured_replay: true, verified_success: true, uncertain_outcome: false },
            { success: false, execution_time_ms: 20, measured_replay: true, verified_success: false, uncertain_outcome: false },
            { success: true, execution_time_ms: 999, measured_replay: false, uncertain_outcome: false },
          ]), { status: 200 });
        }
        if (url.includes("recipe_versions")) return new Response(null, { status: 204 });
        return new Response(JSON.stringify([{
          id: "candidate-1",
          family: "semantic.button_click",
          scope: "shared",
          origin: "example.com",
          page_signature: "/editor",
          capabilities: ["semantic-dom"],
          steps: [],
          verification_mode: "strict",
          status: "trial",
          success_rate: 0,
          created_at: "2026-10-07T00:00:00.000Z",
          updated_at: "2026-10-07T00:00:00.000Z",
        }]), { status: 200 });
      },
    });

    const created = await repository.createCandidate?.({
      family: "semantic.button_click",
      origin: "example.com",
      pageSignature: "/editor",
      capabilities: ["semantic-dom"],
      steps: [],
      status: "champion",
    });
    expect(created?.status).toBe("trial");
    const body = JSON.parse(String(requests[0]?.init?.body));
    expect(body.status).toBe("trial");

    const result = await repository.metrics("candidate-1");
    expect(result).toMatchObject({ measuredReplayCount: 3, measuredSuccessCount: 2, replaySuccessRate: 2 / 3, verifiedSuccessCount: 2, p50Ms: 20, p95Ms: 30 });
  });

  it("accepts an empty 201 response for return=minimal writes", async () => {
    const requests: string[] = [];
    const repository = new SupabaseRecipeRepository({
      url: "https://example.supabase.co",
      key: "publishable-test-key",
      fetcher: async (input) => {
        const url = String(input);
        requests.push(url);
        if (url.includes("on_conflict=source_run_key")) return new Response(JSON.stringify([{
          id: "checkpoint-1", family: "semantic.button_click", scope: "shared", origin: "example.com", page_signature: "/editor",
          capabilities: ["semantic-dom"], steps: [], verification_mode: "strict", status: "trial", success_rate: 0,
          created_at: "2026-10-07T00:00:00.000Z", updated_at: "2026-10-07T00:00:00.000Z",
        }]), { status: 201 });
        if (url.includes("source_run_key")) return new Response("[]", { status: 200 });
        if (url.includes("recipe_versions")) return new Response("", { status: 201 });
        return new Response(JSON.stringify([{
          id: "checkpoint-1", family: "semantic.button_click", scope: "shared", origin: "example.com", page_signature: "/editor",
          capabilities: ["semantic-dom"], steps: [], verification_mode: "strict", status: "trial", success_rate: 0,
          created_at: "2026-10-07T00:00:00.000Z", updated_at: "2026-10-07T00:00:00.000Z",
        }]), { status: 201 });
      },
    });

    await expect(repository.createCandidate?.({
      family: "semantic.button_click", origin: "example.com", pageSignature: "/editor", capabilities: [], steps: [], sourceRunId: "run-not-a-uuid",
    })).resolves.toMatchObject({ id: "checkpoint-1", status: "trial" });
    expect(requests.some((url) => url.includes("recipe_versions"))).toBe(true);
  });

  it("keeps checkpoint retries on one source-run row and does not demote a promoted row", async () => {
    let sourceLookupCount = 0;
    let upsertCount = 0;
    const row = {
      id: "checkpoint-1", family: "semantic.button_click", scope: "shared", origin: "example.com", page_signature: "/editor",
      capabilities: ["semantic-dom"], steps: [], verification_mode: "strict", status: "trial", success_rate: 0,
      created_at: "2026-10-07T00:00:00.000Z", updated_at: "2026-10-07T00:00:00.000Z",
    };
    const repository = new SupabaseRecipeRepository({
      url: "https://example.supabase.co", key: "publishable-test-key",
      fetcher: async (input) => {
        const url = String(input);
        if (url.includes("on_conflict=source_run_key")) { upsertCount += 1; return new Response(JSON.stringify([row]), { status: 201 }); }
        if (url.includes("source_run_key")) {
          sourceLookupCount += 1;
          return new Response(sourceLookupCount === 1 ? "[]" : JSON.stringify([{ ...row, status: "trial" }]), { status: 200 });
        }
        return new Response("", { status: 201 });
      },
    });
    const input = { family: "semantic.button_click", origin: "example.com", pageSignature: "/editor", capabilities: [], steps: [], sourceRunId: "run-with-opaque-id" };
    const first = await repository.createCandidate(input);
    const second = await repository.createCandidate(input);
    expect(first.id).toBe(second.id);
    expect(upsertCount).toBe(2);

    const promotedRepository = new SupabaseRecipeRepository({
      url: "https://example.supabase.co", key: "publishable-test-key",
      fetcher: async (input) => String(input).includes("source_run_key")
        ? new Response(JSON.stringify([{ ...row, status: "champion" }]), { status: 200 })
        : new Response("", { status: 500 }),
    });
    await expect(promotedRepository.createCandidate(input)).resolves.toMatchObject({ id: "checkpoint-1", status: "champion" });
  });

  it("reports schema/read failures without treating them as a healthy empty registry", async () => {
    const repository = new SupabaseRecipeRepository({
      url: "https://private.example.supabase.co", key: "publishable-test-key",
      fetcher: async () => new Response("server secret should not escape", { status: 400 }),
    });
    const result = await repository.searchWithDiagnostics({ family: "semantic.button_click" });
    expect(result.recipes).toEqual([]);
    expect(result.diagnostics).toMatchObject({ healthy: false, code: "RECIPE_REGISTRY_SCHEMA_ERROR", status: 400, stage: "read" });
    expect(JSON.stringify(result.diagnostics)).not.toContain("private.example");
    expect(JSON.stringify(result.diagnostics)).not.toContain("server secret");

    const timeout = new SupabaseRecipeRepository({
      url: "https://example.supabase.co", key: "publishable-test-key",
      fetcher: async () => { throw new DOMException("network internals", "AbortError"); },
    });
    await expect(timeout.search({ family: "semantic.button_click" })).rejects.toMatchObject({ code: "RECIPE_REGISTRY_TIMEOUT", stage: "read" });
    expect(timeout.diagnostics()).toMatchObject({ healthy: false, code: "RECIPE_REGISTRY_TIMEOUT" });
  });

  it("exposes service read diagnostics while keeping fast hints best effort", async () => {
    const service = new RecipeService({
      configured: true,
      async get() { return undefined; },
      async search() { throw new Error("private backend response"); },
      async recordRun() { return false; },
      diagnostics() { return { configured: true, healthy: false, code: "RECIPE_REGISTRY_TIMEOUT", stage: "read" }; },
    });
    const result = await service.searchWithDiagnostics({ family: "semantic.button_click" });
    expect(result.recipes).toEqual([]);
    expect(result.diagnostics).toMatchObject({ healthy: false, code: "RECIPE_REGISTRY_TIMEOUT" });
    await expect(service.hintsForTab({ url: "https://example.com/editor" })).resolves.toEqual([]);
  });

  it("surfaces a failed version write as safe structured status", async () => {
    const repository = new SupabaseRecipeRepository({
      url: "https://private.example.supabase.co", key: "publishable-test-key",
      fetcher: async (input) => {
        const url = String(input);
        if (url.includes("on_conflict=source_run_key")) return new Response(JSON.stringify([{
          id: "checkpoint-2", family: "semantic.button_click", scope: "shared", origin: "example.com", page_signature: "/editor",
          capabilities: [], steps: [], verification_mode: "dispatch", status: "trial", success_rate: 0,
          created_at: "2026-10-07T00:00:00.000Z", updated_at: "2026-10-07T00:00:00.000Z",
        }]), { status: 201 });
        if (url.includes("source_run_key")) return new Response("[]", { status: 200 });
        if (url.includes("recipe_versions")) return new Response("secret database details", { status: 500 });
        return new Response(JSON.stringify([{
          id: "checkpoint-2", family: "semantic.button_click", scope: "shared", origin: "example.com", page_signature: "/editor",
          capabilities: [], steps: [], verification_mode: "dispatch", status: "trial", success_rate: 0,
          created_at: "2026-10-07T00:00:00.000Z", updated_at: "2026-10-07T00:00:00.000Z",
        }]), { status: 201 });
      },
    });
    await expect(repository.createCandidate({ family: "semantic.button_click", origin: "example.com", pageSignature: "/editor", capabilities: [], steps: [], sourceRunId: "opaque-run" }))
      .rejects.toMatchObject({ code: "RECIPE_REGISTRY_HTTP_ERROR", status: 500, stage: "write" });
    expect(JSON.stringify(repository.diagnostics())).not.toContain("secret");
  });
});
