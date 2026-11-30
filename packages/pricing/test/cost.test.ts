import { emptyUsage, type Usage } from "@traces-host/format";
import { describe, expect, it } from "vitest";
import { costOf, type Price } from "../src/index.js";

const sonnet: Price = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3.75,
  reasoning: null,
  tiers: [{ above: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }],
};

const u = (p: Partial<Usage>): Usage => ({ ...emptyUsage(), ...p });

describe("costOf", () => {
  it("prices every token class at its own rate (reasoning is part of output)", () => {
    const c = costOf(
      u({
        input_tokens: 1_000,
        output_tokens: 2_000,
        cache_read_tokens: 10_000,
        cache_write_tokens: 4_000,
        reasoning_tokens: 500,
      }),
      sonnet,
    );
    // 1000×3 + 10000×0.3 + 4000×3.75 + 2000×15 = 3000 + 3000 + 15000 + 30000 per 1M
    expect(c).toBeCloseTo(0.051, 10);
  });

  it("treats unreported counts as zero", () => {
    expect(costOf(u({ output_tokens: 1_000_000 }), sonnet)).toBeCloseTo(15, 10);
  });

  it("switches to long-context rates when the whole prompt exceeds the threshold", () => {
    const below = u({ input_tokens: 100_000, cache_read_tokens: 100_000, output_tokens: 1_000 });
    expect(costOf(below, sonnet)).toBeCloseTo((100_000 * 3 + 100_000 * 0.3 + 1_000 * 15) / 1e6);
    const above = u({ input_tokens: 100_000, cache_read_tokens: 100_001, output_tokens: 1_000 });
    expect(costOf(above, sonnet)).toBeCloseTo((100_000 * 6 + 100_001 * 0.6 + 1_000 * 22.5) / 1e6);
  });

  it("uses the highest tier exceeded and keeps base cache prices a tier does not list", () => {
    const price: Price = {
      ...sonnet,
      tiers: [
        { above: 128_000, input: 4, output: 16, cacheRead: null, cacheWrite: null },
        { above: 256_000, input: 5, output: 17, cacheRead: null, cacheWrite: null },
      ],
    };
    const c = costOf(u({ input_tokens: 300_000, cache_read_tokens: 1_000 }), price);
    expect(c).toBeCloseTo((300_000 * 5 + 1_000 * 0.3) / 1e6);
  });

  it("bills cache tokens at the input price when no cache price is listed", () => {
    const price: Price = { ...sonnet, cacheRead: null, cacheWrite: null, tiers: [] };
    const c = costOf(u({ cache_read_tokens: 1_000_000, cache_write_tokens: 1_000_000 }), price);
    expect(c).toBeCloseTo(6, 10);
  });

  it("applies a distinct reasoning price to the reasoning share of output", () => {
    const price: Price = { ...sonnet, reasoning: 30, tiers: [] };
    const c = costOf(u({ output_tokens: 1_000, reasoning_tokens: 400 }), price);
    expect(c).toBeCloseTo((600 * 15 + 400 * 30) / 1e6);
    // Reasoning can never exceed output.
    const capped = costOf(u({ output_tokens: 100, reasoning_tokens: 400 }), price);
    expect(capped).toBeCloseTo((100 * 30) / 1e6);
  });
});
