/** Pure ranking/reputation math (PLAN §13). Constants live in ./constants.ts. */
import { RANKING } from "./constants.js";

/** w = 1 + min(2, log10(1 + max(0, rep)/10)) ∈ [1, 3] */
export function voterWeight(voterRep: number): number {
  const { base, maxBonus, repScale } = RANKING.voterWeight;
  return base + Math.min(maxBonus, Math.log10(1 + Math.max(0, voterRep) / repScale));
}

/** Content-based estimate stored on a trace (null fields: never scored or scoring failed). */
export interface ContentEstimate {
  score: number | null;
  confidence: number | null;
}

/** Reputation part of the prior: p0 = 0.5 + 0.3·tanh(rep/200) ∈ (0.2, 0.8). */
export function authorPrior(authorRep: number): number {
  const { priorCenter, priorAmplitude, priorRepScale } = RANKING.quality;
  return priorCenter + priorAmplitude * Math.tanh(authorRep / priorRepScale);
}

const unit = (x: number) => Math.min(1, Math.max(0, x));

/**
 * Blends the author prior with the content estimate:
 * β_eff = beta·confidence, p0 = clamp((1 − β_eff)·authorPrior + β_eff·score, minPrior, maxPrior).
 * Returns the author prior unchanged (exactly) when there is no usable estimate or beta is 0.
 */
export function blendPrior(
  prior: number,
  content: ContentEstimate | null | undefined,
  beta: number = RANKING.content.beta,
): number {
  const score = content?.score;
  const confidence = content?.confidence;
  if (score === null || score === undefined || confidence === null || confidence === undefined)
    return prior;
  if (!Number.isFinite(score) || !Number.isFinite(confidence) || !Number.isFinite(beta))
    return prior;
  const b = unit(beta) * unit(confidence);
  if (b <= 0) return prior;
  const { minPrior, maxPrior } = RANKING.content;
  return Math.min(maxPrior, Math.max(minPrior, (1 - b) * prior + b * unit(score)));
}

/** p0 from the author's reputation, optionally blended with the content estimate. */
export function qualityPrior(
  authorRep: number,
  content?: ContentEstimate | null,
  beta: number = RANKING.content.beta,
): number {
  return blendPrior(authorPrior(authorRep), content, beta);
}

/** quality = (U + k·p0) / (U + D + k), U/D = summed vote weights. */
export function traceQuality(
  upW: number,
  downW: number,
  authorRep: number,
  content?: ContentEstimate | null,
  beta: number = RANKING.content.beta,
): number {
  const { k } = RANKING.quality;
  const u = Math.max(0, upW);
  const d = Math.max(0, downW);
  return (u + k * qualityPrior(authorRep, content, beta)) / (u + d + k);
}

/** One trace's term in its author's reputation: 10·sign(U−D)·log2(1+|U−D|). */
export function traceRepContribution(upW: number, downW: number): number {
  const diff = upW - downW;
  if (diff === 0) return 0;
  return RANKING.authorRep.perTrace * Math.sign(diff) * Math.log2(1 + Math.abs(diff));
}

/** top = quality · log2(2 + U + D) */
export function topScore(quality: number, upW: number, downW: number): number {
  return quality * Math.log2(RANKING.top.offset + Math.max(0, upW) + Math.max(0, downW));
}

/** hot = top / (age_hours + 2)^0.8 */
export function hotScore(top: number, publishedAt: Date | null, now: Date): number {
  if (!publishedAt) return 0;
  const ageHours = Math.max(0, (now.getTime() - publishedAt.getTime()) / 3_600_000);
  return top / (ageHours + RANKING.hot.ageOffsetHours) ** RANKING.hot.gravity;
}

export interface TraceScores {
  quality: number;
  topScore: number;
  hotScore: number;
}

export function computeTraceScores(
  t: {
    upW: number;
    downW: number;
    publishedAt: Date | null;
    contentScore?: number | null;
    contentConfidence?: number | null;
  },
  authorRep: number,
  now: Date,
  beta: number = RANKING.content.beta,
): TraceScores {
  const content = { score: t.contentScore ?? null, confidence: t.contentConfidence ?? null };
  const quality = traceQuality(t.upW, t.downW, authorRep, content, beta);
  const top = topScore(quality, t.upW, t.downW);
  return { quality, topScore: top, hotScore: hotScore(top, t.publishedAt, now) };
}

/** Whether a trace is hidden from default listings (low quality with enough weighted votes). */
export function isHidden(quality: number, upW: number, downW: number): boolean {
  return quality < RANKING.hidden.maxQuality && upW + downW >= RANKING.hidden.minWeightedVotes;
}

export type QualityPresetName = keyof typeof RANKING.presets;

/** Merges a preset with explicit minimums, keeping the stricter of each. */
export function resolveQualityFilter(f: {
  preset?: QualityPresetName;
  minQuality?: number;
  minRep?: number;
}): {
  minQuality?: number;
  minRep?: number;
} {
  const p = f.preset ? RANKING.presets[f.preset] : {};
  const max = (a?: number, b?: number) =>
    a === undefined ? b : b === undefined ? a : Math.max(a, b);
  return { minQuality: max(p.minQuality, f.minQuality), minRep: max(p.minRep, f.minRep) };
}

/** Integer reputation as stored in users.reputation (formulas use this). */
export const roundRep = (score: number): number => Math.round(score);
