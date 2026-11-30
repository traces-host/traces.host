import type { Trace } from "@traces-host/format";
import type { Timeline, ToolEvent } from "../timeline.js";

export const SIGNAL_CODES = [
  "verified",
  "unresolved_failures",
  "recovered",
  "loops",
  "edit_thrash",
  "user_feedback",
  "ending",
  "test_tampering",
  "substance",
  "prompt_clarity",
  "redaction",
] as const;
export type SignalCode = (typeof SIGNAL_CODES)[number];

export interface SignalResult {
  code: SignalCode;
  /** The signal makes sense for this trace (counts toward the confidence denominator). */
  applicable: boolean;
  /** The signal could be measured; unavailable signals contribute nothing to the score. */
  available: boolean;
  /** In [-1, 1]; positive means higher quality. */
  value: number;
  detail: string | null;
}

export type Signal = (tl: Timeline, trace: Trace) => SignalResult;

export function notApplicable(code: SignalCode): SignalResult {
  return { code, applicable: false, available: false, value: 0, detail: null };
}

export function unavailable(code: SignalCode, detail: string | null = null): SignalResult {
  return { code, applicable: true, available: false, value: 0, detail };
}

export function measured(code: SignalCode, value: number, detail: string | null): SignalResult {
  return { code, applicable: true, available: true, value: clamp(value, -1, 1), detail };
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/**
 * Combines per-episode values: the most recent measured episode counts 60%, earlier ones share
 * the remaining 40%. Returns null when no episode was measured.
 */
export function episodeAggregate(values: (number | null)[]): number | null {
  const present = values.map((v, i) => ({ v, i })).filter((x) => x.v !== null) as {
    v: number;
    i: number;
  }[];
  if (present.length === 0) return null;
  if (present.length === 1) return present[0]!.v;
  const last = present[present.length - 1]!;
  const rest = present.slice(0, -1);
  return 0.6 * last.v + (0.4 / rest.length) * rest.reduce((s, x) => s + x.v, 0);
}

/** Failures that say something about the agent (not exploration, rejections or polls). */
export function isMeaningfulFailure(e: ToolEvent): boolean {
  if (e.outcome.status !== "fail" || e.rejected || e.linkedPoll) return false;
  if (e.command) return !e.command.probe;
  return e.edit !== null;
}

/** Groups a failure with later attempts at the same thing. */
export function familyOf(e: ToolEvent): string {
  if (e.command?.check) return `check:${e.command.check.category}`;
  if (e.edit) return `edit:${e.edit.files[0]?.path ?? ""}`;
  if (e.command) return e.command.family;
  return `tool:${e.call.name}`;
}

export function commandLabel(e: ToolEvent): string {
  if (e.command?.check) return e.command.check.runner;
  const first = e.command?.parts.find((p) => p[0] !== "cd");
  return first ? first.slice(0, 3).join(" ") : e.call.name;
}
