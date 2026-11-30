import {
  type AssistantMessage,
  type Message,
  type Subagent,
  sumUsage,
  type Trace,
  type Usage,
} from "@traces-host/format";
import { costOf, noTokens, type TokenCounts } from "./cost.js";
import { PRICES_DATA_VERSION } from "./data/prices.generated.js";
import { defaultPriceIndex, type PriceIndex } from "./resolve.js";

/**
 * Bump when the estimation rules or PRICE_OVERRIDES change, so the recompute job revisits
 * every stored trace. Regenerating the data file changes PRICES_DATA_VERSION by itself.
 */
export const PRICING_REVISION = 1;

/** Identifies the price list + rules an estimate was computed with (stored per trace). */
export const PRICING_VERSION = `${PRICES_DATA_VERSION}+r${PRICING_REVISION}`;

/** Placeholder for assistant messages that carry token counts but no model id. */
export const UNKNOWN_MODEL = "(unknown)";

const MAX_UNPRICED = 20;
const MAX_MODEL_CHARS = 200;

export interface CostEstimateResult {
  /** The trace with `estimated_cost_usd` set on assistant messages, subagents and the total. */
  trace: Trace;
  /**
   * Models whose tokens could not be priced, most frequent first. When non-empty, the total
   * covers only the priced messages.
   */
  unpricedModels: string[];
  pricingVersion: string;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function totalTokens(u: TokenCounts): number {
  return (
    (u.input_tokens ?? 0) +
    (u.output_tokens ?? 0) +
    (u.cache_read_tokens ?? 0) +
    (u.cache_write_tokens ?? 0)
  );
}

class Estimator {
  readonly unpriced = new Map<string, number>();
  constructor(private readonly index: PriceIndex) {}

  /** USD for one request, or null when it has no token counts or its model has no price. */
  price(model: string | null, tokens: TokenCounts): number | null {
    if (noTokens(tokens)) return null;
    if (totalTokens(tokens) === 0) return 0;
    const resolved = model?.trim() ? this.index.resolve(model) : null;
    if (!resolved) {
      const name = model?.trim().slice(0, MAX_MODEL_CHARS) || UNKNOWN_MODEL;
      this.unpriced.set(name, (this.unpriced.get(name) ?? 0) + 1);
      return null;
    }
    return costOf(tokens, resolved.price);
  }

  /**
   * Estimates one level (the trace, or a subagent): its assistant messages, nested subagents,
   * and any usage counted in `levelUsage` that no message carries (side calls, dropped empty
   * messages), which is priced with the level's most used model.
   */
  level(
    messages: Message[],
    subagents: Subagent[],
    levelUsage: Usage | null,
    models: string[],
  ): { messages: Message[]; subagents: Subagent[]; estimate: number | null } {
    let estimate: number | null = null;
    const add = (n: number | null) => {
      if (n !== null) estimate = (estimate ?? 0) + n;
    };

    const outMessages = messages.map((m) => {
      if (m.role !== "assistant" || !m.usage) return m;
      const est = this.price(m.model, m.usage);
      add(est);
      const usage: Usage = {
        ...m.usage,
        estimated_cost_usd: est === null ? null : round6(est),
      };
      return { ...m, usage } satisfies AssistantMessage;
    });

    const outSubagents = subagents.map((s) => {
      const r = this.level(s.messages, s.subagents, s.usage, s.models);
      add(r.estimate);
      return {
        ...s,
        messages: r.messages,
        subagents: r.subagents,
        usage: s.usage
          ? { ...s.usage, estimated_cost_usd: r.estimate === null ? null : round6(r.estimate) }
          : null,
      };
    });

    if (levelUsage) {
      // Same summation the parsers used to build levelUsage (subagent totals included).
      const counted = sumUsage(messages, subagents);
      const residual: TokenCounts = {
        input_tokens: residualOf(levelUsage.input_tokens, counted.input_tokens),
        output_tokens: residualOf(levelUsage.output_tokens, counted.output_tokens),
        cache_read_tokens: residualOf(levelUsage.cache_read_tokens, counted.cache_read_tokens),
        cache_write_tokens: residualOf(levelUsage.cache_write_tokens, counted.cache_write_tokens),
        reasoning_tokens: residualOf(levelUsage.reasoning_tokens, counted.reasoning_tokens),
      };
      if (totalTokens(residual) > 0) add(this.price(models[0] ?? null, residual));
    }

    return { messages: outMessages, subagents: outSubagents, estimate };
  }

  unpricedModels(): string[] {
    return [...this.unpriced.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, MAX_UNPRICED)
      .map(([m]) => m);
  }
}

function residualOf(total: number | null, counted: number | null): number | null {
  if (total === null) return null;
  return Math.max(0, total - (counted ?? 0));
}

/**
 * Sets `estimated_cost_usd` (USD, list prices, rounded to 1e-6) on every assistant message,
 * subagent and on the trace total. Does not modify `cost_usd` (what the agent reported).
 * Pure: the input trace is not mutated.
 */
export function applyCostEstimates(
  trace: Trace,
  index: PriceIndex = defaultPriceIndex(),
): CostEstimateResult {
  const est = new Estimator(index);
  const r = est.level(trace.messages, trace.subagents, trace.usage, trace.models);
  return {
    trace: {
      ...trace,
      messages: r.messages,
      subagents: r.subagents,
      usage: {
        ...trace.usage,
        estimated_cost_usd: r.estimate === null ? null : round6(r.estimate),
      },
    },
    unpricedModels: est.unpricedModels(),
    pricingVersion: PRICING_VERSION,
  };
}
