import { SearchQuery } from "@traces-host/api-contract";

/** URL keys understood by /explore (and forwarded to GET /api/v1/traces). */
export const EXPLORE_KEYS = [
  "q",
  "agent",
  "model",
  "language",
  "toolKind",
  "tag",
  "author",
  "minTokens",
  "maxTokens",
  "minToolCalls",
  "minRep",
  "minQuality",
  "preset",
  "reasoning",
  "since",
  "includeHidden",
  "sort",
] as const;
export type ExploreKey = (typeof EXPLORE_KEYS)[number];

export type RawParams = Record<string, string | string[] | undefined>;

/** Flattens Next's searchParams (repeated keys → comma list), keeping only known, non-empty keys. */
export function normalizeParams(raw: RawParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of EXPLORE_KEYS) {
    const v = raw[key];
    const joined = (Array.isArray(v) ? v : v === undefined ? [] : [v])
      .map((s) => s.trim())
      .filter(Boolean)
      .join(",");
    if (joined) out[key] = joined;
  }
  return out;
}

/**
 * Tolerant parse for the explore page: invalid keys are dropped (and reported) instead of
 * failing the whole search, so a hand-edited URL still shows results.
 */
export function parseExploreParams(raw: RawParams): {
  query: SearchQuery;
  params: Record<string, string>;
  invalid: string[];
} {
  const params = normalizeParams(raw);
  const invalid: string[] = [];
  const shape = SearchQuery.shape as Record<
    string,
    { safeParse(v: unknown): { success: boolean } }
  >;
  const valid: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    const field = shape[k];
    if (field?.safeParse(v).success) valid[k] = v;
    else invalid.push(k);
  }
  const r = SearchQuery.safeParse(valid);
  const query = r.success ? r.data : SearchQuery.parse({});
  return { query, params: valid, invalid };
}

/** Builds an /explore href from current params plus a patch (null/"" removes a key). */
export function exploreHref(
  current: Record<string, string>,
  patch: Partial<Record<ExploreKey | "cursor", string | null>> = {},
  base = "/explore",
): string {
  const next: Record<string, string> = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === "") delete next[k];
    else next[k] = v;
  }
  delete next.cursor;
  if (patch.cursor) next.cursor = patch.cursor;
  const qs = new URLSearchParams(
    Object.entries(next).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ).toString();
  return qs ? `${base}?${qs}` : base;
}

/** Toggles one value inside a comma-list param (facet chips). */
export function toggleListValue(current: string | undefined, value: string): string | null {
  const set = new Set((current ?? "").split(",").filter(Boolean));
  if (set.has(value)) set.delete(value);
  else set.add(value);
  return set.size ? [...set].join(",") : null;
}

/** Number of active filters (excluding q and sort) for the "Filters (3)" badge. */
export function activeFilterCount(params: Record<string, string>): number {
  return Object.keys(params).filter((k) => k !== "q" && k !== "sort").length;
}

/** "YYYY-MM-DD" for N days before `now` (UTC). */
export function daysAgo(n: number, now: Date = new Date()): string {
  return new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);
}
