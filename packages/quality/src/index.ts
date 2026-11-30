/**
 * @traces-host/quality — estimates a trace's quality from its content (no votes involved).
 *
 *   const estimate = safeScoreTrace(trace);   // { score, confidence, signals, … } | null
 *
 * The estimate is a prior for the vote-based quality score (see core-server ranking), never a
 * verdict on its own: everything in a trace is client-supplied and can be crafted.
 */
export {
  type CheckCategory,
  type CheckInfo,
  classifyCheck,
  extractCommand,
  type ParsedCommand,
  parseCommand,
} from "./commands.js";
export { type EditInfo, editFromCall, isCodePath, isTestPath, parsePatch } from "./edits.js";
export { evaluateShell, type Outcome, type OutcomeStatus, parseExitCode } from "./outcomes.js";
export {
  MAX_SCORE,
  MIN_SCORE,
  QUALITY_SCORER_VERSION,
  type QualityEstimate,
  type QualitySignal,
  SIGNAL_WEIGHTS,
  safeScoreTrace,
  scoreTrace,
} from "./score.js";
export { SIGNAL_CODES, type SignalCode } from "./signals/shared.js";
export { buildTimeline, type EpisodeType, type Timeline, type ToolEvent } from "./timeline.js";

/** Short human-readable names for each signal (UI and CLI). */
export const SIGNAL_LABELS: Record<import("./signals/shared.js").SignalCode, string> = {
  verified: "Checked its work",
  unresolved_failures: "Final state",
  recovered: "Recovered from errors",
  loops: "Repeated actions",
  edit_thrash: "Edit churn",
  user_feedback: "User feedback",
  ending: "How it ended",
  test_tampering: "Test tampering",
  substance: "Substance",
  prompt_clarity: "Prompt clarity",
  redaction: "Redaction",
};
