import type { BucketSpec, ConsumeResult } from "@traces-host/core-server";

interface Bucket {
  tokens: number;
  updatedMs: number;
}

/**
 * In-process token buckets for hot anonymous reads, where a Postgres write per request (the
 * shared limiter) would itself be the cost (docs/plans/BETA_READINESS_PLAN.md W2). Least recently
 * used keys are dropped past `maxKeys`, so memory stays bounded; a dropped key starts full again.
 * Per process only: each replica counts on its own.
 */
export class LocalTokenBuckets {
  readonly #buckets = new Map<string, Bucket>();

  constructor(
    private readonly maxKeys = 10_000,
    // Looked up on each call, so a faked Date (tests) reaches the shared instance too.
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  /**
   * Takes `cost` tokens. A cost above the capacity is capped at it, so a request that is bigger
   * than the whole allowance still goes through when the bucket is full (and empties it).
   */
  consume(key: string, cost: number, spec: BucketSpec): ConsumeResult {
    const now = this.nowMs();
    const prev = this.#buckets.get(key);
    // Re-inserting moves the key to the end of the map's order, which is the LRU order.
    this.#buckets.delete(key);
    const available = prev ? this.#refilled(prev, now, spec) : spec.capacity;
    const take = Math.min(Math.max(cost, 0), spec.capacity);
    const allowed = available + 1e-9 >= take;
    const remaining = allowed ? available - take : available;
    this.#buckets.set(key, { tokens: remaining, updatedMs: now });
    this.#evict();
    const retryAfterMs = allowed
      ? 0
      : spec.refillPerSec > 0
        ? Math.ceil(((take - available) / spec.refillPerSec) * 1000)
        : Infinity;
    return { allowed, remaining, retryAfterMs };
  }

  /**
   * Deducts `cost` tokens without refusing anything: the bucket may go into debt, down to
   * `-capacity`, and later `consume` calls wait until it refills. For costs only known once the
   * request has been let through (the size of what it sends).
   */
  charge(key: string, cost: number, spec: BucketSpec): void {
    if (cost <= 0) return;
    const now = this.nowMs();
    const prev = this.#buckets.get(key);
    this.#buckets.delete(key);
    const available = prev ? this.#refilled(prev, now, spec) : spec.capacity;
    this.#buckets.set(key, { tokens: Math.max(-spec.capacity, available - cost), updatedMs: now });
    this.#evict();
  }

  get size(): number {
    return this.#buckets.size;
  }

  clear(): void {
    this.#buckets.clear();
  }

  #refilled(b: Bucket, now: number, spec: BucketSpec): number {
    return Math.min(
      spec.capacity,
      b.tokens + (Math.max(0, now - b.updatedMs) / 1000) * spec.refillPerSec,
    );
  }

  #evict(): void {
    while (this.#buckets.size > this.maxKeys) {
      const oldest = this.#buckets.keys().next().value;
      if (oldest === undefined) break;
      this.#buckets.delete(oldest);
    }
  }
}
