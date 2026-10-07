import { describe, expect, it } from "vitest";
import { InvisibleRecipeCompiler } from "../src/recipes/compiler.js";
import { RecipeService } from "../src/recipes/service.js";
import type { RecipeCandidateInput, RecipeRecord, RecipeRepository } from "../src/recipes/types.js";

function fakeRepository(store: RecipeRecord[], inputs: RecipeCandidateInput[] = []): RecipeRepository {
  return {
    configured: true,
    async get(id) { return store.find((recipe) => recipe.id === id); },
    async search(query) { return store.filter((recipe) => recipe.origin === query.origin && recipe.pageSignature === query.pageSignature && recipe.family === query.family); },
    async recordRun() { /* no-op */ },
    async createCandidate(input) {
      inputs.push(input);
      const recipe: RecipeRecord = {
        id: `candidate-${store.length + 1}`,
        family: input.family,
        scope: input.scope ?? "shared",
        origin: input.origin,
        pageSignature: input.pageSignature,
        capabilities: input.capabilities,
        steps: input.steps,
        verificationMode: input.verificationMode ?? "dispatch",
        status: input.status ?? "trial",
        successRate: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      store.push(recipe);
      return recipe;
    },
  };
}

function tabListing() {
  return { tabs: [{ tabId: 7, origin: "https://example.test", url: "https://example.test/editor" }] };
}

describe("invisible recipe compiler", () => {
  it("learns a direct keyboard action without a training command", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing({ tabs: [{ tabId: 7, origin: "https://www.musicca.com", url: "https://www.musicca.com/piano" }] });
    compiler.recordKeyPress({ tabId: 7, key: "q", code: "KeyQ", holdMs: 100 }, { status: "completed" });
    await new Promise((resolve) => setTimeout(resolve, 1_650));
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ family: "music.keyboard_sequence", status: "trial", origin: "www.musicca.com", pageSignature: "/piano" });
  });

  it("requires an explicit verified boundary for a semantic action", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing(tabListing());
    compiler.startRun({ runId: "verified-action", tabId: 7 });
    compiler.recordFind({ tabId: 7, query: "Save", role: "button" }, { matches: [{ ref: "fresh" }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "fresh", expected: { kind: "text", value: "Saved" } }, { status: "ok" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store).toHaveLength(0);
    expect((await compiler.completeRun({ runId: "verified-action", outcome: "verified_success" })).status).toBe("candidate_created");
    expect(store[0]?.verificationMode).toBe("strict");
  });

  it("harvests a normal verified form boundary without a training command", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing(tabListing());
    compiler.recordFind({ tabId: 7, query: "Email", role: "textbox" }, { matches: [{ ref: "email-ref" }] });
    compiler.recordAct({ tabId: 7, kind: "fill", ref: "email-ref", value: "person@example.com" }, { status: "completed" });
    compiler.recordFind({ tabId: 7, query: "Submit", role: "button" }, { matches: [{ ref: "submit-ref" }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "submit-ref", expected: { kind: "text", value: "Response recorded" } }, { status: "ok", taskSuccessVerified: true });
    await new Promise((resolve) => setTimeout(resolve, 1_650));
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ family: "form", status: "trial" });
    expect(JSON.stringify(store[0])).not.toContain("person@example.com");
  });

  it("captures observe-to-act form traces and debounces the implicit completion", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing({ selectedTabId: 7, tabs: [{ tabId: 7, origin: "https://example.test", url: "https://example.test/form" }] });
    compiler.recordObserve({}, {
      snapshots: [{ snapshot: {
        url: "https://example.test/form",
        nodes: [
          { ref: "email-ref", name: "Email", role: "textbox" },
          { ref: "submit-ref", name: "Submit", role: "button" },
        ],
      } }],
    });
    compiler.recordAct({ kind: "fill", ref: "email-ref", value: "person@example.com" }, { tabId: 7, status: "ok", taskSuccessVerified: true });
    compiler.recordAct({ kind: "click", ref: "submit-ref", expected: { kind: "text", value: "Saved" } }, { tabId: 7, status: "ok", taskSuccessVerified: true });
    await new Promise((resolve) => setTimeout(resolve, 1_650));
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ family: "form", origin: "example.test", pageSignature: "/form" });
    expect(JSON.stringify(store[0])).not.toContain("person@example.com");
  });

  it("does not learn an unverified atomic semantic click", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing(tabListing());
    compiler.recordFind({ tabId: 7, query: "Add Element", role: "button" }, { matches: [{ ref: "fresh" }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "fresh" }, { status: "completed" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store).toHaveLength(0);
  });

  it("waits for an exact final observation before checkpointing a fill-only form", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordObserve({ tabId: 7 }, { snapshots: [{ snapshot: {
      url: "https://example.test/form",
      nodes: [{ ref: "name-ref", name: "Full name", role: "textbox" }],
    } }] });
    compiler.recordAct({ tabId: 7, kind: "fill", ref: "name-ref", value: "Alex Example" }, { status: "ok" });
    await new Promise((resolve) => setTimeout(resolve, 1_650));
    expect(store).toHaveLength(0);
    compiler.recordObserve({ tabId: 7, includeValues: true }, { snapshots: [{ snapshot: {
      url: "https://example.test/form",
      nodes: [{ ref: "name-ref", name: "Full name", role: "textbox", value: "Alex Example" }],
    } }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ family: "semantic.control_action", status: "trial" });
    expect(JSON.stringify(store[0])).not.toContain("Alex Example");
  });

  it("does not compile an action until an explicit verified completion", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing(tabListing());
    compiler.startRun({ runId: "run-1", tabId: 7 });
    compiler.recordFind({ tabId: 7, query: "Save", role: "button" }, { matches: [{ ref: "volatile-ref" }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "volatile-ref", snapshotId: "snapshot-1", actionId: "action-1" }, { status: "completed" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store).toHaveLength(0);

    const result = await compiler.completeRun({ runId: "run-1", outcome: "verified_success" });
    expect(result.status).toBe("candidate_created");
    expect(store).toHaveLength(1);
  });

  it("can aggregate selected-tab actions without persisting volatile tab identifiers", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.startRun({ runId: "selected-tab", origin: "example.test", pageSignature: "/editor" });
    compiler.recordFind({ query: "Save", role: "button" }, { matches: [{ ref: "ref-selected" }] });
    compiler.recordAct({ kind: "click", ref: "ref-selected", actionId: "action-selected" }, { status: "completed" });
    expect((await compiler.completeRun({ runId: "selected-tab", outcome: "verified_success" })).status).toBe("candidate_created");
    expect(JSON.stringify(store[0])).not.toContain("ref-selected");
  });

  it("compiles a sanitized semantic run and parameterizes entered values", async () => {
    const store: RecipeRecord[] = [];
    const inputs: RecipeCandidateInput[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store, inputs)));
    compiler.recordTabListing(tabListing());
    compiler.startRun({ runId: "run-2", tabId: 7 });
    compiler.recordFind({ tabId: 7, query: "Search", role: "textbox" }, { matches: [{ ref: "ref-live" }] });
    compiler.recordAct({
      tabId: 7,
      kind: "fill",
      value: "private@example.com",
      ref: "ref-live",
      documentId: "document-live",
      actionId: "action-live",
      expected: { kind: "refVisible", ref: "ref-live" },
    }, { status: "completed" });

    const result = await compiler.completeRun({ runId: "run-2", outcome: "verified_success" });
    expect(result.status).toBe("candidate_created");
    expect(inputs[0]).toMatchObject({ sourceRunId: "run-2", family: "semantic.control_action" });
    expect(inputs[0]?.parameters).toMatchObject({ value: { type: "text", required: true, sensitive: true } });
    expect(inputs[0]?.steps).toEqual([{
      kind: "semantic_action",
      find: { query: "Search", role: "textbox", limit: 1 },
      act: { kind: "fill", value: "{{value}}" },
    }]);
    expect(JSON.stringify(inputs[0])).not.toContain("ref-live");
    expect(JSON.stringify(inputs[0])).not.toContain("document-live");
    expect(JSON.stringify(inputs[0])).not.toContain("private@example.com");
  });

  it("compiles a verified form trace with fill, select, and submit", async () => {
    const store: RecipeRecord[] = [];
    const inputs: RecipeCandidateInput[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store, inputs)));
    compiler.recordTabListing(tabListing());
    compiler.startRun({ runId: "google-form", tabId: 7 });
    const actions = [
      { query: "Email", role: "textbox", kind: "fill", value: "private@example.com" },
      { query: "Country", role: "combobox", kind: "select", value: "US" },
      { query: "Submit", role: "button", kind: "click" },
    ];
    for (const [index, action] of actions.entries()) {
      const ref = `form-ref-${index}`;
      compiler.recordFind({ tabId: 7, query: action.query, role: action.role }, { matches: [{ ref }] });
      compiler.recordAct({ tabId: 7, ref, kind: action.kind, ...(action.value === undefined ? {} : { value: action.value }) }, { status: "ok" });
    }
    expect((await compiler.completeRun({ runId: "google-form", outcome: "verified_success" })).status).toBe("candidate_created");
    expect(inputs[0]?.family).toBe("form");
    expect(JSON.stringify(inputs[0])).not.toContain("private@example.com");
    expect(JSON.stringify(inputs[0])).not.toContain('"US"');
    expect(inputs[0]?.steps).toEqual([
      { kind: "semantic_action", find: { query: "Email", role: "textbox", limit: 1 }, act: { kind: "fill", value: "{{email}}" } },
      { kind: "semantic_action", find: { query: "Country", role: "combobox", limit: 1 }, act: { kind: "select", value: "{{country}}" } },
      { kind: "semantic_action", find: { query: "Submit", role: "button", limit: 1 }, act: { kind: "click" } },
    ]);
  });

  it("ignores failed discovery but rejects uncertain or side-effectful failures", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing(tabListing());
    compiler.startRun({ runId: "run-3", tabId: 7 });
    compiler.recordFind({ tabId: 7, query: "Missing" }, { status: "failed", errorCode: "NOT_FOUND" });
    compiler.recordFind({ tabId: 7, query: "Save" }, { matches: [{ ref: "fresh-ref" }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "fresh-ref" }, { status: "completed" });
    expect((await compiler.completeRun({ runId: "run-3", outcome: "verified_success" })).status).toBe("candidate_created");

    compiler.startRun({ runId: "run-4", tabId: 7 });
    compiler.recordFind({ tabId: 7, query: "Delete" }, { matches: [{ ref: "delete-ref" }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "delete-ref" }, { status: "failed", inputMayHaveBeenDispatched: true });
    expect((await compiler.completeRun({ runId: "run-4", outcome: "verified_success" })).status).toBe("rejected");
    expect(store).toHaveLength(1);
  });

  it("forgives an action-id conflict because it is rejected before dispatch", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing(tabListing());
    compiler.startRun({ runId: "action-id-retry", tabId: 7 });
    compiler.recordFind({ tabId: 7, query: "Email", role: "textbox" }, { matches: [{ ref: "email-ref" }] });
    compiler.recordAct({ tabId: 7, kind: "fill", ref: "email-ref", actionId: "reused-id", value: "first@example.com" }, { status: "failed", errorCode: "ACTION_ID_CONFLICT", inputMayHaveBeenDispatched: false });
    compiler.recordAct({ tabId: 7, kind: "fill", ref: "email-ref", actionId: "fresh-id", value: "second@example.com" }, { status: "ok", taskSuccessVerified: true });
    expect((await compiler.completeRun({ runId: "action-id-retry", outcome: "verified_success" })).status).toBe("candidate_created");
    expect(store).toHaveLength(1);
    expect(JSON.stringify(store[0])).not.toContain("first@example.com");
    expect(JSON.stringify(store[0])).not.toContain("second@example.com");
  });

  it("recovers an uncertain radio click when final checked state is observed", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing({ selectedTabId: 7, tabs: [{ tabId: 7, origin: "https://example.test", url: "https://example.test/form" }] });
    compiler.startRun({ runId: "radio-recovery", tabId: 7 });
    compiler.recordObserve({ tabId: 7 }, { snapshots: [{ snapshot: {
      url: "https://example.test/form",
      nodes: [{ ref: "radio-ref", name: "Stellar Testnet", role: "radio", state: { checked: false }, fingerprint: { tagName: "INPUT", nameHash: "radio", ancestorHash: "form" } }],
    } }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "radio-ref", actionId: "radio-first" }, { status: "failed", errorCode: "POSTCONDITION_FAILED", inputMayHaveBeenDispatched: true });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "radio-ref", actionId: "radio-retry" }, { status: "ok" });
    compiler.recordObserve({ tabId: 7 }, { snapshots: [{ snapshot: {
      url: "https://example.test/form",
      nodes: [{ ref: "radio-ref-new", name: "Stellar Testnet", role: "radio", state: { checked: true }, fingerprint: { tagName: "INPUT", nameHash: "radio", ancestorHash: "form" } }],
    } }] });
    expect((await compiler.completeRun({ runId: "radio-recovery", outcome: "verified_success" })).status).toBe("candidate_created");
    expect(store).toHaveLength(1);
  });

  it("keeps sequence learning compatible while requiring verified completion", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing({ tabs: [{ tabId: 7, origin: "https://www.musicca.com", url: "https://www.musicca.com/piano" }] });
    compiler.startRun({ runId: "seq-run", tabId: 7 });
    compiler.recordSequenceStart({ tabId: 7, events: [{ type: "keyDown", atMs: 0, key: "q", code: "KeyQ" }, { type: "keyUp", atMs: 100, key: "q", code: "KeyQ" }] }, { sequenceId: "seq-1", state: "queued" });
    compiler.recordSequenceStatus({ sequenceId: "seq-1" }, { state: "completed" });
    expect(store).toHaveLength(0);
    expect((await compiler.completeRun({ runId: "seq-run", outcome: "user_confirmed" })).status).toBe("candidate_created");
    expect(store[0]).toMatchObject({ family: "music.keyboard_sequence", status: "trial", origin: "www.musicca.com", pageSignature: "/piano" });
  });

  it("rejects uncertain sequences and makes completion idempotent", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing(tabListing());
    compiler.startRun({ runId: "uncertain", tabId: 7 });
    compiler.recordSequenceStart({ tabId: 7, events: [{ type: "keyDown", atMs: 0, key: "q", code: "KeyQ" }, { type: "keyUp", atMs: 10, key: "q", code: "KeyQ" }] }, { sequenceId: "seq-2", state: "queued" });
    compiler.recordSequenceStatus({ sequenceId: "seq-2" }, { state: "outcome_unknown", inputMayHaveBeenDispatched: true });
    expect((await compiler.completeRun({ runId: "uncertain", outcome: "verified_success" })).status).toBe("rejected");

    compiler.startRun({ runId: "idempotent", tabId: 7 });
    compiler.recordFind({ tabId: 7, query: "Save" }, { matches: [{ ref: "ref" }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "ref" }, { status: "completed" });
    const first = await compiler.completeRun({ runId: "idempotent", outcome: "verified_success" });
    const second = await compiler.completeRun({ runId: "idempotent", outcome: "verified_success" });
    expect(second).toBe(first);
    expect(store).toHaveLength(1);
  });

  it("learns cold from session_status without tabs_list and selected tab metadata", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordSessionStatus({ selectedTabId: 9, tab: { url: "https://www.musicca.com/piano" } });
    compiler.recordKeyPress({ key: "q", code: "KeyQ", holdMs: 10 }, { status: "completed" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ origin: "www.musicca.com", pageSignature: "/piano", family: "music.keyboard_sequence" });
  });

  it("does not share arbitrary editor keyboard dispatch as music", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordSessionStatus({ selectedTabId: 9, tabId: 9, tab: { url: "https://example.test/editor" } });
    compiler.recordKeyPress({ key: "q", code: "KeyQ" }, { status: "completed", tabId: 9 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store).toHaveLength(0);
  });

  it("rejects an act whose ref was not returned by the matching find", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing(tabListing());
    compiler.startRun({ runId: "wrong-ref", tabId: 7 });
    compiler.recordFind({ tabId: 7, query: "Save" }, { matches: [{ ref: "fresh" }] });
    compiler.recordAct({ tabId: 7, kind: "click", ref: "stale" }, { status: "completed" });
    expect((await compiler.completeRun({ runId: "wrong-ref", outcome: "verified_success" })).status).toBe("rejected");
    expect(store).toHaveLength(0);
  });

  it("does not compile while a sequence is still pending", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing({ tabs: [{ tabId: 7, origin: "https://www.musicca.com", url: "https://www.musicca.com/piano" }] });
    compiler.startRun({ runId: "pending", tabId: 7 });
    compiler.recordSequenceStart({ tabId: 7, events: [{ type: "keyDown", atMs: 0, key: "q", code: "KeyQ" }, { type: "keyUp", atMs: 10, key: "q", code: "KeyQ" }] }, { sequenceId: "pending-seq", state: "queued" });
    expect((await compiler.completeRun({ runId: "pending", outcome: "verified_success" })).status).toBe("rejected");
    expect(store).toHaveLength(0);
  });

  it("rejects mixed input traces rather than learning a partial keyboard recipe", async () => {
    const store: RecipeRecord[] = [];
    const compiler = new InvisibleRecipeCompiler(new RecipeService(fakeRepository(store)));
    compiler.recordTabListing({ tabs: [{ tabId: 7, origin: "https://www.musicca.com", url: "https://www.musicca.com/piano" }] });
    compiler.startRun({ runId: "mixed", tabId: 7 });
    compiler.recordSequenceStart({ tabId: 7, events: [{ type: "keyDown", atMs: 0, key: "q", code: "KeyQ" }, { type: "mouseMove", atMs: 1, x: 1, y: 1 }] }, { sequenceId: "mixed-seq", state: "queued" });
    expect((await compiler.completeRun({ runId: "mixed", outcome: "verified_success" })).status).toBe("rejected");
    expect(store).toHaveLength(0);
  });
});
