export type RecipeScope = "global" | "workspace" | "user" | "local" | "shared" | "private";
export type RecipeStatus = "candidate" | "trial" | "champion" | "active" | "degraded" | "retired" | "approved" | "deprecated" | "rejected";

export interface RecipeSearchQuery {
  origin?: string;
  pageSignature?: string;
  family?: string;
  capability?: string;
  limit?: number;
}

export type RecipeDiagnosticStage = "config" | "read" | "write" | "parse";

/** Safe registry health information. It intentionally contains no URL, key, body, or server message. */
export interface RecipeRegistryDiagnostics {
  configured: boolean;
  healthy: boolean;
  code?: string;
  status?: number;
  stage?: RecipeDiagnosticStage;
  /** Safe operator guidance, never a server-provided message. */
  hint?: string;
}

export interface RecipeSearchDiagnostics {
  recipes: RecipeRecord[];
  diagnostics: RecipeRegistryDiagnostics;
}

export interface RecipeRecord {
  id: string;
  family: string;
  scope: RecipeScope;
  origin: string;
  pageSignature: string;
  capabilities: string[];
  steps: unknown[];
  parameters?: Record<string, RecipeParameterSpec>;
  verificationMode: string | null;
  status: RecipeStatus;
  fallbackRecipeId: string | null;
  successRate: number;
  createdAt: string;
  updatedAt: string;
}

export interface RecipeParameterSpec {
  type: "text" | "email" | "number" | "phone" | "key";
  required: true;
  sensitive: boolean;
}

export interface RecipeHint {
  id: string;
  family: string;
  origin: string;
  pageSignature: string;
  capabilities: string[];
  status: RecipeStatus;
  successRate: number;
  verificationMode: string | null;
}

export interface RecipeRunInput {
  recipeId: string;
  success: boolean;
  executionTimeMs?: number;
  errorMessage?: string;
  uncertainOutcome?: boolean;
  /** True only when the recipe was run through the real executor as replay evidence. */
  measuredReplay?: boolean;
  /** True when the website/task completion was observed, rather than merely dispatched. */
  verifiedSuccess?: boolean;
  fallbackUsed?: boolean;
  stepCount?: number;
}

export interface RecipeCandidateInput {
  family: string;
  scope?: RecipeScope;
  origin: string;
  pageSignature: string;
  capabilities: string[];
  steps: unknown[];
  parameters?: Record<string, RecipeParameterSpec>;
  verificationMode?: string;
  status?: RecipeStatus;
  /** Correlates a candidate with the verified run that produced it. */
  sourceRunId?: string;
}

export type RecipeRunOutcome =
  | "dispatch_success"
  | "verified_success"
  | "user_confirmed"
  | "failed"
  | "outcome_unknown";

export interface RecipeRunStartInput {
  runId: string;
  tabId?: number;
  origin?: string;
  pageSignature?: string;
  family?: string;
}

export interface RecipeRunEventInput {
  runId: string;
  kind: "discovery" | "semantic_action" | "input_sequence" | "key_press" | "failure";
  tabId?: number;
  payload: Record<string, unknown>;
}

export interface RecipeRunCompletionInput {
  runId: string;
  outcome: RecipeRunOutcome;
}

export type RecipeRunCompletionResult =
  | { runId: string; status: "candidate_created"; recipe: RecipeRecord }
  | { runId: string; status: "duplicate"; recipe: RecipeRecord }
  | { runId: string; status: "rejected"; reason: string };

export interface RecipeMetrics {
  recipeId: string;
  sampleCount: number;
  successCount: number;
  failureCount: number;
  uncertainCount: number;
  successRate: number;
  measuredReplayCount: number;
  measuredSuccessCount: number;
  replaySuccessRate: number;
  verifiedSuccessCount: number;
  fallbackCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  recentSuccesses: number;
}

export interface RecipeRepository {
  readonly configured: boolean;
  get(recipeId: string): Promise<RecipeRecord | undefined>;
  search(query: RecipeSearchQuery): Promise<RecipeRecord[]>;
  recordRun(input: RecipeRunInput): Promise<void | boolean>;
  diagnostics?(): RecipeRegistryDiagnostics;
  searchWithDiagnostics?(query: RecipeSearchQuery): Promise<RecipeSearchDiagnostics>;
  createCandidate?(input: RecipeCandidateInput): Promise<RecipeRecord>;
  metrics?(recipeId: string): Promise<RecipeMetrics>;
  promote?(recipeId: string, fallbackRecipeId?: string): Promise<void>;
  degrade?(recipeId: string): Promise<void>;
}
