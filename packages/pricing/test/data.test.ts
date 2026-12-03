import { describe, expect, it } from "vitest";
import { PRICE_ROWS } from "../src/data/prices.generated.js";
import {
  defaultPriceIndex,
  PRICE_OVERRIDES,
  PRICES_DATA_VERSION,
  PRICES_SOURCES,
  PRICING_VERSION,
  resolveModelPrice,
} from "../src/index.js";
import { rowToEntry } from "../src/types.js";

describe("bundled price data", () => {
  it("is large, well-formed and has no negative or non-finite prices", () => {
    expect(PRICE_ROWS.length).toBeGreaterThan(5_000);
    const nums = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
    // One assertion over every row: an expect per field (tens of thousands) timed out on busy CI
    // runners, and the list names the bad rows.
    const bad: string[] = [];
    for (const r of PRICE_ROWS) {
      const e = rowToEntry(r);
      const ok =
        /^[a-z0-9.-]+$/.test(e.provider) &&
        e.id.length > 0 &&
        nums(e.input) &&
        nums(e.output) &&
        [e.cacheRead, e.cacheWrite, e.reasoning].every((v) => v === null || nums(v)) &&
        e.tiers.every(
          (t) => Number.isInteger(t.above) && t.above > 0 && nums(t.input) && nums(t.output),
        );
      if (!ok) bad.push(`${e.provider}/${e.id}`);
    }
    expect(bad).toEqual([]);
  });

  it("records its provenance", () => {
    expect(PRICES_SOURCES.map((s) => s.name)).toEqual(["LiteLLM", "models.dev"]);
    expect(PRICES_DATA_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.[0-9a-f]{8}$/);
    expect(PRICING_VERSION.startsWith(PRICES_DATA_VERSION)).toBe(true);
    expect(PRICE_OVERRIDES.every((e) => e.input >= 0 && e.output >= 0)).toBe(true);
  });

  it("covers many providers, including routers and inference hosts", () => {
    const providers = new Set(PRICE_ROWS.map((r) => r[0]));
    for (const p of [
      "anthropic",
      "openai",
      "google",
      "vertex",
      "bedrock",
      "azure",
      "openrouter",
      "fireworks",
      "together",
      "groq",
      "deepinfra",
      "mistral",
      "xai",
      "deepseek",
    ])
      expect(providers, p).toContain(p);
    expect(defaultPriceIndex().size).toBe(PRICE_ROWS.length + PRICE_OVERRIDES.length);
  });

  // Only long-lived ids; prices themselves are not asserted because a refresh may change them.
  it.each([
    ["claude-sonnet-4-5-20250929", "anthropic"],
    ["claude-opus-4-6[1m]", "anthropic"],
    ["us.anthropic.claude-sonnet-4-5-20250929-v1:0", "bedrock"],
    ["claude-sonnet-4-5@20250929", "vertex"],
    ["gpt-5", "openai"],
    ["gpt-5-codex", "openai"],
    ["gemini-2.5-pro", "google"],
    ["models/gemini-2.5-flash", "google"],
    ["openrouter/anthropic/claude-sonnet-4.5", "openrouter"],
    ["accounts/fireworks/models/deepseek-v3", "fireworks"],
    ["fireworks_ai/accounts/fireworks/models/llama-v3p1-70b-instruct", "fireworks"],
    ["together_ai/meta-llama/Llama-3.3-70B-Instruct-Turbo", "together"],
    ["groq/llama-3.3-70b-versatile", "groq"],
    ["deepseek-chat", "deepseek"],
  ])("resolves %s via %s", (id, provider) => {
    const r = resolveModelPrice(id);
    expect(r?.provider).toBe(provider);
    expect(r!.price.input + r!.price.output).toBeGreaterThan(0);
  });

  it("matches Anthropic's long-standing Sonnet 4.5 list prices", () => {
    const r = resolveModelPrice("claude-sonnet-4-5-20250929")!;
    expect(r.price).toMatchObject({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  });
});
