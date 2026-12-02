import { describe, expect, it } from "vitest";
import {
  createPriceIndex,
  modelKeys,
  normalizeProvider,
  type PriceEntry,
  resolveModelPrice,
} from "../src/index.js";
import { STAGE } from "../src/normalize.js";

const entry = (
  provider: string,
  id: string,
  input: number,
  output: number,
  extra: Partial<PriceEntry> = {},
): PriceEntry => ({
  provider,
  id,
  input,
  output,
  cacheRead: null,
  cacheWrite: null,
  reasoning: null,
  tiers: [],
  ...extra,
});

/** A small synthetic price list exercising every id shape (independent of the bundled data). */
const index = createPriceIndex([
  entry("anthropic", "claude-sonnet-4-5-20250929", 3, 15, { cacheRead: 0.3, cacheWrite: 3.75 }),
  entry("anthropic", "claude-sonnet-4-5", 3, 15, { cacheRead: 0.3, cacheWrite: 3.75 }),
  entry("anthropic", "claude-opus-4-6", 5, 25, { cacheRead: 0.5, cacheWrite: 6.25 }),
  entry("bedrock", "anthropic.claude-sonnet-4-5-20250929-v1:0", 3.3, 16.5, { cacheRead: 0.33 }),
  entry("bedrock", "anthropic.claude-3-5-sonnet-20241022-v2:0", 3, 15, { cacheRead: 0.3 }),
  entry("vertex", "claude-sonnet-4-5@20250929", 3, 15, { cacheRead: 0.3 }),
  entry("vertex", "claude-3-5-sonnet", 3, 15),
  entry("openrouter", "anthropic/claude-sonnet-4.5", 3, 15, { cacheRead: 0.3 }),
  entry("openrouter", "anthropic/claude-3.7-sonnet", 3, 15, { cacheRead: 0.3 }),
  entry("openrouter", "openai/gpt-oss-120b", 0.05, 0.25),
  entry("openrouter", "meta-llama/llama-3.3-70b-instruct", 0.1, 0.3),
  entry("bedrock", "openai.gpt-oss-120b-1:0", 0.15, 0.6),
  entry("bedrock", "anthropic.claude-3-7-sonnet-20240620-v1:0", 3.6, 18),
  entry("openai", "gpt-5", 1.25, 10, { cacheRead: 0.125 }),
  entry("openai", "gpt-4o", 2.5, 10, { cacheRead: 1.25 }),
  entry("openai", "gpt-4o-2024-05-13", 5, 15),
  entry("azure", "gpt-5", 1.375, 11, { cacheRead: 0.1375 }),
  entry("google", "gemini-2.5-pro", 1.25, 10, { cacheRead: 0.125 }),
  entry("fireworks", "accounts/fireworks/models/llama-v3p1-70b-instruct", 0.9, 0.9),
  entry("fireworks", "accounts/fireworks/models/deepseek-v3", 0.9, 0.9),
  entry("deepseek", "deepseek-chat", 0.28, 0.42, { cacheRead: 0.028 }),
  entry("together", "meta-llama/Llama-3.3-70B-Instruct-Turbo", 0.88, 0.88),
  entry("groq", "llama-3.3-70b-versatile", 0.59, 0.79),
  entry("tinyreseller", "claude-opus-4-6-20260205", 9, 45),
  entry("tinyreseller", "gpt-5", 2, 20),
]);

function resolved(id: string) {
  const r = index.resolve(id);
  return r ? `${r.provider}:${r.id}` : null;
}

describe("modelKeys", () => {
  it("strips route, region, vendor, version and date decorations progressively", () => {
    const k = modelKeys("bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0");
    expect(k.hint).toBe("bedrock");
    expect(k.keys.map((x) => x.key)).toEqual([
      "bedrock/us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "claude-sonnet-4-5-20250929-v1:0",
      "claude-sonnet-4-5-20250929",
      "claude-sonnet-4-5",
    ]);
  });

  it("infers providers from the id's shape", () => {
    expect(modelKeys("openrouter/anthropic/claude-sonnet-4.5").hint).toBe("openrouter");
    expect(modelKeys("fireworks_ai/accounts/fireworks/models/x").hint).toBe("fireworks");
    expect(modelKeys("accounts/fireworks/models/x").hint).toBe("fireworks");
    expect(modelKeys("claude-sonnet-4-5@20250929").hint).toBe("vertex");
    expect(modelKeys("global.anthropic.claude-opus-4-6-v1").hint).toBe("bedrock");
    expect(modelKeys("together_ai/meta-llama/Llama-3.3-70B").hint).toBe("together");
    expect(modelKeys("claude-sonnet-4-5").hint).toBeNull();
  });

  it("canonicalizes version separators (dots, Fireworks p-notation)", () => {
    const last = (id: string) => modelKeys(id).keys.find((k) => k.stage === STAGE.separators)!.key;
    expect(last("claude-sonnet-4.5")).toBe("claude-sonnet-4-5");
    expect(last("llama-v3p1-70b-instruct")).toBe("llama-v3-1-70b-instruct");
  });

  it("does not strip version-like parts that name different models", () => {
    const keys = modelKeys("deepseek-v3").keys.map((k) => k.key);
    expect(keys).not.toContain("deepseek");
    expect(modelKeys("deepseek-r1-0528").keys.map((k) => k.key)).not.toContain("deepseek-r1");
  });

  it("flags OpenRouter :free variants and drops Claude Code context suffixes", () => {
    expect(modelKeys("meta-llama/llama-3.3-70b-instruct:free").free).toBe(true);
    expect(modelKeys("claude-opus-4-6[1m]").keys[0]!.key).toBe("claude-opus-4-6");
  });
});

describe("normalizeProvider", () => {
  it("unifies LiteLLM, models.dev and route spellings", () => {
    expect(normalizeProvider("fireworks_ai")).toBe("fireworks");
    expect(normalizeProvider("fireworks-ai")).toBe("fireworks");
    expect(normalizeProvider("bedrock_converse")).toBe("bedrock");
    expect(normalizeProvider("amazon-bedrock")).toBe("bedrock");
    expect(normalizeProvider("vertex_ai-anthropic_models")).toBe("vertex");
    expect(normalizeProvider("google-vertex")).toBe("vertex");
    expect(normalizeProvider("gemini")).toBe("google");
    expect(normalizeProvider("together_ai")).toBe("together");
    expect(normalizeProvider("x-ai")).toBe("xai");
    expect(normalizeProvider("Azure_AI")).toBe("azure");
  });
});

describe("createPriceIndex().resolve", () => {
  it.each([
    // Anthropic API / Claude Code
    ["claude-sonnet-4-5-20250929", "anthropic:claude-sonnet-4-5-20250929"],
    ["claude-sonnet-4-5", "anthropic:claude-sonnet-4-5"],
    ["CLAUDE-SONNET-4-5", "anthropic:claude-sonnet-4-5"],
    ["claude-opus-4-6[1m]", "anthropic:claude-opus-4-6"],
    // Unknown snapshot date of a known model: falls back to the undated vendor entry,
    // not to a long-tail reseller that lists the exact id.
    ["claude-opus-4-6-20260205", "anthropic:claude-opus-4-6"],
    // OpenRouter ids: vendor prefix names the vendor, so its own price wins …
    ["anthropic/claude-sonnet-4.5", "anthropic:claude-sonnet-4-5"],
    // … unless the request was explicitly routed through OpenRouter.
    ["openrouter/anthropic/claude-sonnet-4.5", "openrouter:anthropic/claude-sonnet-4.5"],
    // Exact OpenRouter id beats a looser match at a higher-priority cloud.
    ["openai/gpt-oss-120b", "openrouter:openai/gpt-oss-120b"],
    ["anthropic/claude-3.7-sonnet", "openrouter:anthropic/claude-3.7-sonnet"],
    // Bedrock: region and vendor prefixes, -v1:0 suffix, bedrock/ route.
    [
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "bedrock:anthropic.claude-sonnet-4-5-20250929-v1:0",
    ],
    [
      "bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "bedrock:anthropic.claude-sonnet-4-5-20250929-v1:0",
    ],
    // A dated id prefers an entry with the same date (and cache prices) over an undated one.
    ["claude-3-5-sonnet-20241022", "bedrock:anthropic.claude-3-5-sonnet-20241022-v2:0"],
    // Vertex
    ["claude-sonnet-4-5@20250929", "vertex:claude-sonnet-4-5@20250929"],
    ["vertex_ai/claude-sonnet-4-5@20250929", "vertex:claude-sonnet-4-5@20250929"],
    // OpenAI / Azure
    ["gpt-5", "openai:gpt-5"],
    ["openai/gpt-5", "openai:gpt-5"],
    ["azure/gpt-5", "azure:gpt-5"],
    ["gpt-4o", "openai:gpt-4o"],
    ["gpt-4o-2024-05-13", "openai:gpt-4o-2024-05-13"],
    // Gemini API resource names and LiteLLM routes
    ["models/gemini-2.5-pro", "google:gemini-2.5-pro"],
    ["gemini/gemini-2.5-pro", "google:gemini-2.5-pro"],
    ["google/gemini-2.5-pro", "google:gemini-2.5-pro"],
    // Fireworks
    [
      "accounts/fireworks/models/llama-v3p1-70b-instruct",
      "fireworks:accounts/fireworks/models/llama-v3p1-70b-instruct",
    ],
    [
      "fireworks_ai/accounts/fireworks/models/deepseek-v3",
      "fireworks:accounts/fireworks/models/deepseek-v3",
    ],
    ["fireworks/deepseek-v3", "fireworks:accounts/fireworks/models/deepseek-v3"],
    // Other hosts
    [
      "together_ai/meta-llama/Llama-3.3-70B-Instruct-Turbo",
      "together:meta-llama/Llama-3.3-70B-Instruct-Turbo",
    ],
    ["groq/llama-3.3-70b-versatile", "groq:llama-3.3-70b-versatile"],
    ["deepseek-chat", "deepseek:deepseek-chat"],
    ["deepseek/deepseek-chat", "deepseek:deepseek-chat"],
  ])("%s → %s", (id, expected) => {
    expect(resolved(id)).toBe(expected);
  });

  it("returns null for unknown or empty ids", () => {
    expect(index.resolve("totally-unknown-model")).toBeNull();
    expect(index.resolve("   ")).toBeNull();
  });

  it("bills OpenRouter :free variants at $0", () => {
    const r = index.resolve("meta-llama/llama-3.3-70b-instruct:free")!;
    expect(r.free).toBe(true);
    expect(r.price.input).toBe(0);
    expect(r.price.output).toBe(0);
    expect(index.resolve("someone/unlisted-model:free")?.price.output).toBe(0);
  });

  it("reports whether the match was exact", () => {
    expect(index.resolve("gpt-5")?.exact).toBe(true);
    expect(index.resolve("openai/gpt-5")?.exact).toBe(false);
  });

  it("lets later entries replace earlier ones with the same provider and id", () => {
    const idx = createPriceIndex([entry("openai", "gpt-5", 1, 1), entry("openai", "GPT-5", 2, 2)]);
    expect(idx.size).toBe(1);
    expect(idx.resolve("gpt-5")?.price.input).toBe(2);
  });
});

/**
 * The redactor strips account parts from model ids before upload (`normalizeModel` in
 * packages/redact, docs/plans/BETA_READINESS_PLAN.md R7); the ids it leaves must still price.
 */
describe("redacted model ids", () => {
  it("resolve in the bundled price list", () => {
    const cases: [string, string, string][] = [
      // ft:<base>:<org>:<suffix>:<id> → ft:<base>
      ["ft:gpt-4o-mini-2024-07-18", "openai", "ft:gpt-4o-mini-2024-07-18"],
      // Bedrock ARN → its last path segment
      [
        "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        "bedrock",
        "claude-sonnet-4-5-20250929-v1:0",
      ],
      // projects/…/models/X → X
      ["gemini-2.5-pro", "google", "gemini-2.5-pro"],
      // accounts/<user>/models/X → X
      ["llama-v3p1-70b-instruct", "fireworks", "accounts/fireworks/models/llama-v3p1-70b-instruct"],
    ];
    for (const [id, provider, matched] of cases)
      expect(resolveModelPrice(id), id).toMatchObject({ provider, id: matched });
  });

  it("price a fine-tune that the raw id did not", () => {
    expect(resolveModelPrice("ft:gpt-4o-mini-2024-07-18:acme::abc123")).toBeNull();
    expect(resolveModelPrice("ft:gpt-4o-mini-2024-07-18")?.id).toBe("ft:gpt-4o-mini-2024-07-18");
  });
});
