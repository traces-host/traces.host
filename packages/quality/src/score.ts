/** Combines signals into a content score in [0.05, 0.95] and a confidence in [0, 1]. */
import type { Trace } from "@traces-host/format";
import { ending, promptClarity, redaction, userFeedback } from "./signals/conversation.js";
import { recovered, unresolvedFailures, verified } from "./signals/outcomes.js";
import { editThrash, loops, substance, testTampering } from "./signals/process.js";
import { clamp, type Signal, type SignalCode, type SignalResult } from "./signals/shared.js";
import { buildTimeline, type EpisodeType } from "./timeline.js";

/**
 * Bump whenever signals, weights or detection rules change: stored scores with another version
 * are recomputed by the background rescore job.
 */
export const QUALITY_SCORER_VERSION = "1";

/** Starting weights (logit units). Hand-set for v1; to be refit against vote outcomes. */
export const SIGNAL_WEIGHTS: Record<SignalCode, number> = {
  verified: 1.2,
  unresolved_failures: 1.0,
  recovered: 0.3,
  loops: 1.2,
  edit_thrash: 0.4,
  user_feedback: 1.0,
  ending: 0.8,
  test_tampering: 1.0,
  substance: 0.6,
  prompt_clarity: 0.2,
  redaction: 0.3,
};

const SIGNALS: Signal[] = [
  verified,
  unresolvedFailures,
  recovered,
  loops,
  editThrash,
  userFeedback,
  ending,
  testTampering,
  substance,
  promptClarity,
  redaction,
];

export const MIN_SCORE = 0.05;
export const MAX_SCORE = 0.95;
const DETAIL_MAX = 160;

export interface QualitySignal {
  code: SignalCode;
  /** In [-1, 1]. */
  value: number;
  weight: number;
  /** weight · value: this signal's contribution to the logit. */
  impact: number;
  detail: string | null;
}

export interface QualityEstimate {
  version: string;
  /** Content-based quality estimate in [0.05, 0.95]; 0.5 means "no evidence either way". */
  score: number;
  /** Share of applicable signal weight that could be measured, in [0, 1]. */
  confidence: number;
  taskType: EpisodeType;
  /** Measured signals, strongest impact first. */
  signals: QualitySignal[];
  /** Applicable signals that could not be measured, with the reason when known. */
  unmeasured: { code: SignalCode; detail: string | null }[];
  anomalies: string[];
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const round = (x: number, digits = 4) => Math.round(x * 10 ** digits) / 10 ** digits;

function trimDetail(d: string | null): string | null {
  if (!d) return null;
  return d.length > DETAIL_MAX ? `${d.slice(0, DETAIL_MAX - 1)}…` : d;
}

/** Scores a canonical trace. Pure and deterministic; may throw on malformed input. */
export function scoreTrace(trace: Trace): QualityEstimate {
  const tl = buildTimeline(trace);
  const results: SignalResult[] = SIGNALS.map((s) => s(tl, trace));
  let z = 0;
  let possible = 0;
  let measuredWeight = 0;
  const signals: QualitySignal[] = [];
  const unmeasured: { code: SignalCode; detail: string | null }[] = [];
  for (const r of results) {
    if (!r.applicable) continue;
    const weight = SIGNAL_WEIGHTS[r.code];
    possible += weight;
    if (!r.available) {
      unmeasured.push({ code: r.code, detail: trimDetail(r.detail) });
      continue;
    }
    const value = clamp(Number.isFinite(r.value) ? r.value : 0, -1, 1);
    measuredWeight += weight;
    z += weight * value;
    signals.push({
      code: r.code,
      value: round(value),
      weight,
      impact: round(weight * value),
      detail: trimDetail(r.detail),
    });
  }
  signals.sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact) || a.code.localeCompare(b.code));
  const types = tl.episodes.map((e) => e.type);
  const taskType: EpisodeType = types.includes("change")
    ? "change"
    : types.includes("investigate")
      ? "investigate"
      : "conversation";
  return {
    version: QUALITY_SCORER_VERSION,
    score: round(clamp(sigmoid(z), MIN_SCORE, MAX_SCORE)),
    confidence: round(possible > 0 ? measuredWeight / possible : 0),
    taskType,
    signals,
    unmeasured,
    anomalies: tl.anomalies,
  };
}

/** Like scoreTrace, but never throws: returns null (and reports the error) instead. */
export function safeScoreTrace(
  trace: Trace,
  onError?: (err: unknown) => void,
): QualityEstimate | null {
  try {
    const e = scoreTrace(trace);
    if (!Number.isFinite(e.score) || !Number.isFinite(e.confidence)) {
      throw new Error("non-finite quality estimate");
    }
    return e;
  } catch (err) {
    onError?.(err);
    return null;
  }
}
