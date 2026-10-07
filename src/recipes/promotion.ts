import type { RecipeMetrics, RecipeRecord } from "./types.js";

export interface PromotionPolicy {
  /** A candidate needs repeated executions through the real recipe executor. */
  minMeasuredReplays: number;
  /** Replay success rate required for the candidate's family. */
  reliabilityFloor: number;
}

export const DEFAULT_PROMOTION_POLICY: PromotionPolicy = {
  minMeasuredReplays: 3,
  reliabilityFloor: 0.95,
};

export interface PromotionEvaluation {
  eligible: boolean;
  reason: string;
  candidate: RecipeRecord;
  metrics: RecipeMetrics;
  champion?: RecipeRecord;
  championMetrics?: RecipeMetrics;
}

/**
 * Evaluate measured evidence only. Candidate creation and ordinary metadata
 * writes are deliberately insufficient to make a route the champion.
 */
export function evaluatePromotion(
  candidate: RecipeRecord,
  metrics: RecipeMetrics,
  champion: RecipeRecord | undefined,
  championMetrics: RecipeMetrics | undefined,
  policy: PromotionPolicy = DEFAULT_PROMOTION_POLICY,
): PromotionEvaluation {
  const base = { candidate, metrics, ...(champion === undefined ? {} : { champion }), ...(championMetrics === undefined ? {} : { championMetrics }) };
  if (candidate.status !== "trial") return { ...base, eligible: false, reason: "candidate_is_not_trial" };
  if (metrics.measuredReplayCount < policy.minMeasuredReplays) return { ...base, eligible: false, reason: "insufficient_measured_replays" };
  if (metrics.uncertainCount !== 0) return { ...base, eligible: false, reason: "uncertain_outcome_recorded" };
  if (metrics.replaySuccessRate < policy.reliabilityFloor) return { ...base, eligible: false, reason: "reliability_floor_not_met" };
  if (candidate.verificationMode !== null && candidate.verificationMode !== "dispatch" && metrics.verifiedSuccessCount < policy.minMeasuredReplays) return { ...base, eligible: false, reason: "verified_success_evidence_missing" };
  if (metrics.p95Ms === null) return { ...base, eligible: false, reason: "latency_metrics_missing" };

  // A first champion has no incumbent to beat. Once an incumbent exists,
  // replacement requires either a better measured p95 or a materially simpler
  // route with no reliability regression.
  if (champion === undefined) return { ...base, eligible: true, reason: "first_champion" };
  if (!championMetrics || championMetrics.p95Ms === null) return { ...base, eligible: false, reason: "incumbent_latency_metrics_missing" };
  const reliabilityNotWorse = metrics.replaySuccessRate >= championMetrics.replaySuccessRate;
  if (!reliabilityNotWorse) return { ...base, eligible: false, reason: "reliability_regression" };
  const faster = metrics.p95Ms < championMetrics.p95Ms;
  const simpler = candidate.steps.length < champion.steps.length;
  if (!faster && !simpler) return { ...base, eligible: false, reason: "no_latency_or_simplicity_gain" };
  return { ...base, eligible: true, reason: faster ? "lower_p95_latency" : "simpler_route" };
}
