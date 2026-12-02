/**
 * In-process token bucket per ingest key. It protects the tracker's database from a flood
 * (an error in a hot loop): excess events are counted and dropped, never queued. Sizes come
 * from ERRORS_INGEST_BURST and ERRORS_INGEST_RATE_PER_MIN.
 */
export class TokenBuckets {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  readonly #dropped = new Map<string, number>();

  constructor(
    private readonly capacity: number,
    private readonly refillPerMs: number,
  ) {}

  /** Takes one token for `key`; false (and counted as dropped) when the bucket is empty. */
  take(key: string, nowMs: number): boolean {
    const b = this.#buckets.get(key) ?? { tokens: this.capacity, at: nowMs };
    b.tokens = Math.min(this.capacity, b.tokens + Math.max(0, nowMs - b.at) * this.refillPerMs);
    b.at = nowMs;
    this.#buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return true;
    }
    this.#dropped.set(key, (this.#dropped.get(key) ?? 0) + 1);
    return false;
  }

  /** Events dropped per key since the process started. */
  dropped(): Record<string, number> {
    return Object.fromEntries(this.#dropped);
  }
}
