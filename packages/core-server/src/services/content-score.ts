import { QUALITY_SCORER_VERSION } from "@traces-host/quality";
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import { type TraceRow, type TraceStatusValue, traces, uploads } from "../db/schema.js";
import { JOB_NAMES } from "../queue/jobs.js";
import type { RankingService } from "../ranking/service.js";
import { readCanonical, requireAdmin, type Viewer, writeAudit } from "./shared.js";
import { contentEstimateColumns } from "./trace-content.js";

/** Statuses whose stored blob is current and may be re-scored. */
const ELIGIBLE: TraceStatusValue[] = ["draft", "published", "quarantined"];
const DEFAULT_BATCH = 100;
const MAX_BATCH = 1000;

export interface RescoreResult {
  scanned: number;
  /** Estimate recomputed and quality/top/hot refreshed. */
  rescored: number;
  /** The trace changed concurrently or has an upload in processing (which scores it). */
  skipped: number;
  /** Unreadable or invalid blob; left stale and retried on the next run. */
  failed: number;
  /** Pass as `afterId` to continue; null when this batch reached the end. */
  nextCursor: string | null;
  scorerVersion: string;
}

export type ContentScoreService = ReturnType<typeof createContentScoreService>;

/**
 * Recomputes the content-based quality estimate of stored traces whose `content_scorer_version`
 * differs from QUALITY_SCORER_VERSION (backfill after the column was added, or after a scorer
 * change). The estimate lives in columns only, so no revision is written and exports stay valid.
 * Idempotent: re-running only touches stale traces.
 */
export function createContentScoreService(ctx: ServiceContext, deps: { ranking: RankingService }) {
  const { db, clock } = ctx;
  const log = ctx.logger;

  async function rescoreOne(t: TraceRow): Promise<"rescored" | "skipped"> {
    const stored = await readCanonical(ctx, t);
    const columns = contentEstimateColumns(stored, (err) =>
      log?.warn({ err, traceId: t.id }, "quality: content scoring failed"),
    );
    return db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ revision: traces.revision, status: traces.status })
        .from(traces)
        .where(eq(traces.id, t.id))
        .for("update");
      if (!locked || locked.revision !== t.revision || !ELIGIBLE.includes(locked.status))
        return "skipped";
      // A re-upload being processed scores its own content; don't race it with stale content.
      const [inflight] = await tx
        .select({ id: uploads.id })
        .from(uploads)
        .where(and(eq(uploads.traceId, t.id), eq(uploads.status, "processing")))
        .limit(1);
      if (inflight) return "skipped";
      await tx.update(traces).set(columns).where(eq(traces.id, t.id));
      await deps.ranking.syncTraceStanding(tx, t.id, "trace_status");
      return "rescored";
    });
  }

  /** Re-scores one batch of stale traces, in id order after `afterId`. */
  async function rescoreStale(
    opts: { afterId?: string | null; limit?: number } = {},
  ): Promise<RescoreResult> {
    const limit = Math.min(MAX_BATCH, Math.max(1, Math.floor(opts.limit ?? DEFAULT_BATCH)));
    const conds = [
      inArray(traces.status, ELIGIBLE),
      isNotNull(traces.blobKey),
      or(
        isNull(traces.contentScorerVersion),
        ne(traces.contentScorerVersion, QUALITY_SCORER_VERSION),
      ),
    ];
    if (opts.afterId) conds.push(gt(traces.id, opts.afterId));
    const rows = await db
      .select()
      .from(traces)
      .where(and(...conds))
      .orderBy(asc(traces.id))
      .limit(limit);

    const result: RescoreResult = {
      scanned: rows.length,
      rescored: 0,
      skipped: 0,
      failed: 0,
      nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null,
      scorerVersion: QUALITY_SCORER_VERSION,
    };
    for (const t of rows) {
      try {
        result[await rescoreOne(t)]++;
      } catch (err) {
        result.failed++;
        log?.warn({ err, traceId: t.id }, "quality: could not re-score trace");
      }
    }
    if (result.scanned > 0) log?.info({ ...result }, "quality: re-scored stale estimates");
    return result;
  }

  /** Admin: queues a re-score from the start (audited). The worker also runs it daily. */
  async function requestRescore(viewer: Viewer): Promise<{ jobId: string | null }> {
    const admin = requireAdmin(viewer);
    const jobId = await ctx.queue.send(
      JOB_NAMES.qualityRescore,
      {},
      { singletonKey: "quality:start" },
    );
    await writeAudit(
      db,
      {
        actorId: admin.userId,
        action: "quality.rescore",
        targetType: "system",
        targetId: "quality",
        details: { scorerVersion: QUALITY_SCORER_VERSION, jobId },
      },
      clock.now(),
    );
    return { jobId };
  }

  return { rescoreStale, requestRescore };
}
