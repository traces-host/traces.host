import type { Detection } from "./detect/common.js";
import { overlapsAny } from "./detect/common.js";

const SECRETISH = new Set(["secret", "url_secret", "file_content"]);

function isPlaceholderKind(d: Detection): boolean {
  return d.rewrite === undefined && !d.fakeSha;
}

/**
 * Resolves overlapping detections into a non-overlapping, start-sorted list.
 *
 * Within each cluster of overlapping detections:
 * 1. A detection covering the whole cluster wins (highest priority among those), because
 *    replacing the whole region removes everything inside it (an email containing a
 *    username, a project path containing a home dir, a secret containing a hint).
 * 2. Otherwise detections are accepted greedily by priority. A lower-priority secret that
 *    partially overlaps an accepted placeholder extends that placeholder to the union, so
 *    no fragment of a credential survives. Other partial overlaps are dropped (and reported
 *    through `dropped` so callers can rescan).
 */
export function resolveDetections(
  detections: Detection[],
  existing: [number, number][] = [],
): { accepted: Detection[]; dropped: number } {
  let dropped = 0;
  const live = detections.filter((d) => d.end > d.start && !overlapsAny(d.start, d.end, existing));
  if (live.length <= 1) return { accepted: live, dropped };
  live.sort((a, b) => a.start - b.start || b.end - a.end);
  const accepted: Detection[] = [];
  let i = 0;
  while (i < live.length) {
    // Build a cluster of transitively overlapping detections.
    const cluster: Detection[] = [live[i]!];
    let clusterEnd = live[i]!.end;
    let j = i + 1;
    while (j < live.length && live[j]!.start < clusterEnd) {
      cluster.push(live[j]!);
      if (live[j]!.end > clusterEnd) clusterEnd = live[j]!.end;
      j++;
    }
    i = j;
    if (cluster.length === 1) {
      accepted.push(cluster[0]!);
      continue;
    }
    const clusterStart = cluster[0]!.start;
    const covering = cluster
      .filter((d) => d.start === clusterStart && d.end === clusterEnd)
      .sort((a, b) => b.priority - a.priority)[0];
    if (covering) {
      accepted.push(covering);
      continue;
    }
    const byPriority = [...cluster].sort(
      (a, b) => b.priority - a.priority || b.end - b.start - (a.end - a.start),
    );
    const chosen: Detection[] = [];
    for (const d of byPriority) {
      const hits = chosen.filter((c) => d.start < c.end && d.end > c.start);
      if (hits.length === 0) {
        chosen.push(d);
        continue;
      }
      if (hits.every((c) => d.start >= c.start && d.end <= c.end)) continue; // fully inside an accepted span
      if (SECRETISH.has(d.category) && d.confidence !== "low") {
        // Merge into one placeholder covering the union.
        const top =
          [d, ...hits].sort((a, b) => b.priority - a.priority).find(isPlaceholderKind) ?? d;
        const merged: Detection = {
          ...top,
          start: Math.min(d.start, ...hits.map((h) => h.start)),
          end: Math.max(d.end, ...hits.map((h) => h.end)),
        };
        for (const h of hits) chosen.splice(chosen.indexOf(h), 1);
        chosen.push(merged);
        continue;
      }
      dropped++;
    }
    chosen.sort((a, b) => a.start - b.start);
    accepted.push(...chosen);
  }
  return { accepted, dropped };
}
