import type { UsageWindow } from "@traces-host/agent-protocol";

/** Share of a usage window's limit already spent, clamped to [0, 1]; null when unlimited. */
export function spentShare(w: Pick<UsageWindow, "limitUsd" | "spentUsd">): number | null {
  if (w.limitUsd === null) return null;
  if (w.limitUsd <= 0) return 1;
  return Math.min(1, Math.max(0, w.spentUsd / w.limitUsd));
}
