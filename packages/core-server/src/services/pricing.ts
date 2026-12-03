import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { applyCostEstimates, PRICING_VERSION } from "@traces-host/pricing";
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import {
  type TraceRow,
  type TraceStatusValue,
  traceRevisions,
  traces,
  uploads,
} from "../db/schema.js";
import { JOB_NAMES } from "../queue/jobs.js";
import { blobKeys } from "../storage/blob-store.js";
import { gzipJson, sha256Hex } from "../util/gzip.js";
import { discardBlobs } from "./blob-outbox.js";
import { nextRevisionNumber } from "./revisions.js";
import { readCanonical, requireAdmin, type Viewer, writeAudit } from "./shared.js";

/** Statuses whose stored blob is current and may be re-estimated. */
const ELIGIBLE: TraceStatusValue[] = ["draft", "published", "quarantined"];
const DEFAULT_BATCH = 100;
const MAX_BATCH = 1000;

export interface RecomputeResult {
  scanned: number;
  /** Estimates changed: a new revision (source "pricing") was written. */
  rewritten: number;
  /** Estimates unchanged: only the pricing version (and cost columns) were stamped. */
  stamped: number;
  /** The trace changed concurrently or has an upload in processing (which re-estimates it). */
  skipped: number;
  /** Unreadable or invalid blob; left stale and retried on the next run. */
  failed: number;
  /** Pass as `afterId` to continue; null when this batch reached the end. */
  nextCursor: string | null;
  pricingVersion: string;
}

type Outcome = "rewritten" | "stamped" | "skipped";

export type PricingService = ReturnType<typeof createPricingService>;

/**
 * Re-estimates stored traces whose `pricing_version` differs from the bundled PRICING_VERSION
 * (after a price-list refresh or a rule change). Idempotent: re-running only touches stale traces.
 * Pricing-only revisions do not invalidate exports (no content or safety change), and the old
 * revision blob is left to the hourly cleanup so in-flight downloads and export builds still work.
 */
export function createPricingService(ctx: ServiceContext) {
  const { db, clock } = ctx;
  const log = ctx.logger;

  function costColumns(r: ReturnType<typeof applyCostEstimates>) {
    return {
      estimatedCostUsd: r.trace.usage.estimated_cost_usd,
      costUnpricedModels: r.unpricedModels,
      pricingVersion: r.pricingVersion,
    };
  }

  async function recomputeOne(t: TraceRow): Promise<Outcome> {
    const stored = await readCanonical(ctx, t);
    const priced = applyCostEstimates(stored);
    const columns = costColumns(priced);

    if (isDeepStrictEqual(priced.trace, stored)) {
      const updated = await db
        .update(traces)
        .set(columns)
        .where(and(eq(traces.id, t.id), eq(traces.revision, t.revision)))
        .returning({ id: traces.id });
      return updated.length > 0 ? "stamped" : "skipped";
    }

    // Numbered above a pending revision too; that one is re-estimated here once it is published.
    const revision = await nextRevisionNumber(db, t);
    const { gz, json, jsonBytes } = gzipJson(priced.trace);
    // Unique key: an upload or edit racing for the same revision number never overwrites or
    // deletes this blob (and vice versa).
    const blobKey = blobKeys.traceRevision(t.id, revision, `pricing-${randomUUID().slice(0, 8)}`);
    await ctx.blobs.put(blobKey, gz, { contentType: "application/gzip" });
    const now = clock.now();
    let written = false;
    try {
      written = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({
            revision: traces.revision,
            pendingRevision: traces.pendingRevision,
            status: traces.status,
          })
          .from(traces)
          .where(eq(traces.id, t.id))
          .for("update");
        if (
          !locked ||
          locked.revision !== t.revision ||
          locked.pendingRevision !== t.pendingRevision ||
          !ELIGIBLE.includes(locked.status)
        )
          return false;
        // A re-upload being processed will estimate with current prices itself; bumping the
        // revision under it would make processing discard that upload.
        const [inflight] = await tx
          .select({ id: uploads.id })
          .from(uploads)
          .where(and(eq(uploads.traceId, t.id), eq(uploads.status, "processing")))
          .limit(1);
        if (inflight) return false;
        const contentSha256 = sha256Hex(json);
        await tx
          .update(traces)
          .set({
            ...columns,
            revision,
            blobKey,
            contentSha256,
            sizeBytes: jsonBytes,
            compressedBytes: gz.length,
          })
          .where(eq(traces.id, t.id));
        // Only the live revision is replaced; a pending one stays pending.
        await tx
          .update(traceRevisions)
          .set({ supersededAt: now })
          .where(
            and(
              eq(traceRevisions.traceId, t.id),
              eq(traceRevisions.revision, t.revision),
              isNull(traceRevisions.supersededAt),
            ),
          );
        await tx.insert(traceRevisions).values({
          traceId: t.id,
          revision,
          blobKey,
          contentSha256,
          sizeBytes: jsonBytes,
          source: "pricing",
          createdAt: now,
        });
        return true;
      });
    } finally {
      if (!written) await discardBlobs(ctx, [blobKey], "write_discarded");
    }
    return written ? "rewritten" : "skipped";
  }

  /** Re-estimates one batch of stale traces, in id order after `afterId`. */
  async function recomputeStale(
    opts: { afterId?: string | null; limit?: number } = {},
  ): Promise<RecomputeResult> {
    const limit = Math.min(MAX_BATCH, Math.max(1, Math.floor(opts.limit ?? DEFAULT_BATCH)));
    const conds = [
      inArray(traces.status, ELIGIBLE),
      isNotNull(traces.blobKey),
      or(isNull(traces.pricingVersion), ne(traces.pricingVersion, PRICING_VERSION)),
    ];
    if (opts.afterId) conds.push(gt(traces.id, opts.afterId));
    const rows = await db
      .select()
      .from(traces)
      .where(and(...conds))
      .orderBy(asc(traces.id))
      .limit(limit);

    const result: RecomputeResult = {
      scanned: rows.length,
      rewritten: 0,
      stamped: 0,
      skipped: 0,
      failed: 0,
      nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null,
      pricingVersion: PRICING_VERSION,
    };
    for (const t of rows) {
      try {
        result[await recomputeOne(t)]++;
      } catch (err) {
        result.failed++;
        log?.warn({ err, traceId: t.id }, "pricing: could not re-estimate trace");
      }
    }
    if (result.scanned > 0) log?.info({ ...result }, "pricing: recomputed stale estimates");
    return result;
  }

  /** Admin: queues a recompute from the start (audited). The worker also runs it daily. */
  async function requestRecompute(viewer: Viewer): Promise<{ jobId: string | null }> {
    const admin = requireAdmin(viewer);
    const jobId = await ctx.queue.send(
      JOB_NAMES.pricingRecompute,
      {},
      { singletonKey: "pricing:start" },
    );
    await writeAudit(
      db,
      {
        actorId: admin.userId,
        action: "pricing.recompute",
        targetType: "system",
        targetId: "pricing",
        details: { pricingVersion: PRICING_VERSION, jobId },
      },
      clock.now(),
    );
    return { jobId };
  }

  return { recomputeStale, requestRecompute };
}
