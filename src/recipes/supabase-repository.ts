import type { RecipeCandidateInput, RecipeMetrics, RecipeParameterSpec, RecipeRecord, RecipeRegistryDiagnostics, RecipeRepository, RecipeRunInput, RecipeSearchDiagnostics, RecipeSearchQuery, RecipeScope, RecipeStatus } from "./types.js";
import { readServerEnv } from "./env.js";

interface SupabaseRecipeRow {
  id: string;
  family: string;
  scope?: string | null;
  origin: string;
  page_signature: string;
  capabilities?: string[] | null;
  steps?: unknown[] | null;
  parameter_schema_jsonb?: Record<string, RecipeParameterSpec> | null;
  verification_mode?: string | null;
  status?: string | null;
  fallback_recipe_id?: string | null;
  success_rate?: number | string | null;
  created_at: string;
  updated_at: string;
  source_run_key?: string | null;
}

export class RecipeRepositoryError extends Error {
  public constructor(
    public readonly code: string,
    public readonly stage: "config" | "read" | "write" | "parse",
    public readonly status?: number,
  ) {
    super("Recipe registry request failed");
    this.name = "RecipeRepositoryError";
  }
}

export interface SupabaseRepositoryOptions {
  url?: string;
  key?: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
}

function safeScope(value: string | null | undefined): RecipeScope {
  return ["global", "workspace", "user", "local", "shared", "private"].includes(value ?? "") ? value as RecipeScope : "shared";
}

function safeStatus(value: string | null | undefined): RecipeStatus {
  return ["candidate", "trial", "champion", "active", "degraded", "retired", "approved", "deprecated", "rejected"].includes(value ?? "") ? value as RecipeStatus : "candidate";
}

function toRecord(row: SupabaseRecipeRow): RecipeRecord {
  const successRate = typeof row.success_rate === "string" ? Number(row.success_rate) : row.success_rate;
  return {
    id: row.id,
    family: row.family,
    scope: safeScope(row.scope),
    origin: row.origin,
    pageSignature: row.page_signature,
    capabilities: Array.isArray(row.capabilities) ? row.capabilities.filter((value): value is string => typeof value === "string").slice(0, 32) : [],
    steps: Array.isArray(row.steps) ? row.steps.slice(0, 128) : [],
    ...(row.parameter_schema_jsonb && typeof row.parameter_schema_jsonb === "object" && !Array.isArray(row.parameter_schema_jsonb) ? { parameters: row.parameter_schema_jsonb } : {}),
    verificationMode: typeof row.verification_mode === "string" ? row.verification_mode.slice(0, 64) : null,
    status: safeStatus(row.status),
    fallbackRecipeId: typeof row.fallback_recipe_id === "string" ? row.fallback_recipe_id : null,
    successRate: Number.isFinite(successRate) ? Math.max(0, Math.min(1, successRate ?? 0)) : 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const index = Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * fraction) - 1));
  return values[index] ?? null;
}

function isUuid(value: string | undefined): boolean {
  return value !== undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export class SupabaseRecipeRepository implements RecipeRepository {
  public readonly configured: boolean;
  private readonly url: string;
  private readonly key: string;
  private readonly fetcher: typeof fetch;
  private readonly readTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private lastDiagnostics: RecipeRegistryDiagnostics;

  public constructor(options: SupabaseRepositoryOptions = {}) {
    this.url = (options.url ?? readServerEnv("SUPABASE_URL") ?? "").replace(/\/+$/, "");
    this.key = options.key ?? readServerEnv("SUPABASE_ANON_KEY") ?? "";
    this.fetcher = options.fetcher ?? fetch;
    // Supabase projects can cold-start above the old 800 ms budget. Reads are
    // still bounded for the fast path; background checkpoint writes get a
    // larger budget so a successful browser task is not lost merely because
    // the registry woke from idle.
    this.readTimeoutMs = options.readTimeoutMs ?? options.timeoutMs ?? 3_000;
    this.writeTimeoutMs = options.writeTimeoutMs ?? options.timeoutMs ?? 5_000;
    this.configured = this.url.length > 0 && this.key.length > 0;
    this.lastDiagnostics = this.configured
      ? { configured: true, healthy: true }
      : { configured: false, healthy: false, code: "RECIPE_REGISTRY_NOT_CONFIGURED", stage: "config" };
  }

  public diagnostics(): RecipeRegistryDiagnostics {
    return { ...this.lastDiagnostics };
  }

  public async search(query: RecipeSearchQuery): Promise<RecipeRecord[]> {
    this.requireConfigured();
    const params = new URLSearchParams({
      select: "id,family,scope,origin,page_signature,capabilities,steps,parameter_schema_jsonb,verification_mode,status,fallback_recipe_id,success_rate,created_at,updated_at",
      limit: String(Math.max(1, Math.min(query.limit ?? 10, 20))),
      order: "success_rate.desc,updated_at.desc",
      status: "in.(approved,trial,champion,candidate)",
    });
    if (query.origin) params.set("origin", `eq.${query.origin}`);
    if (query.pageSignature) params.set("page_signature", `eq.${query.pageSignature}`);
    if (query.family) params.set("family", `eq.${query.family}`);
    if (query.capability) params.set("capabilities", `cs.{${query.capability}}`);
    const rows = await this.request<SupabaseRecipeRow[]>(`recipes?${params.toString()}`);
    return rows.map(toRecord);
  }

  public async searchWithDiagnostics(query: RecipeSearchQuery): Promise<RecipeSearchDiagnostics> {
    try {
      return { recipes: await this.search(query), diagnostics: this.diagnostics() };
    } catch {
      return { recipes: [], diagnostics: this.diagnostics() };
    }
  }

  public async get(recipeId: string): Promise<RecipeRecord | undefined> {
    this.requireConfigured();
    const params = new URLSearchParams({
      select: "id,family,scope,origin,page_signature,capabilities,steps,parameter_schema_jsonb,verification_mode,status,fallback_recipe_id,success_rate,created_at,updated_at",
      id: `eq.${recipeId}`,
      limit: "1",
    });
    const rows = await this.request<SupabaseRecipeRow[]>(`recipes?${params.toString()}`);
    return rows[0] === undefined ? undefined : toRecord(rows[0]);
  }

  public async recordRun(input: RecipeRunInput): Promise<boolean> {
    if (!this.configured) return false;
    await this.request("recipe_runs", {
      method: "POST",
      body: JSON.stringify({
        recipe_id: input.recipeId,
        success: input.success,
        ...(input.executionTimeMs === undefined ? {} : { execution_time_ms: Math.max(0, Math.round(input.executionTimeMs)) }),
        ...(input.errorMessage === undefined ? {} : { error_message: input.errorMessage.slice(0, 256) }),
        ...(input.uncertainOutcome === undefined ? {} : { uncertain_outcome: input.uncertainOutcome }),
        ...(input.measuredReplay === undefined ? {} : { measured_replay: input.measuredReplay }),
        ...(input.verifiedSuccess === undefined ? {} : { verified_success: input.verifiedSuccess }),
        ...(input.fallbackUsed === undefined ? {} : { fallback_used: input.fallbackUsed }),
        ...(input.stepCount === undefined ? {} : { step_count: Math.max(0, Math.round(input.stepCount)) }),
      }),
    });
    return true;
  }

  public async createCandidate(input: RecipeCandidateInput): Promise<RecipeRecord> {
    this.requireConfigured();
    const sourceRunKey = input.sourceRunId?.trim();
    if (sourceRunKey !== undefined && sourceRunKey.length === 0) throw new RecipeRepositoryError("RECIPE_INVALID_SOURCE_RUN_KEY", "write");

    // A retry of a checkpoint must not demote or otherwise rewrite a recipe
    // that has since been promoted. The exact-key read is deliberately done
    // before the upsert; normal retries therefore become a no-op for a
    // promoted row while trial checkpoints still converge on one row.
    if (sourceRunKey !== undefined) {
      const existing = await this.findBySourceRunKey(sourceRunKey);
      if (existing !== undefined && ["champion", "approved", "active"].includes(existing.status)) return existing;
    }

    const path = sourceRunKey === undefined ? "recipes" : "recipes?on_conflict=source_run_key";
    const rows = await this.request<SupabaseRecipeRow[]>(path, {
      method: "POST",
      headers: { Prefer: sourceRunKey === undefined ? "return=representation" : "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify({
        family: input.family,
        scope: input.scope ?? "shared",
        origin: input.origin,
        page_signature: input.pageSignature,
        capabilities: input.capabilities,
        steps: input.steps,
        parameter_schema_jsonb: input.parameters ?? {},
        verification_mode: input.verificationMode ?? "dispatch",
        // The repository is a second line of defence for the trial-only rule.
        status: "trial",
        ...(sourceRunKey === undefined ? {} : { source_run_key: sourceRunKey }),
      }),
    });
    const row = rows[0];
    if (!row) throw this.fail("RECIPE_REGISTRY_EMPTY_RESPONSE", "write");
    const recipe = toRecord(row);
    // Version 1 is an idempotent checkpoint snapshot. Upserting the existing
    // (recipe_id, version) row avoids duplicate version rows on a retry; the
    // recipe row remains the mutable current trial checkpoint.
    await this.request("recipe_versions?on_conflict=recipe_id%2Cversion", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({
        recipe_id: recipe.id,
        version: 1,
        definition_jsonb: { steps: input.steps },
        verification_jsonb: { mode: input.verificationMode ?? "dispatch" },
        ...(isUuid(input.sourceRunId) ? { source_run_id: input.sourceRunId } : {}),
      }),
    });
    return recipe;
  }

  public async metrics(recipeId: string): Promise<RecipeMetrics> {
    this.requireConfigured();
    const params = new URLSearchParams({ select: "success,execution_time_ms,uncertain_outcome,measured_replay,verified_success,fallback_used,created_at", recipe_id: `eq.${recipeId}`, order: "created_at.desc", limit: "1000" });
    const rows = await this.request<Array<{ success?: boolean; execution_time_ms?: number | null; uncertain_outcome?: boolean; measured_replay?: boolean; verified_success?: boolean; fallback_used?: boolean }>>(`recipe_runs?${params.toString()}`);
    const measuredRows = rows.filter((row) => row.measured_replay === true);
    const times = measuredRows.map((row) => row.execution_time_ms).filter((value): value is number => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
    const successCount = rows.filter((row) => row.success === true).length;
    const measuredSuccessCount = measuredRows.filter((row) => row.success === true).length;
    const uncertainCount = rows.filter((row) => row.uncertain_outcome === true).length;
    return {
      recipeId,
      sampleCount: rows.length,
      successCount,
      failureCount: rows.length - successCount,
      uncertainCount,
      successRate: rows.length === 0 ? 0 : successCount / rows.length,
      measuredReplayCount: measuredRows.length,
      measuredSuccessCount,
      replaySuccessRate: measuredRows.length === 0 ? 0 : measuredSuccessCount / measuredRows.length,
      verifiedSuccessCount: measuredRows.filter((row) => row.verified_success === true).length,
      fallbackCount: rows.filter((row) => row.fallback_used === true).length,
      p50Ms: percentile(times, 0.5),
      p95Ms: percentile(times, 0.95),
      recentSuccesses: rows.slice(0, 3).filter((row) => row.success === true).length,
    };
  }

  public async promote(recipeId: string, fallbackRecipeId?: string): Promise<void> {
    this.requireConfigured();
    const current = await this.get(recipeId);
    if (!current) throw new Error("Recipe was not found in the live registry");
    const siblings = new URLSearchParams({ select: "id,status", origin: `eq.${current.origin}`, page_signature: `eq.${current.pageSignature}`, family: `eq.${current.family}`, status: "in.(approved,champion)" });
    const incumbentRows = await this.request<Array<{ id: string; status?: string }>>(`recipes?${siblings.toString()}`);
    const incumbent = fallbackRecipeId ?? incumbentRows.find((row) => row.id !== recipeId && (row.status === "champion" || row.status === "approved"))?.id;
    if (incumbent) await this.request(`recipes?id=eq.${encodeURIComponent(incumbent)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "retired", updated_at: new Date().toISOString() }),
    });
    const params = new URLSearchParams({ id: `eq.${recipeId}` });
    await this.request(`recipes?${params.toString()}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "champion", fallback_recipe_id: incumbent ?? null, updated_at: new Date().toISOString() }),
    });
  }

  public async degrade(recipeId: string): Promise<void> {
    this.requireConfigured();
    await this.request(`recipes?id=eq.${encodeURIComponent(recipeId)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "degraded", updated_at: new Date().toISOString() }),
    });
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const stage: "read" | "write" = init.method === "POST" || init.method === "PATCH" ? "write" : "read";
    const timer = setTimeout(() => controller.abort(), stage === "write" ? this.writeTimeoutMs : this.readTimeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetcher(`${this.url}/rest/v1/${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          apikey: this.key,
          Authorization: `Bearer ${this.key}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(init.headers ?? {}),
        },
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw this.fail("RECIPE_REGISTRY_TIMEOUT", stage);
        throw this.fail("RECIPE_REGISTRY_NETWORK_ERROR", stage);
      }
      if (!response.ok) {
        // Do not read or expose the response body: it may contain server,
        // schema, or credential-adjacent details. Status is safe diagnostics.
        throw this.fail(response.status >= 400 && response.status < 500 ? "RECIPE_REGISTRY_SCHEMA_ERROR" : "RECIPE_REGISTRY_HTTP_ERROR", stage, response.status);
      }
      const text = await response.text();
      if (text.trim().length === 0) {
        this.lastDiagnostics = { configured: true, healthy: true };
        return undefined as T;
      }
      try {
        const value = JSON.parse(text) as T;
        this.lastDiagnostics = { configured: true, healthy: true };
        return value;
      } catch {
        throw this.fail("RECIPE_REGISTRY_INVALID_RESPONSE", stage, response.status);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private requireConfigured(): void {
    if (!this.configured) throw this.fail("RECIPE_REGISTRY_NOT_CONFIGURED", "config");
  }

  private fail(code: string, stage: "config" | "read" | "write" | "parse", status?: number): RecipeRepositoryError {
    this.lastDiagnostics = {
      configured: this.configured,
      healthy: false,
      code,
      stage,
      ...(code === "RECIPE_REGISTRY_SCHEMA_ERROR" ? { hint: "Apply supabase/schema.sql, then retry the registry operation." } : {}),
      ...(status === undefined ? {} : { status }),
    };
    return new RecipeRepositoryError(code, stage, status);
  }

  private async findBySourceRunKey(sourceRunKey: string): Promise<RecipeRecord | undefined> {
    const params = new URLSearchParams({
      select: "id,family,scope,origin,page_signature,capabilities,steps,parameter_schema_jsonb,verification_mode,status,fallback_recipe_id,success_rate,created_at,updated_at,source_run_key",
      source_run_key: `eq.${sourceRunKey}`,
      limit: "1",
    });
    const rows = await this.request<SupabaseRecipeRow[]>(`recipes?${params.toString()}`);
    return rows[0] === undefined ? undefined : toRecord(rows[0]);
  }
}
