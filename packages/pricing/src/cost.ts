import type { Usage } from "@traces-host/format";
import type { Price } from "./types.js";

export type TokenCounts = Pick<
  Usage,
  "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens" | "reasoning_tokens"
>;

/** True when no token field was reported at all. */
export function noTokens(u: TokenCounts): boolean {
  return (
    u.input_tokens === null &&
    u.output_tokens === null &&
    u.cache_read_tokens === null &&
    u.cache_write_tokens === null
  );
}

/** Prompt size used to pick a long-context tier: every input token, cached or not. */
export function promptTokens(u: TokenCounts): number {
  return (u.input_tokens ?? 0) + (u.cache_read_tokens ?? 0) + (u.cache_write_tokens ?? 0);
}

/**
 * Cost in USD of one request with these token counts (canonical usage semantics: input excludes
 * cache reads/writes, reasoning is a subset of output). Unreported counts are treated as 0.
 * The highest tier whose threshold the prompt exceeds replaces the base prices; prices missing
 * from a tier fall back to the base price, and missing cache prices fall back to the input price.
 */
export function costOf(u: TokenCounts, price: Price): number {
  const prompt = promptTokens(u);
  let input = price.input;
  let output = price.output;
  let cacheRead = price.cacheRead;
  let cacheWrite = price.cacheWrite;
  let tiered = false;
  for (const t of price.tiers) {
    if (prompt > t.above) {
      input = t.input;
      output = t.output;
      cacheRead = t.cacheRead ?? cacheRead;
      cacheWrite = t.cacheWrite ?? cacheWrite;
      tiered = true;
    }
  }
  const out = u.output_tokens ?? 0;
  // A distinct reasoning price only applies at base rates (tiers do not list one).
  const reasoning =
    !tiered && price.reasoning !== null ? Math.min(out, u.reasoning_tokens ?? 0) : 0;
  const perMillion =
    (u.input_tokens ?? 0) * input +
    (u.cache_read_tokens ?? 0) * (cacheRead ?? input) +
    (u.cache_write_tokens ?? 0) * (cacheWrite ?? input) +
    (out - reasoning) * output +
    reasoning * (price.reasoning ?? output);
  return perMillion / 1_000_000;
}
