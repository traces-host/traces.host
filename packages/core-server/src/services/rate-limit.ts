import { eq } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import { rateLimits } from "../db/schema.js";
import { rateLimited } from "../errors.js";

export interface BucketSpec {
  /** Max tokens (burst size). */
  capacity: number;
  /** Tokens added per second. */
  refillPerSec: number;
}

export interface ConsumeResult {
  allowed: boolean;
  /** Tokens left after this call. */
  remaining: number;
  /** When not allowed: ms until enough tokens refill. */
  retryAfterMs: number;
}

export type RateLimitService = ReturnType<typeof createRateLimitService>;

/** Postgres token bucket. One row per key, updated under a row lock. */
export function createRateLimitService(ctx: Pick<ServiceContext, "db" | "clock">) {
  const { db, clock } = ctx;

  async function consume(key: string, cost: number, spec: BucketSpec): Promise<ConsumeResult> {
    if (cost <= 0) return { allowed: true, remaining: spec.capacity, retryAfterMs: 0 };
    const now = clock.now();
    return db.transaction(async (tx) => {
      // Create a full bucket on first use, then lock the row.
      await tx
        .insert(rateLimits)
        .values({ key, tokens: spec.capacity, updatedAt: now })
        .onConflictDoNothing();
      const [row] = await tx.select().from(rateLimits).where(eq(rateLimits.key, key)).for("update");
      const elapsedSec = Math.max(
        0,
        (now.getTime() - (row?.updatedAt.getTime() ?? now.getTime())) / 1000,
      );
      const available = Math.min(
        spec.capacity,
        (row?.tokens ?? spec.capacity) + elapsedSec * spec.refillPerSec,
      );
      if (available + 1e-9 >= cost) {
        const remaining = available - cost;
        await tx
          .update(rateLimits)
          .set({ tokens: remaining, updatedAt: now })
          .where(eq(rateLimits.key, key));
        return { allowed: true, remaining, retryAfterMs: 0 };
      }
      await tx
        .update(rateLimits)
        .set({ tokens: available, updatedAt: now })
        .where(eq(rateLimits.key, key));
      const retryAfterMs =
        spec.refillPerSec > 0
          ? Math.ceil(((cost - available) / spec.refillPerSec) * 1000)
          : Infinity;
      return { allowed: false, remaining: available, retryAfterMs };
    });
  }

  /** Like consume() but throws AppError("rate_limited") when the bucket is empty. */
  async function consumeOrThrow(key: string, cost: number, spec: BucketSpec): Promise<void> {
    const r = await consume(key, cost, spec);
    if (!r.allowed) throw rateLimited(r.retryAfterMs);
  }

  return { consume, consumeOrThrow };
}
