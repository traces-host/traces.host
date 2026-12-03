import { and, eq, inArray, isNotNull, isNull, lt, notExists, or, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import {
  cliDeviceRequests,
  exportsTable,
  rateLimits,
  reports,
  traces,
  uploads,
} from "../db/schema.js";
import { BLOB_DELETE_DRAIN_LIMIT, drainBlobDeletes } from "./blob-outbox.js";
import { runCreditCleanup } from "./credit.js";
import { DEVICE_FLOW } from "./device.js";
import { createInferenceRuntimeService } from "./inference.js";
import type { ProcessingService } from "./processing.js";
import { purgeRemovedTraceContent } from "./removed-content.js";
import { sqlNow } from "./shared.js";

export interface CleanupReport {
  expiredExports: number;
  expiredUploads: number;
  /** Uploads stuck in `processing` past the orphan window, marked failed. */
  stuckUploads: number;
  orphanIncomingBlobs: number;
  abandonedTraces: number;
  supersededRevisions: number;
  staleRateLimits: number;
  deviceRequests: number;
  purgedRemovedTraces: number;
  /** Queued blob deletions that succeeded on retry (docs/plans/BETA_READINESS_PLAN.md §C4). */
  blobDeletesRetried: number;
  /** Queued blob deletions that failed again (retried later with backoff). */
  blobDeletesFailed: number;
  inferenceUsageRows: number;
  inferenceAffinityRows: number;
  /** Lots that expired with credit left (an `expire` event each). */
  creditLotsExpired: number;
  /** Debts cleared after 15 unchanged days (a `debt_forgiven` event each). */
  creditDebtsForgiven: number;
  /** `inference_session_totals` rows idle for 180 days. */
  inferenceSessionTotalsRows: number;
  /** Steps that threw (logged); the others still ran. */
  failedSteps: string[];
  /** Anonymous reports whose contact address (and IP hash) was deleted. */
  anonymousReportContacts: number;
}

/** Usage ledger retention and idle sticky-route retention (docs/plans/AGENT_PLAN.md §2, §4.3). */
export const INFERENCE_RETENTION = { usageDays: 90, affinityDays: 7 } as const;

export type CleanupService = ReturnType<typeof createCleanupService>;

/**
 * Hourly cleanup. The Railway bucket has no lifecycle rules, so expired exports, orphaned
 * `incoming/` uploads and superseded revision blobs must be deleted explicitly.
 *
 * Every step runs on its own: one that throws is logged and recorded in `failedSteps`, and the
 * rest still run (a bucket outage must not stop credit expiry). The job itself never throws.
 */
export function createCleanupService(ctx: ServiceContext, deps: { processing: ProcessingService }) {
  const { db, clock, config } = ctx;

  async function run(): Promise<CleanupReport> {
    const now = clock.now();
    const report: CleanupReport = {
      expiredExports: 0,
      expiredUploads: 0,
      stuckUploads: 0,
      orphanIncomingBlobs: 0,
      abandonedTraces: 0,
      supersededRevisions: 0,
      staleRateLimits: 0,
      deviceRequests: 0,
      purgedRemovedTraces: 0,
      blobDeletesRetried: 0,
      blobDeletesFailed: 0,
      inferenceUsageRows: 0,
      inferenceAffinityRows: 0,
      creditLotsExpired: 0,
      creditDebtsForgiven: 0,
      inferenceSessionTotalsRows: 0,
      failedSteps: [],
      anonymousReportContacts: 0,
    };

    async function step(name: string, fn: () => Promise<void>): Promise<void> {
      try {
        await fn();
      } catch (err) {
        report.failedSteps.push(name);
        ctx.logger?.error({ err, step: name }, "cleanup step failed");
      }
    }

    // 1. Exports past their expiry (ready ones, plus invalidated ones whose blob may remain).
    // `blobKey` is cleared only for zips the bucket confirmed gone; the rest are retried next run.
    await step("expired-exports", async () => {
      const expired = await db
        .update(exportsTable)
        .set({ status: "expired" })
        .where(and(eq(exportsTable.status, "ready"), lt(exportsTable.expiresAt, now)))
        .returning({ id: exportsTable.id, blobKey: exportsTable.blobKey });
      report.expiredExports = expired.length;
      const leftovers = await db
        .select({ id: exportsTable.id, blobKey: exportsTable.blobKey })
        .from(exportsTable)
        .where(
          and(inArray(exportsTable.status, ["expired", "failed"]), isNotNull(exportsTable.blobKey)),
        );
      const withBlob = [...expired, ...leftovers].flatMap((e) =>
        e.blobKey ? [{ id: e.id, blobKey: e.blobKey }] : [],
      );
      if (withBlob.length === 0) return;
      const { failed } = await ctx.blobs.deleteManyBestEffort(withBlob.map((e) => e.blobKey));
      const failedKeys = new Set(failed.map((f) => f.key));
      const deleted = withBlob.filter((e) => !failedKeys.has(e.blobKey)).map((e) => e.id);
      if (deleted.length > 0)
        await db
          .update(exportsTable)
          .set({ blobKey: null })
          .where(inArray(exportsTable.id, [...new Set(deleted)]));
      if (failed.length > 0)
        ctx.logger?.warn(
          { failed: failed.length, first: failed[0] },
          "expired export deletion failed; retrying next run",
        );
    });

    // 2. Upload sessions never completed (or failed/superseded) older than the orphan window.
    // Uploads stuck in processing that long lost their job; fail them first (deletes the file).
    const cutoff = new Date(now.getTime() - config.limits.incomingOrphanHours * 3_600_000);
    await step("stuck-uploads", async () => {
      report.stuckUploads = await deps.processing.failStuckUploads(cutoff);
    });
    await step("stale-uploads", async () => {
      const staleUploads = await db
        .update(uploads)
        .set({
          status: "expired",
          error: sql`coalesce(${uploads.error}, 'Upload never completed')`,
        })
        .where(and(inArray(uploads.status, ["pending", "failed"]), lt(uploads.createdAt, cutoff)))
        .returning({ id: uploads.id, blobKey: uploads.blobKey });
      report.expiredUploads = staleUploads.length;
      // A file that fails to delete is no longer a live upload, so step 3 retries it next run.
      if (staleUploads.length > 0)
        await ctx.blobs.deleteManyBestEffort(staleUploads.map((u) => u.blobKey));
      // Terminal upload rows are only useful for debugging; keep 30 days.
      await db
        .delete(uploads)
        .where(
          and(
            inArray(uploads.status, ["processed", "failed", "expired"]),
            lt(uploads.createdAt, new Date(now.getTime() - 30 * 86_400_000)),
          ),
        );
    });

    // 3. Objects under incoming/ with no live upload session (superseded uploads, PUTs after expiry).
    await step("orphan-incoming", async () => {
      const incoming = await ctx.blobs.list("incoming/");
      const old = incoming.filter((b) => !b.lastModified || b.lastModified < cutoff);
      if (old.length === 0) return;
      const ids = old.map((b) => b.key.replace(/^incoming\//, "").replace(/\.json\.gz$/, ""));
      const live = await db
        .select({ id: uploads.id })
        .from(uploads)
        .where(and(inArray(uploads.id, ids), inArray(uploads.status, ["pending", "processing"])));
      const liveSet = new Set(live.map((l) => l.id));
      const orphans = old.filter((_, i) => !liveSet.has(ids[i]!)).map((b) => b.key);
      if (orphans.length === 0) return;
      const { failed } = await ctx.blobs.deleteManyBestEffort(orphans);
      report.orphanIncomingBlobs = orphans.length - failed.length;
    });

    // 4. Placeholder traces whose first upload never completed.
    await step("abandoned-traces", async () => {
      const abandoned = await db
        .delete(traces)
        .where(
          and(
            eq(traces.status, "uploading"),
            eq(traces.revision, 0),
            lt(traces.createdAt, cutoff),
            notExists(
              db
                .select({ one: sql`1` })
                .from(uploads)
                .where(
                  and(
                    eq(uploads.traceId, traces.id),
                    inArray(uploads.status, ["pending", "processing"]),
                  ),
                ),
            ),
          ),
        )
        .returning({ id: traces.id });
      report.abandonedTraces = abandoned.length;
    });

    // 5. Blobs of superseded revisions.
    await step("superseded-revisions", async () => {
      report.supersededRevisions = await deps.processing.purgeSupersededBlobs();
    });

    // 6. Rate-limit rows idle for a week (a fresh bucket is full anyway).
    await step("rate-limits", async () => {
      const rl = await db
        .delete(rateLimits)
        .where(lt(rateLimits.updatedAt, new Date(now.getTime() - 7 * 86_400_000)))
        .returning({ key: rateLimits.key });
      report.staleRateLimits = rl.length;
    });

    // 7. Fallback device-flow requests past their retention window (codes become reusable).
    await step("device-requests", async () => {
      const dev = await db
        .delete(cliDeviceRequests)
        .where(
          lt(
            cliDeviceRequests.createdAt,
            new Date(now.getTime() - DEVICE_FLOW.retainHours * 3_600_000),
          ),
        )
        .returning({ id: cliDeviceRequests.id });
      report.deviceRequests = dev.length;
    });

    // 8. Content of moderator-removed traces past the retention period (unless on legal hold).
    await step("removed-content", async () => {
      const removedCutoff = new Date(
        now.getTime() - config.limits.removedContentRetentionDays * 86_400_000,
      );
      const due = await db
        .select({ id: traces.id })
        .from(traces)
        .where(
          and(
            eq(traces.status, "removed"),
            isNull(traces.legalHoldAt),
            isNull(traces.contentPurgedAt),
            lt(sql`coalesce(${traces.removedAt}, ${traces.updatedAt})`, sqlNow(removedCutoff)),
          ),
        )
        .limit(500);
      for (const { id } of due) {
        if (await purgeRemovedTraceContent(ctx, id, now)) report.purgedRemovedTraces++;
      }
    });

    // 9. Blob deletions that failed (or never ran) after the change that owed them (§C4).
    await step("blob-delete-outbox", async () => {
      const drained = await drainBlobDeletes(ctx, BLOB_DELETE_DRAIN_LIMIT);
      report.blobDeletesRetried = drained.deleted;
      report.blobDeletesFailed = drained.failed;
    });

    // 10. Inference usage metadata (90 days) and idle sticky routes (7 days).
    await step("inference-retention", async () => {
      const pruned = await createInferenceRuntimeService(ctx).prune({
        usageBefore: new Date(now.getTime() - INFERENCE_RETENTION.usageDays * 86_400_000),
        affinityBefore: new Date(now.getTime() - INFERENCE_RETENTION.affinityDays * 86_400_000),
      });
      report.inferenceUsageRows = pruned.usage;
      report.inferenceAffinityRows = pruned.affinity;
    });

    // 11. Credit: record expiries and debt forgiveness, prune old verified session totals.
    await step("credit", async () => {
      const credit = await runCreditCleanup(db, now);
      report.creditLotsExpired = credit.expiredLots;
      report.creditDebtsForgiven = credit.forgivenDebts;
      report.inferenceSessionTotalsRows = credit.sessionTotals;
    });

    // 12. Anonymous reporters' contact details (docs/plans/BETA_READINESS_PLAN.md W8): the
    // contact address and IP hash once the report is resolved; the contact address alone after
    // the owner-set retention period while it is still open.
    await step("anonymous-report-contacts", async () => {
      report.anonymousReportContacts = await purgeReportContacts(now);
    });

    if (report.failedSteps.length > 0) ctx.logger?.error(report, "cleanup finished with failures");
    else ctx.logger?.info(report, "cleanup finished");
    return report;
  }

  async function purgeReportContacts(now: Date): Promise<number> {
    const resolved = await db
      .update(reports)
      .set({ reporterContact: null, reporterIpHash: null })
      .where(
        and(
          inArray(reports.status, ["actioned", "dismissed"]),
          or(isNotNull(reports.reporterContact), isNotNull(reports.reporterIpHash)),
        ),
      )
      .returning({ id: reports.id });
    const days = config.limits.anonymousReportContactRetentionDays;
    const expired =
      days === null
        ? []
        : await db
            .update(reports)
            .set({ reporterContact: null })
            .where(
              and(
                isNotNull(reports.reporterContact),
                lt(reports.createdAt, new Date(now.getTime() - days * 86_400_000)),
              ),
            )
            .returning({ id: reports.id });
    return resolved.length + expired.length;
  }

  return { run };
}
