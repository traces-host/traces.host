import type { ReportRequest } from "@traces-host/api-contract";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import {
  type AuditRow,
  auditLog,
  type QuarantineSource,
  type ReportRow,
  type ReportStatusValue,
  reports,
  type TraceRow,
  traces,
  users,
} from "../db/schema.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { RANKING, RATE_LIMITS } from "../ranking/constants.js";
import type { RankingService } from "../ranking/service.js";
import type { RateLimitService } from "./rate-limit.js";
import {
  deleteBlobsQuietly,
  invalidateExportsForTraces,
  loadActiveUser,
  requireAdmin,
  requireViewer,
  type Viewer,
  writeAudit,
} from "./shared.js";
import { canViewTrace } from "./traces.js";

const LEAK_REASONS = new Set(["pii_leak", "secret_leak"]);

export type RemovalReason = "spam" | "malicious" | "pii" | "copyright" | "other";

export interface ReportResult {
  report: ReportRow;
  /** True when this report quarantined the trace immediately. */
  quarantined: boolean;
}

export type ModerationService = ReturnType<typeof createModerationService>;

export function createModerationService(
  ctx: ServiceContext,
  deps: { ranking: RankingService; rateLimit: RateLimitService },
) {
  const { db, clock } = ctx;

  /** Moves a trace into quarantine (hidden) inside `tx`. Returns export blob keys to delete. */
  async function quarantineInTx(
    tx: Executor,
    t: Pick<TraceRow, "id" | "status">,
    source: QuarantineSource,
    reason: string,
    now: Date,
  ): Promise<string[]> {
    if (t.status === "quarantined" || t.status === "removed") return [];
    await tx
      .update(traces)
      .set({
        status: "quarantined",
        statusBeforeQuarantine: t.status,
        quarantineSource: source,
        quarantineReason: reason,
        quarantinedAt: now,
        updatedAt: now,
      })
      .where(eq(traces.id, t.id));
    await deps.ranking.syncTraceStanding(tx, t.id, "trace_status");
    return invalidateExportsForTraces(tx, [t.id], now);
  }

  /**
   * Files a report. pii_leak/secret_leak from the owner, or from a reporter with rep ≥ 20,
   * quarantines the trace immediately; everything else waits in the admin queue.
   */
  async function createReport(
    traceId: string,
    viewer: Viewer,
    req: ReportRequest,
  ): Promise<ReportResult> {
    const v = requireViewer(viewer);
    const reporter = await loadActiveUser(db, v.userId);
    const [t] = await db.select().from(traces).where(eq(traces.id, traceId));
    if (!t || !canViewTrace(t, viewer)) throw notFound("Trace");
    const [dup] = await db
      .select()
      .from(reports)
      .where(
        and(
          eq(reports.traceId, traceId),
          eq(reports.reporterId, v.userId),
          eq(reports.reason, req.reason),
          inArray(reports.status, ["open", "auto_quarantined"]),
        ),
      );
    if (dup) return { report: dup, quarantined: false };
    await deps.rateLimit.consumeOrThrow(`report:${v.userId}`, 1, RATE_LIMITS.report);

    const isOwner = t.userId === v.userId;
    const quarantine =
      LEAK_REASONS.has(req.reason) &&
      (isOwner || reporter.reputation >= RANKING.trustedReporterRep);
    const now = clock.now();
    let blobs: string[] = [];
    const report = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(traces).where(eq(traces.id, traceId)).for("update");
      if (!locked) throw notFound("Trace");
      const willQuarantine =
        quarantine && locked.status !== "quarantined" && locked.status !== "removed";
      if (willQuarantine) {
        blobs = await quarantineInTx(
          tx,
          locked,
          isOwner ? "self_report" : "report",
          `Reported: ${req.reason}${isOwner ? " (by owner)" : ""}`,
          now,
        );
      }
      const [r] = await tx
        .insert(reports)
        .values({
          id: newId("report"),
          traceId,
          reporterId: v.userId,
          reason: req.reason,
          details: req.details ?? null,
          status: willQuarantine ? "auto_quarantined" : "open",
          createdAt: now,
        })
        .returning();
      return r!;
    });
    await deleteBlobsQuietly(ctx, blobs);
    return { report, quarantined: report.status === "auto_quarantined" };
  }

  // ------------------------------------------------------------- admin

  async function loadTrace(id: string): Promise<TraceRow> {
    const [t] = await db.select().from(traces).where(eq(traces.id, id));
    if (!t) throw notFound("Trace");
    return t;
  }

  async function quarantine(traceId: string, viewer: Viewer, reason: string): Promise<TraceRow> {
    const admin = requireAdmin(viewer);
    await loadTrace(traceId);
    const now = clock.now();
    let blobs: string[] = [];
    await db.transaction(async (tx) => {
      const [t] = await tx.select().from(traces).where(eq(traces.id, traceId)).for("update");
      if (!t) throw notFound("Trace");
      if (t.status === "removed") throw conflict("Trace was removed");
      blobs = await quarantineInTx(tx, t, "admin", reason, now);
      await writeAudit(
        tx,
        {
          actorId: admin.userId,
          action: "trace.quarantine",
          targetType: "trace",
          targetId: traceId,
          details: { reason },
        },
        now,
      );
    });
    await deleteBlobsQuietly(ctx, blobs);
    return loadTrace(traceId);
  }

  /** Lifts a quarantine back to the previous status (published or draft) and clears the verification block. */
  async function restore(traceId: string, viewer: Viewer, note?: string): Promise<TraceRow> {
    const admin = requireAdmin(viewer);
    const now = clock.now();
    await db.transaction(async (tx) => {
      const [t] = await tx.select().from(traces).where(eq(traces.id, traceId)).for("update");
      if (!t) throw notFound("Trace");
      if (t.status !== "quarantined") throw conflict(`Trace is ${t.status}, not quarantined`);
      const back = t.statusBeforeQuarantine === "published" ? "published" : "draft";
      await tx
        .update(traces)
        .set({
          status: back,
          blocked: false,
          quarantineSource: null,
          quarantineReason: null,
          statusBeforeQuarantine: null,
          quarantinedAt: null,
          publishedAt: back === "published" ? (t.publishedAt ?? now) : t.publishedAt,
          updatedAt: now,
        })
        .where(eq(traces.id, traceId));
      await deps.ranking.syncTraceStanding(tx, traceId, "trace_status");
      await tx
        .update(reports)
        .set({
          status: "dismissed",
          resolvedBy: admin.userId,
          resolvedAt: now,
          resolutionNote: note ?? "Restored by admin",
        })
        .where(
          and(eq(reports.traceId, traceId), inArray(reports.status, ["open", "auto_quarantined"])),
        );
      await writeAudit(
        tx,
        {
          actorId: admin.userId,
          action: "trace.restore",
          targetType: "trace",
          targetId: traceId,
          details: { to: back, note },
        },
        now,
      );
    });
    return loadTrace(traceId);
  }

  /**
   * Removes a trace (404 for everyone but admins). Spam removals cost the author −50 reputation;
   * traces the owner self-reported for PII are never penalized.
   */
  async function remove(
    traceId: string,
    viewer: Viewer,
    reason: RemovalReason,
    note?: string,
  ): Promise<TraceRow> {
    const admin = requireAdmin(viewer);
    const now = clock.now();
    let blobs: string[] = [];
    await db.transaction(async (tx) => {
      const [t] = await tx.select().from(traces).where(eq(traces.id, traceId)).for("update");
      if (!t) throw notFound("Trace");
      if (t.status === "removed") return;
      await tx
        .update(traces)
        .set({ status: "removed", removedReason: reason, updatedAt: now })
        .where(eq(traces.id, traceId));
      await deps.ranking.syncTraceStanding(tx, traceId, "trace_status");
      const selfReported = t.quarantineSource === "self_report";
      if (reason === "spam" && !selfReported) {
        const rep = await deps.ranking.applyRepDelta(
          tx,
          t.userId,
          RANKING.spamRemovalPenalty,
          "spam_removal",
          { traceId },
        );
        // The penalty moves the author's quality prior for all their traces.
        if (rep.before !== rep.after)
          await deps.ranking.refreshAuthorScores(tx, t.userId, rep.after);
      }
      blobs = await invalidateExportsForTraces(tx, [traceId], now);
      await tx
        .update(reports)
        .set({
          status: "actioned",
          resolvedBy: admin.userId,
          resolvedAt: now,
          resolutionNote: note ?? `Removed: ${reason}`,
        })
        .where(
          and(eq(reports.traceId, traceId), inArray(reports.status, ["open", "auto_quarantined"])),
        );
      await writeAudit(
        tx,
        {
          actorId: admin.userId,
          action: "trace.remove",
          targetType: "trace",
          targetId: traceId,
          details: { reason, note },
        },
        now,
      );
    });
    await deleteBlobsQuietly(ctx, blobs);
    return loadTrace(traceId);
  }

  async function resolveReport(
    reportId: string,
    viewer: Viewer,
    status: Extract<ReportStatusValue, "actioned" | "dismissed">,
    note?: string,
  ): Promise<ReportRow> {
    const admin = requireAdmin(viewer);
    if (status !== "actioned" && status !== "dismissed") throw badRequest("Invalid resolution");
    const now = clock.now();
    return db.transaction(async (tx) => {
      const [r] = await tx
        .update(reports)
        .set({ status, resolvedBy: admin.userId, resolvedAt: now, resolutionNote: note ?? null })
        .where(eq(reports.id, reportId))
        .returning();
      if (!r) throw notFound("Report");
      await writeAudit(
        tx,
        {
          actorId: admin.userId,
          action: `report.${status}`,
          targetType: "report",
          targetId: reportId,
          details: { note },
        },
        now,
      );
      return r;
    });
  }

  async function ban(userId: string, viewer: Viewer, reason: string): Promise<void> {
    const admin = requireAdmin(viewer);
    if (userId === admin.userId) throw badRequest("You cannot ban yourself");
    const now = clock.now();
    await db.transaction(async (tx) => {
      const r = await tx
        .update(users)
        .set({ bannedAt: now, banReason: reason, updatedAt: now })
        .where(eq(users.id, userId))
        .returning({ id: users.id });
      if (r.length === 0) throw notFound("User");
      await writeAudit(
        tx,
        {
          actorId: admin.userId,
          action: "user.ban",
          targetType: "user",
          targetId: userId,
          details: { reason },
        },
        now,
      );
    });
  }

  async function unban(userId: string, viewer: Viewer): Promise<void> {
    const admin = requireAdmin(viewer);
    const now = clock.now();
    await db.transaction(async (tx) => {
      const r = await tx
        .update(users)
        .set({ bannedAt: null, banReason: null, updatedAt: now })
        .where(eq(users.id, userId))
        .returning({ id: users.id });
      if (r.length === 0) throw notFound("User");
      await writeAudit(
        tx,
        { actorId: admin.userId, action: "user.unban", targetType: "user", targetId: userId },
        now,
      );
    });
  }

  /** Voids votes cast by a user and/or on a trace; affected traces and authors are re-scored. */
  async function voidVotes(
    viewer: Viewer,
    where: { voterId?: string; traceId?: string },
    note?: string,
  ): Promise<{ traces: number }> {
    const admin = requireAdmin(viewer);
    const now = clock.now();
    return db.transaction(async (tx) => {
      const ids = await deps.ranking.voidVotes(tx, where);
      await writeAudit(
        tx,
        {
          actorId: admin.userId,
          action: "votes.void",
          targetType: where.voterId ? "user" : "trace",
          targetId: (where.voterId ?? where.traceId)!,
          details: { ...where, traces: ids.length, note },
        },
        now,
      );
      return { traces: ids.length };
    });
  }

  async function listReports(
    viewer: Viewer,
    opts: { status?: ReportStatusValue[]; limit?: number } = {},
  ): Promise<ReportRow[]> {
    requireAdmin(viewer);
    return db
      .select()
      .from(reports)
      .where(inArray(reports.status, opts.status ?? ["open", "auto_quarantined"]))
      .orderBy(desc(reports.createdAt))
      .limit(Math.min(opts.limit ?? 100, 500));
  }

  async function listQuarantined(viewer: Viewer, limit = 100): Promise<TraceRow[]> {
    requireAdmin(viewer);
    return db
      .select()
      .from(traces)
      .where(eq(traces.status, "quarantined"))
      .orderBy(desc(traces.quarantinedAt))
      .limit(Math.min(limit, 500));
  }

  async function auditTrail(
    viewer: Viewer,
    target?: { type: string; id: string },
    limit = 100,
  ): Promise<AuditRow[]> {
    requireAdmin(viewer);
    const q = db.select().from(auditLog);
    const rows = target
      ? q.where(and(eq(auditLog.targetType, target.type), eq(auditLog.targetId, target.id)))
      : q;
    return rows.orderBy(desc(auditLog.createdAt)).limit(Math.min(limit, 500));
  }

  return {
    createReport,
    quarantine,
    restore,
    remove,
    resolveReport,
    ban,
    unban,
    voidVotes,
    listReports,
    listQuarantined,
    auditTrail,
  };
}
