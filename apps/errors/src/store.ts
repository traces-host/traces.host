/** Database operations for the tracker: grouping, listing, status changes and retention. */
import type { IngestEvent } from "@traces-host/core-server/errors";
import { and, asc, count, desc, eq, inArray, lt, notExists, type SQL, sql } from "drizzle-orm";
import type { Database } from "./db/client.js";
import { alertsSent, events, type IssueRow, type IssueStatus, issues } from "./db/schema.js";
import { culprit, fingerprint, issueTitle } from "./fingerprint.js";

export type RecordOutcome = "new" | "regression" | "existing";

export interface Recorded {
  issue: IssueRow;
  outcome: RecordOutcome;
}

/**
 * Stores one (already scrubbed) event and updates its issue in one transaction. A new
 * fingerprint creates an issue; an event on a resolved issue reopens it (a regression); ignored
 * issues keep counting. The insert and the reopen are single atomic statements, so concurrent
 * ingests agree on which one saw the issue new or regressed (that one alerts).
 */
export async function recordEvent(
  db: Database,
  service: string,
  event: IngestEvent,
  now: Date,
): Promise<Recorded> {
  const fp = fingerprint(service, event);
  const release = event.release ?? null;
  return db.transaction(async (tx) => {
    let outcome: RecordOutcome = "existing";
    const created = await tx
      .insert(issues)
      .values({
        fingerprint: fp,
        service,
        type: event.exception?.type ?? "message",
        title: issueTitle(event),
        culprit: culprit(event),
        status: "unresolved",
        firstSeen: now,
        lastSeen: now,
        eventCount: 1,
        lastRelease: release,
      })
      .onConflictDoNothing({ target: issues.fingerprint })
      .returning();
    let issue = created[0];
    if (issue) {
      outcome = "new";
    } else {
      const reopened = await tx
        .update(issues)
        .set({ status: "unresolved", resolvedAt: null })
        .where(and(eq(issues.fingerprint, fp), eq(issues.status, "resolved")))
        .returning({ id: issues.id });
      if (reopened.length > 0) outcome = "regression";
      const updated = await tx
        .update(issues)
        .set({
          lastSeen: now,
          eventCount: sql`${issues.eventCount} + 1`,
          ...(release ? { lastRelease: release } : {}),
        })
        .where(eq(issues.fingerprint, fp))
        .returning();
      issue = updated[0];
      if (!issue) throw new Error("issue vanished during ingest");
    }
    const context =
      event.context || event.timestamp
        ? { ...event.context, ...(event.timestamp ? { occurredAt: event.timestamp } : {}) }
        : null;
    await tx.insert(events).values({
      issueId: issue.id,
      receivedAt: now,
      service,
      environment: event.environment ?? null,
      release,
      level: event.level,
      message: event.message,
      exception: event.exception ?? null,
      context,
    });
    return { issue, outcome };
  });
}

export async function noteAlertSent(
  db: Database,
  issueId: number,
  kind: "new" | "regression",
  now: Date,
): Promise<void> {
  await db.insert(alertsSent).values({ issueId, kind, sentAt: now });
}

export interface IssueFilter {
  status?: IssueStatus | "all";
  service?: string;
  environment?: string;
  release?: string;
  sort?: "last_seen" | "count";
  page?: number;
}

export const PAGE_SIZE = 50;

export async function listIssues(
  db: Database,
  f: IssueFilter,
): Promise<{ rows: IssueRow[]; hasMore: boolean }> {
  const where: SQL[] = [];
  if (f.status && f.status !== "all") where.push(eq(issues.status, f.status));
  if (f.service) where.push(eq(issues.service, f.service));
  if (f.environment || f.release) {
    // Issues with at least one event in that environment / release.
    const conds: SQL[] = [eq(events.issueId, issues.id)];
    if (f.environment) conds.push(eq(events.environment, f.environment));
    if (f.release) conds.push(eq(events.release, f.release));
    where.push(sql`exists (select 1 from ${events} where ${and(...conds)})`);
  }
  const page = Math.max(1, f.page ?? 1);
  const order =
    f.sort === "count"
      ? [desc(issues.eventCount), desc(issues.lastSeen)]
      : [desc(issues.lastSeen), desc(issues.id)];
  const rows = await db
    .select()
    .from(issues)
    .where(where.length > 0 ? and(...where) : undefined)
    .orderBy(...order)
    .limit(PAGE_SIZE + 1)
    .offset((page - 1) * PAGE_SIZE);
  return { rows: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE };
}

/** Distinct values for the list filters. */
export async function facets(
  db: Database,
): Promise<{ services: string[]; environments: string[]; releases: string[] }> {
  const [svc, env, rel] = await Promise.all([
    db.selectDistinct({ v: issues.service }).from(issues).orderBy(asc(issues.service)).limit(100),
    db
      .selectDistinct({ v: events.environment })
      .from(events)
      .orderBy(asc(events.environment))
      .limit(100),
    db
      .select({ v: events.release, last: sql<string>`max(${events.receivedAt})` })
      .from(events)
      .groupBy(events.release)
      .orderBy(desc(sql`max(${events.receivedAt})`))
      .limit(30),
  ]);
  const values = (rows: { v: string | null }[]) =>
    rows.map((r) => r.v).filter((v): v is string => !!v);
  return { services: values(svc), environments: values(env), releases: values(rel) };
}

export async function getIssue(db: Database, id: number): Promise<IssueRow | null> {
  const [row] = await db.select().from(issues).where(eq(issues.id, id)).limit(1);
  return row ?? null;
}

export async function recentEvents(db: Database, issueId: number, limit = 20) {
  return db
    .select()
    .from(events)
    .where(eq(events.issueId, issueId))
    .orderBy(desc(events.receivedAt), desc(events.id))
    .limit(limit);
}

export async function countsByRelease(db: Database, issueId: number) {
  return db
    .select({ release: events.release, events: count() })
    .from(events)
    .where(eq(events.issueId, issueId))
    .groupBy(events.release)
    .orderBy(desc(count()))
    .limit(20);
}

export async function setStatus(
  db: Database,
  id: number,
  status: IssueStatus,
  now: Date,
): Promise<IssueRow | null> {
  const [row] = await db
    .update(issues)
    .set(
      status === "resolved"
        ? { status, resolvedAt: now, resolvedInRelease: sql`${issues.lastRelease}` }
        : { status, resolvedAt: null },
    )
    .where(eq(issues.id, id))
    .returning();
  return row ?? null;
}

const RETENTION_BATCH = 5_000;

/**
 * Deletes events older than `days` (in batches, so no statement holds locks for long), then
 * issues with no events left.
 */
export async function deleteOldEvents(
  db: Database,
  days: number,
  now: Date,
): Promise<{ events: number; issues: number }> {
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  let deletedEvents = 0;
  for (;;) {
    const old = db
      .select({ id: events.id })
      .from(events)
      .where(lt(events.receivedAt, cutoff))
      .limit(RETENTION_BATCH);
    const batch = await db
      .delete(events)
      .where(inArray(events.id, old))
      .returning({ id: events.id });
    deletedEvents += batch.length;
    if (batch.length < RETENTION_BATCH) break;
  }
  const empty = db.select({ one: sql`1` }).from(events).where(eq(events.issueId, issues.id));
  const deletedIssues = await db
    .delete(issues)
    .where(and(notExists(empty), lt(issues.lastSeen, cutoff)))
    .returning({ id: issues.id });
  return { events: deletedEvents, issues: deletedIssues.length };
}
