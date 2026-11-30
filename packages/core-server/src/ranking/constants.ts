/**
 * Every tunable knob for votes, reputation, ranking and quality filtering (PLAN §13).
 * Change values here only; formulas in `formulas.ts` read from this module.
 */
export const RANKING = {
  /** w = base + min(maxBonus, log10(1 + max(0, rep) / repScale))  → [1, 3] */
  voterWeight: { base: 1, maxBonus: 2, repScale: 10 },

  /**
   * Bayesian quality with the author's reputation as the prior:
   * p0 = center + amplitude · tanh(rep / repScale)  → [0.2, 0.8]
   * quality = (U + k·p0) / (U + D + k)
   */
  quality: { priorCenter: 0.5, priorAmplitude: 0.3, priorRepScale: 200, k: 4 },

  /**
   * Content-based prior (packages/quality): with c = content score and conf = its confidence,
   * β_eff = beta · conf and p0 = clamp((1 − β_eff)·authorPrior + β_eff·c, minPrior, maxPrior).
   * beta = 0 is shadow mode: estimates are computed, stored and shown, but ranking is unchanged.
   * Raise it once the estimate has been checked against vote outcomes (see docs/QUALITY.md).
   */
  content: { beta: 0, minPrior: 0.15, maxPrior: 0.85 },

  /** Author rep = Σ over published traces of perTrace · sign(U−D) · log2(1 + |U−D|), plus penalties. */
  authorRep: { perTrace: 10 },

  /** Ledger delta when a moderator removes a trace as spam. */
  spamRemovalPenalty: -50,

  /** top = quality · log2(topOffset + U + D);  hot = top / (age_hours + ageOffsetHours)^gravity */
  top: { offset: 2 },
  hot: {
    ageOffsetHours: 2,
    gravity: 0.8,
    /** traces younger than this get their hot score refreshed every 15 min */ refreshWindowDays: 30,
  },

  /** Default listings hide traces with quality < maxQuality once they have ≥ minWeightedVotes (U + D). */
  hidden: { maxQuality: 0.3, minWeightedVotes: 5 },

  /** Quality presets for search and export. */
  presets: {
    all: {},
    no_negatives: { minQuality: 0.45, minRep: 0 },
    trusted: { minQuality: 0.6, minRep: 50 },
  } as Record<"all" | "no_negatives" | "trusted", { minQuality?: number; minRep?: number }>,

  /** Vote eligibility. */
  eligibility: { minGithubAgeDays: 30, minSiteAgeHours: 72 },

  /** Reporters with at least this much reputation trigger immediate quarantine on pii/secret reports. */
  trustedReporterRep: 20,
} as const;

/**
 * Search relevance: score = (bestChunkRank + headerBoost·headerRank + trigramWeight·similarity) · (qualityBase + quality)
 */
export const SEARCH_RANKING = {
  headerBoost: 2,
  trigramWeight: 0.2,
  qualityBase: 0.5,
  /** pg_trgm similarity needed for a fuzzy title match when FTS finds nothing. */
  trigramThreshold: 0.3,
} as const;

/** Token-bucket limits per user. */
export const RATE_LIMITS = {
  upload: { capacity: 60, refillPerSec: 60 / 3600 },
  vote: { capacity: 200, refillPerSec: 200 / 86_400 },
  report: { capacity: 20, refillPerSec: 20 / 86_400 },
  export: { capacity: 10, refillPerSec: 10 / 3600 },
} as const;
