/** All prices are USD per 1,000,000 tokens. */
export interface PriceTier {
  /** The tier applies when the prompt (input + cache read + cache write) exceeds this many tokens. */
  above: number;
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface Price {
  input: number;
  output: number;
  /** null: not listed upstream (billed at the input price). */
  cacheRead: number | null;
  /** null: not listed upstream (billed at the input price). 5-minute cache writes for Anthropic. */
  cacheWrite: number | null;
  /** Separate price for reasoning tokens, when the provider bills them differently from output. */
  reasoning: number | null;
  /** Long-context tiers, ascending by `above`. */
  tiers: PriceTier[];
}

export interface PriceEntry extends Price {
  /** Normalized provider name (see providers.ts). */
  provider: string;
  /** Model id as the provider lists it. */
  id: string;
}

/**
 * Compact row stored in the generated data file:
 * [provider, id, input, output, cacheRead, cacheWrite, reasoning, tiers]
 * with tiers as [above, input, output, cacheRead, cacheWrite][] (or 0 when there are none).
 */
export type PriceRow = [
  provider: string,
  id: string,
  input: number,
  output: number,
  cacheRead: number | null,
  cacheWrite: number | null,
  reasoning: number | null,
  tiers: [number, number, number, number | null, number | null][] | 0,
];

export function rowToEntry(r: PriceRow): PriceEntry {
  return {
    provider: r[0],
    id: r[1],
    input: r[2],
    output: r[3],
    cacheRead: r[4],
    cacheWrite: r[5],
    reasoning: r[6],
    tiers: (r[7] || []).map(([above, input, output, cacheRead, cacheWrite]) => ({
      above,
      input,
      output,
      cacheRead,
      cacheWrite,
    })),
  };
}

export function entryToRow(e: PriceEntry): PriceRow {
  return [
    e.provider,
    e.id,
    e.input,
    e.output,
    e.cacheRead,
    e.cacheWrite,
    e.reasoning,
    e.tiers.length
      ? e.tiers.map((t) => [t.above, t.input, t.output, t.cacheRead, t.cacheWrite])
      : 0,
  ];
}
