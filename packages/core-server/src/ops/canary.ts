/**
 * Bucket canary (docs/plans/BETA_READINESS_PLAN.md I3): the worker writes a sentinel object at
 * startup, and the `ops.canary` schedule checks that the bucket answers and the sentinel can
 * still be read. A failure is logged at `fatal` and reported. It does not catch the window in
 * which a deleted bucket keeps serving (production's did for about two days); see I1.
 */
import type { Clock } from "../clock.js";
import { BlobNotFoundError, type BlobStore } from "../storage/blob-store.js";

export const CANARY_KEY = "ops/canary.json";

export class CanaryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CanaryError";
  }
}

/** Writes (or rewrites) the sentinel object. */
export async function writeCanarySentinel(blobs: BlobStore, clock: Clock): Promise<void> {
  await blobs.put(CANARY_KEY, JSON.stringify({ writtenAt: clock.now().toISOString() }), {
    contentType: "application/json",
  });
}

/** HeadBucket, then a read of the sentinel. Throws CanaryError naming what failed. */
export async function checkBucketCanary(blobs: BlobStore): Promise<{ ok: true }> {
  try {
    await blobs.ping();
  } catch (err) {
    throw new CanaryError("bucket canary: the bucket does not answer", { cause: err });
  }
  try {
    await blobs.getBytes(CANARY_KEY);
  } catch (err) {
    if (err instanceof BlobNotFoundError) {
      throw new CanaryError("bucket canary: the sentinel object is missing", { cause: err });
    }
    throw new CanaryError("bucket canary: reading the sentinel object failed", { cause: err });
  }
  return { ok: true };
}
