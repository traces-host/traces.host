import { describe, expect, it } from "vitest";
import { type TokenPartKey, tokenBarSegments } from "@/components/trace/token-breakdown";

const PARTS = [
  { key: "inputTokens", color: "a", value: 100 },
  { key: "outputTokens", color: "b", value: 100 },
  { key: "cacheReadTokens", color: "c", value: 800 },
] as const;

const hide = (...keys: TokenPartKey[]) => new Set<TokenPartKey>(keys);

describe("tokenBarSegments", () => {
  it("sizes every part against the full sum when nothing is hidden", () => {
    expect(tokenBarSegments(PARTS, hide()).map((s) => [s.key, s.widthPct])).toEqual([
      ["inputTokens", 10],
      ["outputTokens", 10],
      ["cacheReadTokens", 80],
    ]);
  });

  it("drops hidden parts and rescales the rest to fill the bar", () => {
    expect(
      tokenBarSegments(PARTS, hide("cacheReadTokens")).map((s) => [s.key, s.widthPct]),
    ).toEqual([
      ["inputTokens", 50],
      ["outputTokens", 50],
    ]);
  });

  it("keeps tiny parts at a 1% minimum so they stay visible", () => {
    const parts = [
      { key: "inputTokens", color: "a", value: 1 },
      { key: "cacheReadTokens", color: "c", value: 1_000_000 },
    ] as const;
    expect(tokenBarSegments(parts, hide())[0]?.widthPct).toBe(1);
  });

  it("returns no segments when every part is hidden", () => {
    expect(tokenBarSegments(PARTS, hide("inputTokens", "outputTokens", "cacheReadTokens"))).toEqual(
      [],
    );
  });
});
