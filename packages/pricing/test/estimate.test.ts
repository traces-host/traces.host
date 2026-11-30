import {
  type AssistantMessage,
  buildTrace,
  emptyUsage,
  type Message,
  type Subagent,
  type Trace,
  type Usage,
} from "@traces-host/format";
import { describe, expect, it } from "vitest";
import {
  applyCostEstimates,
  createPriceIndex,
  PRICING_VERSION,
  type PriceEntry,
  UNKNOWN_MODEL,
} from "../src/index.js";

const p = (provider: string, id: string, input: number, output: number): PriceEntry => ({
  provider,
  id,
  input,
  output,
  cacheRead: input / 10,
  cacheWrite: input * 1.25,
  reasoning: null,
  tiers: [],
});

const index = createPriceIndex([
  p("anthropic", "claude-sonnet-4-5", 3, 15),
  p("anthropic", "claude-haiku-4-5", 1, 5),
]);

const usage = (input: number | null, output: number | null, extra: Partial<Usage> = {}): Usage => ({
  ...emptyUsage(),
  input_tokens: input,
  output_tokens: output,
  ...extra,
});

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (model: string | null, u: Usage | null): AssistantMessage => ({
  role: "assistant",
  model,
  usage: u,
  content: [{ type: "text", text: "ok" }],
});

function trace(messages: Message[], subagents: Subagent[] = [], usageOverride?: Usage): Trace {
  return buildTrace({
    agent: "claude-code",
    agentVersion: null,
    parserVersion: "test",
    messages,
    subagents,
    usageOverride: usageOverride ?? null,
  });
}

const assistants = (t: Trace) =>
  t.messages.filter((m): m is AssistantMessage => m.role === "assistant");

describe("applyCostEstimates", () => {
  it("estimates every assistant message and sums them into the trace total", () => {
    const t = trace([
      user("hi"),
      assistant("claude-sonnet-4-5", usage(1_000, 100, { cache_read_tokens: 10_000 })),
      assistant("claude-haiku-4-5-20251001", usage(2_000, 200)),
    ]);
    const r = applyCostEstimates(t, index);
    const [a, b] = assistants(r.trace);
    // 1000×3 + 10000×0.3 + 100×15 = 7500 per 1M
    expect(a!.usage!.estimated_cost_usd).toBe(0.0075);
    // 2000×1 + 200×5 = 3000 per 1M (dated id resolves to the undated entry)
    expect(b!.usage!.estimated_cost_usd).toBe(0.003);
    expect(r.trace.usage.estimated_cost_usd).toBe(0.0105);
    expect(r.unpricedModels).toEqual([]);
    expect(r.pricingVersion).toBe(PRICING_VERSION);
  });

  it("keeps the reported cost untouched and does not mutate the input", () => {
    const t = trace([user("hi"), assistant("claude-sonnet-4-5", usage(1_000, 0, { cost_usd: 9 }))]);
    const before = structuredClone(t);
    const r = applyCostEstimates(t, index);
    expect(t).toEqual(before);
    expect(assistants(r.trace)[0]!.usage!.cost_usd).toBe(9);
    expect(r.trace.usage.cost_usd).toBe(9);
    expect(r.trace.usage.estimated_cost_usd).toBe(0.003);
  });

  it("returns a partial total and lists models it could not price, most frequent first", () => {
    const t = trace([
      user("hi"),
      assistant("claude-sonnet-4-5", usage(1_000_000, 0)),
      assistant("mystery-model", usage(10, 10)),
      assistant("other-mystery", usage(10, 10)),
      assistant("mystery-model", usage(10, 10)),
      assistant(null, usage(10, 10)),
    ]);
    const r = applyCostEstimates(t, index);
    expect(r.trace.usage.estimated_cost_usd).toBe(3);
    expect(r.unpricedModels).toEqual(["mystery-model", UNKNOWN_MODEL, "other-mystery"]);
    expect(assistants(r.trace)[1]!.usage!.estimated_cost_usd).toBeNull();
  });

  it("is null when nothing could be priced", () => {
    const r = applyCostEstimates(trace([user("hi"), assistant("mystery", usage(5, 5))]), index);
    expect(r.trace.usage.estimated_cost_usd).toBeNull();
    expect(r.unpricedModels).toEqual(["mystery"]);
  });

  it("leaves messages without token counts alone (not counted as unpriced)", () => {
    const t = trace([user("hi"), assistant("mystery", usage(null, null)), assistant("x", null)]);
    const r = applyCostEstimates(t, index);
    expect(assistants(r.trace)[0]!.usage!.estimated_cost_usd).toBeNull();
    expect(assistants(r.trace)[1]!.usage).toBeNull();
    expect(r.trace.usage.estimated_cost_usd).toBeNull();
    expect(r.unpricedModels).toEqual([]);
  });

  it("estimates zero-token messages as $0 even for unknown models", () => {
    const r = applyCostEstimates(trace([user("hi"), assistant("mystery", usage(0, 0))]), index);
    expect(r.trace.usage.estimated_cost_usd).toBe(0);
    expect(r.unpricedModels).toEqual([]);
  });

  it("includes subagents, setting their own totals", () => {
    const sub: Subagent = {
      id: "s1",
      parent_tool_call_id: null,
      agent_type: "explore",
      models: ["claude-haiku-4-5"],
      usage: usage(1_000, 0),
      messages: [user("look"), assistant("claude-haiku-4-5", usage(1_000, 0))],
      subagents: [],
    };
    const r = applyCostEstimates(
      trace([user("hi"), assistant("claude-sonnet-4-5", usage(1_000, 0))], [sub]),
      index,
    );
    expect(r.trace.subagents[0]!.usage!.estimated_cost_usd).toBe(0.001);
    expect(r.trace.usage.estimated_cost_usd).toBe(0.004);
  });

  it("prices usage that no message carries with the most used model", () => {
    // e.g. Claude Code side calls / dropped empty messages are only in the session totals.
    const t = trace(
      [user("hi"), assistant("claude-sonnet-4-5", usage(1_000, 0))],
      [],
      usage(3_000, 1_000),
    );
    const r = applyCostEstimates(t, index);
    // messages: 1000×3; residual: 2000×3 + 1000×15
    expect(r.trace.usage.estimated_cost_usd).toBe(0.024);
  });

  it("does not double count when the reported total equals the per-message sum", () => {
    const t = trace([user("hi"), assistant("claude-sonnet-4-5", usage(1_000, 0))]);
    expect(applyCostEstimates(t, index).trace.usage.estimated_cost_usd).toBe(0.003);
  });

  it("rounds stored estimates to 1e-6", () => {
    const r = applyCostEstimates(
      trace([user("hi"), assistant("claude-sonnet-4-5", usage(1, 1))]),
      index,
    );
    expect(r.trace.usage.estimated_cost_usd).toBe(0.000018);
  });

  it("is idempotent", () => {
    const t = trace([user("hi"), assistant("claude-sonnet-4-5", usage(1_000, 50))]);
    const once = applyCostEstimates(t, index).trace;
    expect(applyCostEstimates(once, index).trace).toEqual(once);
  });

  it("uses the bundled price list by default", () => {
    const t = trace([user("hi"), assistant("claude-sonnet-4-5-20250929", usage(1_000_000, 0))]);
    expect(applyCostEstimates(t).trace.usage.estimated_cost_usd).toBeGreaterThan(0);
  });
});
