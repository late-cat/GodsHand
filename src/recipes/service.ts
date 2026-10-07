import { RecipeCache } from "./cache.js";
import { SupabaseRecipeRepository } from "./supabase-repository.js";
import { recipeStepsSchema } from "./definition.js";
import { DEFAULT_PROMOTION_POLICY, evaluatePromotion, type PromotionEvaluation, type PromotionPolicy } from "./promotion.js";
import type { RecipeCandidateInput, RecipeHint, RecipeMetrics, RecipeRecord, RecipeRegistryDiagnostics, RecipeRepository, RecipeRunInput, RecipeSearchDiagnostics, RecipeSearchQuery } from "./types.js";

function hint(recipe: RecipeRecord): RecipeHint {
  return {
    id: recipe.id,
    family: recipe.family,
    origin: recipe.origin,
    pageSignature: recipe.pageSignature,
    capabilities: recipe.capabilities,
    status: recipe.status,
    successRate: recipe.successRate,
    verificationMode: recipe.verificationMode,
  };
}

export class RecipeService {
  private readonly repository: RecipeRepository;
  private readonly cache: RecipeCache;
  private diagnosticOverride: RecipeRegistryDiagnostics | undefined;

  public constructor(repository: RecipeRepository = new SupabaseRecipeRepository(), cache = new RecipeCache(), private readonly promotionPolicy: PromotionPolicy = DEFAULT_PROMOTION_POLICY) {
    this.repository = repository;
    this.cache = cache;
  }

  public get configured(): boolean { return this.repository.configured; }

  /** Safe, last-known registry state for hooks and diagnostics endpoints. */
  public diagnostics(): RecipeRegistryDiagnostics {
    return this.diagnosticOverride ?? this.repository.diagnostics?.() ?? { configured: this.repository.configured, healthy: true };
  }

  public async get(recipeId: string): Promise<RecipeRecord | undefined> {
    try { return await this.repository.get(recipeId); } catch { return undefined; }
  }

  public async search(query: RecipeSearchQuery): Promise<RecipeRecord[]> {
    const result = await this.searchWithDiagnostics(query);
    return result.recipes;
  }

  /** Best-effort read for fast hints, with an explicit health result for callers that need truth. */
  public async searchWithDiagnostics(query: RecipeSearchQuery): Promise<RecipeSearchDiagnostics> {
    const cached = this.cache.get(query);
    if (cached) return { recipes: cached, diagnostics: this.diagnostics() };
    try {
      const result = this.repository.searchWithDiagnostics
        ? await this.repository.searchWithDiagnostics(query)
        : { recipes: await this.repository.search(query), diagnostics: this.diagnostics() };
      this.diagnosticOverride = result.diagnostics.healthy ? undefined : result.diagnostics;
      const recipes = result.recipes;
      if (result.diagnostics.healthy) this.cache.set(query, recipes);
      return result;
    } catch {
      // Recipe lookup must never block a browser action when the registry is down.
      const current = this.diagnostics();
      const diagnostics = current.healthy
        ? { configured: this.repository.configured, healthy: false, code: "RECIPE_REGISTRY_UNAVAILABLE", stage: "read" as const }
        : current;
      this.diagnosticOverride = diagnostics;
      return { recipes: [], diagnostics };
    }
  }

  /** Return the best currently usable route without exposing the registry to the model. */
  public async best(query: RecipeSearchQuery): Promise<RecipeRecord | undefined> {
    const recipes = await this.search({ ...query, limit: query.limit ?? 10 });
    const rank = (recipe: RecipeRecord): number => {
      if (recipe.status === "champion") return 0;
      if (recipe.status === "approved") return 1;
      if (recipe.status === "active") return 2;
      if (recipe.status === "trial") return 3;
      return 4;
    };
    return recipes
      .filter((recipe) => ["champion", "approved", "active", "trial"].includes(recipe.status))
      .sort((left, right) => rank(left) - rank(right) || right.successRate - left.successRate || right.updatedAt.localeCompare(left.updatedAt))[0];
  }

  public async hintsForTab(tab: { origin?: string; url?: string }): Promise<RecipeHint[]> {
    const origin = tab.origin ? this.originFromUrl(tab.origin) : this.originFromUrl(tab.url);
    if (!origin) return [];
    const pageSignature = this.pathFromUrl(tab.url);
    const recipes = await this.search({ origin, ...(pageSignature === undefined ? {} : { pageSignature }), limit: 3 });
    return recipes.map(hint);
  }

  public async decorateTabListing<T extends Record<string, unknown>>(listing: T): Promise<T> {
    const tabs = Array.isArray(listing.tabs) ? listing.tabs : [];
    const decorated = await Promise.all(tabs.map(async (raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
      const tab = raw as Record<string, unknown>;
      const hints = await this.hintsForTab({
        ...(typeof tab.origin === "string" ? { origin: tab.origin } : {}),
        ...(typeof tab.url === "string" ? { url: tab.url } : {}),
      });
      return { ...tab, ...(hints.length === 0 ? {} : { recipeHints: hints }) };
    }));
    return { ...listing, tabs: decorated };
  }

  public async recordRun(input: RecipeRunInput): Promise<boolean> {
    try {
      const recorded = await this.repository.recordRun(input);
      this.cache.clear();
      if (recorded !== false) this.diagnosticOverride = undefined;
      return recorded !== false;
    } catch {
      // Metrics are best effort and must not delay or fail the browser task.
      return false;
    }
  }

  public async createCandidate(input: RecipeCandidateInput): Promise<RecipeRecord> {
    const parsed = recipeStepsSchema.safeParse(input.steps);
    if (!parsed.success) throw Object.assign(new Error("Candidate recipe steps are invalid"), { code: "INVALID_RECIPE_DEFINITION" });
    if (!this.repository.createCandidate) throw Object.assign(new Error("Recipe candidate writes are unavailable"), { code: "RECIPE_REGISTRY_UNAVAILABLE" });
    // A source-run key is the durable checkpoint identity. Do not use a
    // failed best-effort read as evidence that no candidate exists.
    if (input.sourceRunId === undefined) {
      const lookup = await this.searchWithDiagnostics({ origin: input.origin, pageSignature: input.pageSignature, family: input.family, limit: 20 });
      if (!lookup.diagnostics.healthy) throw Object.assign(new Error("Recipe registry read failed"), { code: lookup.diagnostics.code ?? "RECIPE_REGISTRY_UNAVAILABLE", status: lookup.diagnostics.status, stage: lookup.diagnostics.stage });
      const definition = JSON.stringify(parsed.data);
      const duplicate = lookup.recipes.find((recipe) => JSON.stringify(recipe.steps) === definition);
      if (duplicate) return duplicate;
    }
    // Candidate creation is never allowed to create an approved/champion route.
    const recipe = await this.repository.createCandidate({ ...input, steps: parsed.data, status: "trial" });
    this.cache.clear();
    this.diagnosticOverride = undefined;
    return recipe;
  }

  public async metrics(recipeId: string): Promise<RecipeMetrics> {
    if (!this.repository.metrics) throw Object.assign(new Error("Recipe metrics are unavailable"), { code: "RECIPE_REGISTRY_UNAVAILABLE" });
    return this.repository.metrics(recipeId);
  }

  public async evaluatePromotion(recipeId: string): Promise<PromotionEvaluation> {
    const candidate = await this.get(recipeId);
    if (!candidate) throw Object.assign(new Error("Recipe was not found in the live registry"), { code: "RECIPE_NOT_FOUND" });
    const metrics = await this.metrics(recipeId);
    const siblings = await this.search({ origin: candidate.origin, pageSignature: candidate.pageSignature, family: candidate.family, limit: 20 });
    // Treat the legacy approved status as an incumbent too, so promotion never
    // leaves two preferred routes active during the status migration.
    const champion = siblings.find((recipe) => recipe.id !== candidate.id && (recipe.status === "champion" || recipe.status === "approved"));
    const championMetrics = champion === undefined ? undefined : await this.metrics(champion.id);
    return evaluatePromotion(candidate, metrics, champion, championMetrics, this.promotionPolicy);
  }

  public async promote(recipeId: string): Promise<{ status: "promoted" | "not_ready"; reason?: string; metrics: RecipeMetrics }> {
    const evaluation = await this.evaluatePromotion(recipeId);
    if (!evaluation.eligible) return { status: "not_ready", reason: evaluation.reason, metrics: evaluation.metrics };
    if (!this.repository.promote) throw Object.assign(new Error("Recipe promotion is unavailable"), { code: "RECIPE_REGISTRY_UNAVAILABLE" });
    await this.repository.promote(recipeId, evaluation.champion?.id);
    this.cache.clear();
    return { status: "promoted", reason: evaluation.reason, metrics: evaluation.metrics };
  }

  public async degrade(recipeId: string): Promise<void> {
    if (!this.repository.degrade) throw Object.assign(new Error("Recipe degradation is unavailable"), { code: "RECIPE_REGISTRY_UNAVAILABLE" });
    await this.repository.degrade(recipeId);
    this.cache.clear();
  }

  private originFromUrl(url: string | undefined): string | undefined {
    if (!url) return undefined;
    try { return new URL(url).hostname; } catch { return url.replace(/^https?:\/\//, "").split("/")[0]; }
  }

  private pathFromUrl(url: string | undefined): string | undefined {
    if (!url) return undefined;
    try { return new URL(url).pathname; } catch { return undefined; }
  }
}
