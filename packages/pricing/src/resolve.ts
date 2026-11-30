import { PRICE_ROWS } from "./data/prices.generated.js";
import { modelKeys, STAGE } from "./normalize.js";
import { PRICE_OVERRIDES } from "./overrides.js";
import { PROVIDER_PRIORITY, providerRank } from "./providers.js";
import { type Price, type PriceEntry, rowToEntry } from "./types.js";

export interface ResolvedPrice {
  price: Price;
  /** Provider whose price was used. */
  provider: string;
  /** The listed model id that matched. */
  id: string;
  /** True when the query matched the listed id exactly (case-insensitive). */
  exact: boolean;
  /** OpenRouter `:free` variant: billed at $0. */
  free: boolean;
}

export interface PriceIndex {
  /** Looks up a model id in any supported spelling; null when no listed model matches. */
  resolve(modelId: string): ResolvedPrice | null;
  readonly size: number;
}

const ZERO: Price = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: null,
  tiers: [],
};

/** Builds an index over price entries. Later entries replace earlier ones with the same provider + id. */
export function createPriceIndex(entries: Iterable<PriceEntry>): PriceIndex {
  const byId = new Map<string, PriceEntry>();
  for (const e of entries) byId.set(`${e.provider}\u0000${e.id.toLowerCase()}`, e);

  const byKey = new Map<string, { entry: PriceEntry; stage: number }[]>();
  for (const entry of byId.values()) {
    for (const { key, stage } of modelKeys(entry.id).keys) {
      const list = byKey.get(key);
      if (list) list.push({ entry, stage });
      else byKey.set(key, [{ entry, stage }]);
    }
  }

  const cache = new Map<string, ResolvedPrice | null>();

  function lookup(modelId: string): ResolvedPrice | null {
    const q = modelKeys(modelId);
    let best: { entry: PriceEntry; rank: Rank } | null = null;
    for (const { key, stage: qStage } of q.keys) {
      for (const { entry, stage } of byKey.get(key) ?? []) {
        const rank = rankOf(entry, q.hint, qStage, stage);
        if (!best || compareRank(rank, best.rank) < 0) best = { entry, rank };
      }
    }
    if (!best) {
      return q.free
        ? { price: ZERO, provider: "openrouter", id: modelId, exact: false, free: true }
        : null;
    }
    const { entry } = best;
    return {
      price: q.free ? ZERO : entry,
      provider: entry.provider,
      id: entry.id,
      exact: best.rank[3] === 0,
      free: q.free,
    };
  }

  return {
    size: byId.size,
    resolve(modelId: string) {
      const k = modelId.trim().toLowerCase();
      if (!k) return null;
      if (cache.has(k)) return cache.get(k)!;
      const r = lookup(k);
      cache.set(k, r);
      return r;
    },
  };
}

/**
 * Lower sorts first. In order of importance:
 *   0. the provider the id itself names (route prefix, Bedrock/Vertex/Fireworks shape);
 *   1. known providers (PROVIDER_PRIORITY) over long-tail aggregators and resellers;
 *   2. matches that kept the release date over ones that had to drop it (a different snapshot);
 *   3. exact id matches (e.g. an OpenRouter-style `vendor/model` id listed by OpenRouter);
 *   4. entries that list a cache-read price (otherwise cache reads fall back to the input price);
 *   5. provider priority; 6. how loose the match was; then provider and id for determinism.
 */
type Rank = [number, number, number, number, number, number, number, string, string];

function rankOf(entry: PriceEntry, hint: string | null, qStage: number, iStage: number): Rank {
  const priority = providerRank(entry.provider);
  const looseness = qStage + iStage;
  return [
    hint && entry.provider === hint ? 0 : 1,
    priority < PROVIDER_PRIORITY.length ? 0 : 1,
    qStage === STAGE.date || iStage === STAGE.date ? 1 : 0,
    looseness === 0 ? 0 : 1,
    entry.cacheRead === null ? 1 : 0,
    priority,
    looseness,
    entry.provider,
    entry.id,
  ];
}

function compareRank(a: Rank, b: Rank): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

let defaultIndex: PriceIndex | null = null;

/** The bundled price list (generated data + overrides), built on first use. */
export function defaultPriceIndex(): PriceIndex {
  defaultIndex ??= createPriceIndex(
    (function* () {
      for (const r of PRICE_ROWS) yield rowToEntry(r);
      yield* PRICE_OVERRIDES;
    })(),
  );
  return defaultIndex;
}

/** Resolves a model id against the bundled price list. */
export function resolveModelPrice(modelId: string): ResolvedPrice | null {
  return defaultPriceIndex().resolve(modelId);
}
