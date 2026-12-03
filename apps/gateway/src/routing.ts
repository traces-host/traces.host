/**
 * Route and key selection (docs/plans/AGENT_PLAN.md §4.3).
 *
 * - Reuse the session's pin while its route, provider and key are all still usable.
 * - Otherwise take the best (lowest `priority`) tier of usable routes, pick a provider by weight
 *   with a seed derived from the session key (so retries and replicas agree), and pick a key
 *   round-robin across sessions via the provider's database cursor.
 * - On failure: another key of the same provider first, then the next route.
 */
import { createHash } from "node:crypto";
import {
  type InferenceSnapshot,
  type KeyMeta,
  routeIsPriced,
  type schema,
} from "@traces-host/core-server";
import type { Pin } from "./caches.js";

export interface Target {
  route: schema.InferenceModelRouteRow;
  provider: schema.InferenceProviderRow;
  key: KeyMeta;
}

/**
 * Cooldown id for a whole route (`Cooldowns` holds key ids and these): set when the upstream says
 * the model doesn't exist there, so no key of that provider is tried for it meanwhile.
 */
export function routeCooldownKey(modelId: string, providerId: string): string {
  return `route:${modelId}:${providerId}`;
}

export interface PlannerDeps {
  snapshot: InferenceSnapshot;
  modelId: string;
  /** `x-tc-session` (empty: route without a pin, seed randomly). */
  sessionKey: string;
  pin: Pin | null;
  /** Whether a key id, or a `routeCooldownKey`, is cooling down. */
  isCoolingDown: (id: string) => boolean;
  nextRoundRobin: (providerId: string) => Promise<number>;
  random: () => number;
}

export interface AttemptPlanner {
  /** The next target to try, or null when nothing usable is left. */
  next(): Promise<Target | null>;
  /** Whether the first target came from the session's pin. */
  readonly usedPin: boolean;
}

/** Deterministic 32-bit seed for weighted provider choice. */
export function routeSeed(sessionKey: string, modelId: string): number {
  return createHash("sha256").update(`${sessionKey}\n${modelId}`).digest().readUInt32BE(0);
}

/** Weighted choice: walks cumulative weights with `seed mod total`. */
export function weightedPick<T extends { weight: number }>(items: T[], seed: number): T {
  const total = items.reduce((n, r) => n + Math.max(1, r.weight), 0);
  let x = seed % total;
  for (const item of items) {
    x -= Math.max(1, item.weight);
    if (x < 0) return item;
  }
  return items[items.length - 1]!;
}

export function createAttemptPlanner(d: PlannerDeps): AttemptPlanner {
  const tried = new Set<string>();
  const exhausted = new Set<string>();
  const seed = d.sessionKey
    ? routeSeed(d.sessionKey, d.modelId)
    : Math.floor(d.random() * 0x1_0000_0000);
  let current: Target | null = null;
  let first = true;
  let usedPin = false;

  const keyUsable = (k: KeyMeta) =>
    k.enabled && k.status === "active" && !tried.has(k.id) && !d.isCoolingDown(k.id);

  /** Usable, untried keys of a provider, sorted by id (the snapshot keeps them sorted). */
  const usableKeys = (providerId: string): KeyMeta[] =>
    (d.snapshot.keys.get(providerId) ?? []).filter(keyUsable);

  const model = d.snapshot.models.get(d.modelId);
  /** Enabled, priced for its provider's format (G16) and not benched. */
  const routeUsable = (r: schema.InferenceModelRouteRow): boolean => {
    const provider = d.snapshot.providers.get(r.providerId);
    return (
      r.enabled &&
      provider?.enabled === true &&
      model !== undefined &&
      routeIsPriced(model, provider) &&
      !d.isCoolingDown(routeCooldownKey(r.modelId, r.providerId))
    );
  };

  function fromPin(pin: Pin): Target | null {
    const route = (d.snapshot.routes.get(d.modelId) ?? []).find(
      (r) => r.providerId === pin.providerId,
    );
    if (!route || !routeUsable(route)) return null;
    const key = usableKeys(pin.providerId).find((k) => k.id === pin.keyId);
    if (!key) return null;
    return { route, provider: d.snapshot.providers.get(route.providerId)!, key };
  }

  /** The key after the failed one on the same provider (cyclic by id). */
  function sameProvider(prev: Target): Target | null {
    if (!routeUsable(prev.route)) return null;
    const keys = usableKeys(prev.provider.id);
    if (keys.length === 0) return null;
    const key = keys.find((k) => k.id > prev.key.id) ?? keys[0]!;
    return { ...prev, key };
  }

  async function fresh(): Promise<Target | null> {
    const candidates = (d.snapshot.routes.get(d.modelId) ?? []).filter(
      (r) => routeUsable(r) && !exhausted.has(r.providerId) && usableKeys(r.providerId).length > 0,
    );
    if (candidates.length === 0) return null;
    const best = Math.min(...candidates.map((r) => r.priority));
    const route = weightedPick(
      candidates.filter((r) => r.priority === best),
      seed,
    );
    const keys = usableKeys(route.providerId);
    const n = await d.nextRoundRobin(route.providerId);
    const key = keys[((n % keys.length) + keys.length) % keys.length]!;
    return { route, provider: d.snapshot.providers.get(route.providerId)!, key };
  }

  return {
    get usedPin() {
      return usedPin;
    },
    async next() {
      let t: Target | null = null;
      if (first) {
        first = false;
        if (d.pin) {
          t = fromPin(d.pin);
          usedPin = t !== null;
        }
      }
      if (!t && current) {
        t = sameProvider(current);
        if (!t) exhausted.add(current.provider.id);
      }
      if (!t) t = await fresh();
      if (t) {
        tried.add(t.key.id);
        current = t;
      }
      return t;
    },
  };
}
