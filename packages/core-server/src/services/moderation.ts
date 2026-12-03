import type { ReportRequest } from "@traces-host/api-contract";
import {
  and,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import { escapeLike } from "../db/helpers.js";
import {
  type AuditRow,
  auditLog,
  bannedGithubAccounts,
  type QuarantineSource,
  type ReportRow,
  type ReportStatusValue,
  reports,
  type TraceRow,
  traces,
  type UserRow,
  users,
} from "../db/schema.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { RANKING, RATE_LIMITS } from "../ranking/constants.js";
import type { RankingService } from "../ranking/service.js";
import {
  enqueueBlobDeletes,
  flushBlobDeletes,
  NO_PENDING_BLOB_DELETES,
  type PendingBlobDeletes,
} from "./blob-outbox.js";
import { clawbackForTrace } from "./credit.js";
import type { RateLimitService } from "./rate-limit.js";
import {
  invalidateExportsForTraces,
  loadActiveUser,
  requireAdmin,
  requireViewer,
  type Viewer,
  writeAudit,
} from "./shared.js";
import { canViewTrace } from "./traces.js";

const LEAK_REASONS = new Set<ReportRow["reason"]>(["pii_leak", "secret_leak"]);

export type RemovalReason = "spam" | "malicious" | "pii" | "copyright" | "other";

/** The slice of a user the admin views need (never exposed outside admin-only methods). */
export interface AdminUserRef {
  id: string;
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  reputation: number;
  role: UserRow["role"];
  bannedAt: Date | null;
}

/** A report with its trace, the trace's author, the reporter and the resolver. */
export interface ReportDetail {
  report: ReportRow;
  trace: TraceRow | null;
  author: AdminUserRef | null;
  reporter: AdminUserRef | null;
  resolver: AdminUserRef | null;
}

export interface QuarantinedTrace {
  trace: TraceRow;
  author: AdminUserRef | null;
  /** Reports still waiting on this trace (open or auto_quarantined). */
  pendingReports: number;
}

export interface AdminOverview {
  /** Unresolved reports (open + auto_quarantined). */
  pendingReports: number;
  quarantinedTraces: number;
  bannedUsers: number;
}

export type AdminUserFilter = "all" | "banned" | "admins";

export interface AdminUserListItem {
  user: UserRow;
  publishedTraces: number;
}

export interface AdminUserPage {
  items: AdminUserListItem[];
  /** Offset of the next page, or null when this is the last one. */
  nextOffset: number | null;
}

/** Audit log categories (the action prefix before the dot). */
export const AUDIT_CATEGORIES = [
  "trace",
  "report",
  "user",
  "votes",
  "pricing",
  "collection",
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export interface AuditEntry {
  entry: AuditRow;
  actor: AdminUserRef | null;
  /** Set when the target is a trace that still exists. */
  targetTrace: Pick<TraceRow, "id" | "title" | "status"> | null;
  /** Set when the target is a user that still exists. */
  targetUser: AdminUserRef | null;
}

export interface AuditPage {
  items: AuditEntry[];
  /** Pass as `before` for the next (older) page; null when there is none. */
  nextBefore: number | null;
}

const PENDING_REPORT: ReportStatusValue[] = ["open", "auto_quarantined"];

function toAdminUserRef(u: UserRow): AdminUserRef {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    avatarUrl: u.avatarUrl,
    reputation: u.reputation,
    role: u.role,
    bannedAt: u.bannedAt,
  };
}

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
    const [row] = await db
      .select({ trace: traces, authorBannedAt: users.bannedAt })
      .from(traces)
      .innerJoin(users, eq(users.id, traces.userId))
      .where(eq(traces.id, traceId));
    const t = row?.trace;
    if (!t || !canViewTrace(t, viewer, { bannedAt: row.authorBannedAt })) throw notFound("Trace");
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
    let blobs: PendingBlobDeletes = NO_PENDING_BLOB_DELETES;
    const report = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(traces).where(eq(traces.id, traceId)).for("update");
      if (!locked) throw notFound("Trace");
      const willQuarantine =
        quarantine && locked.status !== "quarantined" && locked.status !== "removed";
      if (willQuarantine) {
        blobs = await enqueueBlobDeletes(
          tx,
          await quarantineInTx(
            tx,
            locked,
            isOwner ? "self_report" : "report",
            `Reported: ${req.reason}${isOwner ? " (by owner)" : ""}`,
            now,
          ),
          { reason: "export_invalidated", now },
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
    await flushBlobDeletes(ctx, blobs);
    return { report, quarantined: report.status === "auto_quarantined" };
  }

  /**
   * Files a report from someone who isn't signed in (docs/plans/BETA_READINESS_PLAN.md W8): a
   * person whose data leaked must not need an account to ask for a takedown. The web route has
   * already checked the IP limits, the honeypot and the form token. An anonymous report never
   * quarantines the trace, whatever the reason: it always waits in the admin queue (leak reasons
   * sort first there). A repeat from the same connection for the same trace and reason, while the
   * first is pending, returns the first.
   */
  async function createAnonymousReport(
    traceId: string,
    req: Pick<ReportRequest, "reason" | "details" | "contact">,
    source: { ipHash: string },
  ): Promise<ReportResult> {
    const [row] = await db
      .select({ trace: traces, authorBannedAt: users.bannedAt })
      .from(traces)
      .innerJoin(users, eq(users.id, traces.userId))
      .where(eq(traces.id, traceId));
    const t = row?.trace;
    if (!t || !canViewTrace(t, null, { bannedAt: row.authorBannedAt })) throw notFound("Trace");
    const [dup] = await db
      .select()
      .from(reports)
      .where(
        and(
          eq(reports.traceId, traceId),
          isNull(reports.reporterId),
          eq(reports.reporterIpHash, source.ipHash),
          eq(reports.reason, req.reason),
          inArray(reports.status, PENDING_REPORT),
        ),
      );
    if (dup) return { report: dup, quarantined: false };
    const [report] = await db
      .insert(reports)
      .values({
        id: newId("report"),
        traceId,
        reporterId: null,
        reason: req.reason,
        details: req.details ?? null,
        reporterContact: req.contact ?? null,
        reporterIpHash: source.ipHash,
        status: "open",
        createdAt: clock.now(),
      })
      .returning();
    return { report: report!, quarantined: false };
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
    let blobs: PendingBlobDeletes = NO_PENDING_BLOB_DELETES;
    await db.transaction(async (tx) => {
      const [t] = await tx.select().from(traces).where(eq(traces.id, traceId)).for("update");
      if (!t) throw notFound("Trace");
      if (t.status === "removed") throw conflict("Trace was removed");
      blobs = await enqueueBlobDeletes(tx, await quarantineInTx(tx, t, "admin", reason, now), {
        reason: "export_invalidated",
        now,
      });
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
    await flushBlobDeletes(ctx, blobs);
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
   * traces the owner self-reported for PII are never penalized. Removal takes back all credit the
   * session earned that earlier clawbacks didn't (docs/plans/AGENT_PLAN.md §9).
   */
  async function remove(
    traceId: string,
    viewer: Viewer,
    reason: RemovalReason,
    note?: string,
  ): Promise<TraceRow> {
    const admin = requireAdmin(viewer);
    const now = clock.now();
    let blobs: PendingBlobDeletes = NO_PENDING_BLOB_DELETES;
    await db.transaction(async (tx) => {
      const [t] = await tx.select().from(traces).where(eq(traces.id, traceId)).for("update");
      if (!t) throw notFound("Trace");
      if (t.status === "removed") return;
      await tx
        .update(traces)
        .set({ status: "removed", removedReason: reason, removedAt: now, updatedAt: now })
        .where(eq(traces.id, traceId));
      await deps.ranking.syncTraceStanding(tx, traceId, "trace_status");
      await clawbackForTrace(
        tx,
        { traceId, userId: t.userId, sourceKeyHash: t.sourceKeyHash, kind: "moderation" },
        now,
      );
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
      blobs = await enqueueBlobDeletes(tx, await invalidateExportsForTraces(tx, [traceId], now), {
        reason: "export_invalidated",
        now,
      });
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
    await flushBlobDeletes(ctx, blobs);
    return loadTrace(traceId);
  }

  /**
   * Places or lifts a legal hold on a removed trace. A held trace keeps its content past the
   * retention period and the owner cannot purge it; lifting the hold lets cleanup purge it on its
   * next run once the retention period has passed.
   */
  async function setLegalHold(
    traceId: string,
    viewer: Viewer,
    hold: boolean,
    note?: string,
  ): Promise<TraceRow> {
    const admin = requireAdmin(viewer);
    const now = clock.now();
    await db.transaction(async (tx) => {
      const [t] = await tx.select().from(traces).where(eq(traces.id, traceId)).for("update");
      if (!t) throw notFound("Trace");
      if (t.status !== "removed") throw conflict("Only removed traces can be placed on legal hold");
      if (hold && t.contentPurgedAt) throw conflict("This trace's content was already purged");
      if (hold === (t.legalHoldAt !== null)) return;
      await tx
        .update(traces)
        .set({ legalHoldAt: hold ? now : null, updatedAt: now })
        .where(eq(traces.id, traceId));
      await writeAudit(
        tx,
        {
          actorId: admin.userId,
          action: hold ? "trace.legal_hold" : "trace.legal_hold_release",
          targetType: "trace",
          targetId: traceId,
          details: { note },
        },
        now,
      );
    });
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
        .returning({ id: users.id, githubId: users.githubId });
      if (r.length === 0) throw notFound("User");
      // Lifting the ban also forgets a ban carried over from a deleted account.
      const githubId = r[0]!.githubId;
      if (githubId)
        await tx.delete(bannedGithubAccounts).where(eq(bannedGithubAccounts.githubId, githubId));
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

  /**
   * Reports, newest first. While listing only pending reports, leak reports (pii_leak,
   * secret_leak) come before every other reason, so a takedown request is never buried under
   * spam reports (docs/plans/BETA_READINESS_PLAN.md W8).
   */
  async function listReports(
    viewer: Viewer,
    opts: { status?: ReportStatusValue[]; limit?: number } = {},
  ): Promise<ReportRow[]> {
    requireAdmin(viewer);
    const status = opts.status ?? PENDING_REPORT;
    const leaksFirst = status.every((s) => PENDING_REPORT.includes(s));
    return db
      .select()
      .from(reports)
      .where(inArray(reports.status, status))
      .orderBy(
        ...(leaksFirst
          ? [sql`case when ${inArray(reports.reason, [...LEAK_REASONS])} then 0 else 1 end`]
          : []),
        desc(reports.createdAt),
        desc(reports.id),
      )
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

  // ------------------------------------------------------------- admin reads

  async function usersById(ids: Iterable<string | null>): Promise<Map<string, AdminUserRef>> {
    const unique = [...new Set([...ids].filter((x): x is string => Boolean(x)))];
    if (!unique.length) return new Map();
    const rows = await db.select().from(users).where(inArray(users.id, unique));
    return new Map(rows.map((u) => [u.id, toAdminUserRef(u)]));
  }

  async function tracesById(ids: Iterable<string | null>): Promise<Map<string, TraceRow>> {
    const unique = [...new Set([...ids].filter((x): x is string => Boolean(x)))];
    if (!unique.length) return new Map();
    const rows = await db.select().from(traces).where(inArray(traces.id, unique));
    return new Map(rows.map((t) => [t.id, t]));
  }

  /** Counters for the admin navigation. */
  async function overview(viewer: Viewer): Promise<AdminOverview> {
    requireAdmin(viewer);
    const [[r], [q], [b]] = await Promise.all([
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(reports)
        .where(inArray(reports.status, PENDING_REPORT)),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(traces)
        .where(eq(traces.status, "quarantined")),
      db.select({ n: sql<number>`count(*)::int` }).from(users).where(isNotNull(users.bannedAt)),
    ]);
    return {
      pendingReports: Number(r?.n ?? 0),
      quarantinedTraces: Number(q?.n ?? 0),
      bannedUsers: Number(b?.n ?? 0),
    };
  }

  /** Reports (newest first) with their trace, author, reporter and resolver in three queries. */
  async function listReportDetails(
    viewer: Viewer,
    opts: { status?: ReportStatusValue[]; limit?: number } = {},
  ): Promise<ReportDetail[]> {
    const rows = await listReports(viewer, opts);
    const traceMap = await tracesById(rows.map((r) => r.traceId));
    const userMap = await usersById([
      ...rows.flatMap((r) => [r.reporterId, r.resolvedBy]),
      ...[...traceMap.values()].map((t) => t.userId),
    ]);
    return rows.map((report) => {
      const trace = report.traceId ? (traceMap.get(report.traceId) ?? null) : null;
      return {
        report,
        trace,
        author: trace ? (userMap.get(trace.userId) ?? null) : null,
        reporter: report.reporterId ? (userMap.get(report.reporterId) ?? null) : null,
        resolver: report.resolvedBy ? (userMap.get(report.resolvedBy) ?? null) : null,
      };
    });
  }

  /** Quarantined traces (most recent first) with their author and pending report count. */
  async function listQuarantinedDetails(viewer: Viewer, limit = 100): Promise<QuarantinedTrace[]> {
    const rows = await listQuarantined(viewer, limit);
    if (!rows.length) return [];
    const userMap = await usersById(rows.map((t) => t.userId));
    const counts = await db
      .select({ traceId: reports.traceId, n: sql<number>`count(*)::int` })
      .from(reports)
      .where(
        and(
          inArray(
            reports.traceId,
            rows.map((t) => t.id),
          ),
          inArray(reports.status, PENDING_REPORT),
        ),
      )
      .groupBy(reports.traceId);
    const countMap = new Map(counts.map((c) => [c.traceId, Number(c.n)]));
    return rows.map((trace) => ({
      trace,
      author: userMap.get(trace.userId) ?? null,
      pendingReports: countMap.get(trace.id) ?? 0,
    }));
  }

  /**
   * Admin user directory. `query` matches username, display name or GitHub login (substring,
   * case-insensitive). Banned users sort by ban time, everyone else by join date.
   */
  async function listUsers(
    viewer: Viewer,
    opts: { query?: string; filter?: AdminUserFilter; limit?: number; offset?: number } = {},
  ): Promise<AdminUserPage> {
    requireAdmin(viewer);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const offset = Math.max(opts.offset ?? 0, 0);
    const filter = opts.filter ?? "all";
    const conds: SQL[] = [];
    const q = opts.query?.trim().replace(/^@/, "");
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      conds.push(
        or(
          ilike(users.username, pattern),
          ilike(users.displayName, pattern),
          ilike(users.githubUsername, pattern),
        )!,
      );
    }
    if (filter === "banned") conds.push(isNotNull(users.bannedAt));
    if (filter === "admins") conds.push(eq(users.role, "admin"));
    const rows = await db
      .select()
      .from(users)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(
        ...(filter === "banned" ? [desc(users.bannedAt)] : []),
        desc(users.createdAt),
        desc(users.id),
      )
      .limit(limit + 1)
      .offset(offset);
    const page = rows.slice(0, limit);
    const counts = page.length
      ? await db
          .select({ userId: traces.userId, n: sql<number>`count(*)::int` })
          .from(traces)
          .where(
            and(
              inArray(
                traces.userId,
                page.map((u) => u.id),
              ),
              eq(traces.status, "published"),
            ),
          )
          .groupBy(traces.userId)
      : [];
    const countMap = new Map(counts.map((c) => [c.userId, Number(c.n)]));
    return {
      items: page.map((user) => ({ user, publishedTraces: countMap.get(user.id) ?? 0 })),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }

  /** The audit log, newest first, keyset-paginated by id, optionally narrowed to one category. */
  async function auditLogPage(
    viewer: Viewer,
    opts: { category?: AuditCategory; before?: number; limit?: number } = {},
  ): Promise<AuditPage> {
    requireAdmin(viewer);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const conds: SQL[] = [];
    if (opts.category) conds.push(like(auditLog.action, `${opts.category}.%`));
    if (opts.before !== undefined) conds.push(lt(auditLog.id, opts.before));
    const rows = await db
      .select()
      .from(auditLog)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(auditLog.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const [people, traceMap] = await Promise.all([
      usersById([
        ...page.map((r) => r.actorId),
        ...page.filter((r) => r.targetType === "user").map((r) => r.targetId),
      ]),
      tracesById(page.filter((r) => r.targetType === "trace").map((r) => r.targetId)),
    ]);
    return {
      items: page.map((entry) => {
        const t = entry.targetType === "trace" ? traceMap.get(entry.targetId) : undefined;
        return {
          entry,
          actor: entry.actorId ? (people.get(entry.actorId) ?? null) : null,
          targetTrace: t ? { id: t.id, title: t.title, status: t.status } : null,
          targetUser: entry.targetType === "user" ? (people.get(entry.targetId) ?? null) : null,
        };
      }),
      nextBefore: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  return {
    createReport,
    createAnonymousReport,
    quarantine,
    restore,
    remove,
    setLegalHold,
    resolveReport,
    ban,
    unban,
    voidVotes,
    listReports,
    listQuarantined,
    auditTrail,
    overview,
    listReportDetails,
    listQuarantinedDetails,
    listUsers,
    auditLogPage,
  };
}
