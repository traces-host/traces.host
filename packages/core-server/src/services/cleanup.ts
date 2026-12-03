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
  inferenceUsageRows: number;
  inferenceAffinityRows: number;
  /** Lots that expired with credit left (an `expire` event each). */
  creditLotsExpired: number;
  /** Debts cleared after 15 unchanged days (a `debt_forgiven` event each). */
  creditDebtsForgiven: number;
  /** `inference_session_totals` rows idle for 180 days. */
  inferenceSessionTotalsRows: number;
  /** Anonymous reports whose contact address (and IP hash) was deleted. */
  anonymousReportContacts: number;
}

/** Usage ledger retention and idle sticky-route retention (docs/plans/AGENT_PLAN.md §2, §4.3). */
export const INFERENCE_RETENTION = { usageDays: 90, affinityDays: 7 } as const;

export type CleanupService = ReturnType<typeof createCleanupService>;

/**
 * Hourly cleanup. The Railway bucket has no lifecycle rules, so expired exports, orphaned
 * `incoming/` uploads and superseded revision blobs must be deleted explicitly.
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
      inferenceUsageRows: 0,
      inferenceAffinityRows: 0,
      creditLotsExpired: 0,
      creditDebtsForgiven: 0,
      inferenceSessionTotalsRows: 0,
      anonymousReportContacts: 0,
    };

    // 1. Exports past their expiry (ready ones, plus invalidated ones whose blob may remain).
    const expired = await db
      .update(exportsTable)
      .set({ status: "expired" })
      .where(and(eq(exportsTable.status, "ready"), lt(exportsTable.expiresAt, now)))
      .returning({ id: exportsTable.id, blobKey: exportsTable.blobKey });
    const leftovers = await db
      .select({ id: exportsTable.id, blobKey: exportsTable.blobKey })
      .from(exportsTable)
      .where(
        and(inArray(exportsTable.status, ["expired", "failed"]), isNotNull(exportsTable.blobKey)),
      );
    const exportKeys = [...expired, ...leftovers].flatMap((e) => (e.blobKey ? [e.blobKey] : []));
    if (exportKeys.length > 0) {
      await ctx.blobs.deleteMany([...new Set(exportKeys)]);
      await db
        .update(exportsTable)
        .set({ blobKey: null })
        .where(
          inArray(
            exportsTable.id,
            [...expired, ...leftovers].map((e) => e.id),
          ),
        );
    }
    report.expiredExports = expired.length;

    // 2. Upload sessions never completed (or failed/superseded) older than the orphan window.
    // Uploads stuck in processing that long lost their job; fail them first (deletes the file).
    const cutoff = new Date(now.getTime() - config.limits.incomingOrphanHours * 3_600_000);
    report.stuckUploads = await deps.processing.failStuckUploads(cutoff);
    const staleUploads = await db
      .update(uploads)
      .set({ status: "expired", error: sql`coalesce(${uploads.error}, 'Upload never completed')` })
      .where(and(inArray(uploads.status, ["pending", "failed"]), lt(uploads.createdAt, cutoff)))
      .returning({ id: uploads.id, blobKey: uploads.blobKey });
    if (staleUploads.length > 0) await ctx.blobs.deleteMany(staleUploads.map((u) => u.blobKey));
    report.expiredUploads = staleUploads.length;
    // Terminal upload rows are only useful for debugging; keep 30 days.
    await db
      .delete(uploads)
      .where(
        and(
          inArray(uploads.status, ["processed", "failed", "expired"]),
          lt(uploads.createdAt, new Date(now.getTime() - 30 * 86_400_000)),
        ),
      );

    // 3. Objects under incoming/ with no live upload session (superseded uploads, PUTs after expiry).
    const incoming = await ctx.blobs.list("incoming/");
    const old = incoming.filter((b) => !b.lastModified || b.lastModified < cutoff);
    if (old.length > 0) {
      const ids = old.map((b) => b.key.replace(/^incoming\//, "").replace(/\.json\.gz$/, ""));
      const live = await db
        .select({ id: uploads.id })
        .from(uploads)
        .where(and(inArray(uploads.id, ids), inArray(uploads.status, ["pending", "processing"])));
      const liveSet = new Set(live.map((l) => l.id));
      const orphans = old.filter((_, i) => !liveSet.has(ids[i]!)).map((b) => b.key);
      if (orphans.length > 0) await ctx.blobs.deleteMany(orphans);
      report.orphanIncomingBlobs = orphans.length;
    }

    // 4. Placeholder traces whose first upload never completed.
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

    // 5. Blobs of superseded revisions.
    report.supersededRevisions = await deps.processing.purgeSupersededBlobs();

    // 6. Rate-limit rows idle for a week (a fresh bucket is full anyway).
    const rl = await db
      .delete(rateLimits)
      .where(lt(rateLimits.updatedAt, new Date(now.getTime() - 7 * 86_400_000)))
      .returning({ key: rateLimits.key });
    report.staleRateLimits = rl.length;

    // 7. Fallback device-flow requests past their retention window (codes become reusable).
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

    // 8. Content of moderator-removed traces past the retention period (unless on legal hold).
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

    // 9. Inference usage metadata (90 days) and idle sticky routes (7 days).
    const pruned = await createInferenceRuntimeService(ctx).prune({
      usageBefore: new Date(now.getTime() - INFERENCE_RETENTION.usageDays * 86_400_000),
      affinityBefore: new Date(now.getTime() - INFERENCE_RETENTION.affinityDays * 86_400_000),
    });
    report.inferenceUsageRows = pruned.usage;
    report.inferenceAffinityRows = pruned.affinity;

    // 10. Credit: record expiries and debt forgiveness, prune old verified session totals.
    const credit = await runCreditCleanup(db, now);
    report.creditLotsExpired = credit.expiredLots;
    report.creditDebtsForgiven = credit.forgivenDebts;
    report.inferenceSessionTotalsRows = credit.sessionTotals;

    // 11. Anonymous reporters' contact details (docs/plans/BETA_READINESS_PLAN.md W8): the
    // contact address and IP hash once the report is resolved; the contact address alone after
    // the owner-set retention period while it is still open.
    report.anonymousReportContacts = await purgeReportContacts(now);

    ctx.logger?.info(report, "cleanup finished");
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
