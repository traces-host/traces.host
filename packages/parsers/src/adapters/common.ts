import { addUsage, type Usage } from "@traces-host/format";
import type { AgentAdapter, DiscoverEnv } from "../types.js";
import { usageIsEmpty } from "../util/build.js";

/** Internal adapter shape: the public contract plus the data roots used by `detectAgents`. */
export interface AdapterImpl extends AgentAdapter {
  roots(env: DiscoverEnv): string[];
}

/** Adds usage, keeping null when both sides are empty. */
export function addExtra(a: Usage | null, b: Usage | null): Usage | null {
  if (usageIsEmpty(b)) return a;
  if (usageIsEmpty(a)) return b;
  return addUsage(a, b);
}

/**
 * Distinct working directories other than the project root, in first-seen order (trailing
 * separators ignored when comparing).
 */
export function otherRoots(
  cwds: Iterable<string | null | undefined>,
  projectRoot: string | null,
): string[] {
  const norm = (p: string) => p.trim().replace(/(?<=.)[\\/]+$/, "");
  const seen = new Set<string>(projectRoot ? [norm(projectRoot)] : []);
  const out: string[] = [];
  for (const c of cwds) {
    if (!c?.trim()) continue;
    const n = norm(c);
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

/** First non-empty line of a prompt, trimmed for list display. */
export function firstPromptLine(t: string, max = 120): string | null {
  const line = t
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
