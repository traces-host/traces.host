/**
 * Subsequence fuzzy match. Returns a score (higher is better) or null when `query` is not a
 * subsequence of `text`. Consecutive and word-start matches score higher.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return 0;
  const t = text.toLowerCase();
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const idx = t.indexOf(ch, ti);
    if (idx < 0) return null;
    score += 1;
    if (idx === prev + 1) score += 3;
    if (idx === 0 || /[\s/_\-.:]/.test(t[idx - 1] ?? "")) score += 2;
    prev = idx;
    ti = idx + 1;
  }
  // Prefer contiguous substring matches and shorter texts.
  if (t.includes(q)) score += 10;
  return score - t.length / 1000;
}
