import { asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import { pendingBlobDeletes } from "../db/schema.js";
import { sqlNow } from "./shared.js";

/**
 * Blob-deletion outbox (docs/plans/BETA_READINESS_PLAN.md §C4).
 *
 * The transaction that makes a blob unreachable (a deleted trace or account, a purged removed
 * trace, an invalidated export, a manual redaction) also records the deletion in
 * `pending_blob_deletes`. After the commit, `flushBlobDeletes` tries the deletion at once and
 * removes the rows the bucket confirmed; whatever failed (or never ran, because the process died)
 * is retried by the hourly cleanup through `drainBlobDeletes`, with exponential backoff.
 *
 * Keys queued here must never be written again: a retry deletes whatever sits at the key then.
 * Every key that reaches this file is unique to one object (random revision tags, upload and
 * export ids) or under the prefix of a trace that no longer has content.
 */

/** Why a blob became unreachable. Stored for logs and debugging only. */
export type BlobDeleteReason =
  | "trace_deleted"
  | "user_deleted"
  | "content_purged"
  | "export_invalidated"
  | "export_deleted"
  | "manual_redaction"
  | "revision_replaced"
  | "upload_consumed"
  | "upload_failed"
  | "write_discarded";

/** One object, or every object under a prefix (`traces/<id>/`). */
export interface BlobDeleteTarget {
  key: string;
  isPrefix?: boolean;
}

interface QueuedDelete {
  id: number;
  key: string;
  isPrefix: boolean;
}

/** Rows written by `enqueueBlobDeletes`, for `flushBlobDeletes` after the commit. */
export interface PendingBlobDeletes {
  readonly rows: readonly QueuedDelete[];
}

export const NO_PENDING_BLOB_DELETES: PendingBlobDeletes = { rows: [] };

/** Retry delays: 2^attempts minutes, at most a day. */
const BACKOFF_BASE_MS = 60_000;
export const BLOB_DELETE_MAX_BACKOFF_MS = 86_400_000;
/** 2^11 minutes is already past a day; bounding the exponent keeps the interval in range. */
const MAX_BACKOFF_EXPONENT = 11;
/** Rows a cleanup run retries. */
export const BLOB_DELETE_DRAIN_LIMIT = 500;
const MAX_ERROR_CHARS = 1000;

/** How long after `attempts` tries the next one may run. */
export function blobDeleteBackoffMs(attempts: number): number {
  const exp = Math.min(Math.max(attempts, 0), MAX_BACKOFF_EXPONENT);
  return Math.min(BACKOFF_BASE_MS * 2 ** exp, BLOB_DELETE_MAX_BACKOFF_MS);
}

/** SQL for `now + backoff(attempts)`, `attempts` being a column expression. */
const nextAttemptSql = (now: Date, attempts: ReturnType<typeof sql>) =>
  sql`least(
    ${sqlNow(now)} + interval '1 minute' * power(2, least(${attempts}, ${MAX_BACKOFF_EXPONENT})),
    ${sqlNow(now)} + interval '1 day'
  )`;

/** A prefix must name one directory below the bucket root, never the root or a top level. */
function assertSafePrefix(prefix: string): void {
  const segments = prefix.split("/");
  if (!prefix.endsWith("/") || segments.length < 3 || segments.slice(0, -1).some((s) => !s))
    throw new Error(`Refusing to queue deletion of unsafe prefix "${prefix}"`);
}

/**
 * Records blob deletions in the caller's transaction, so they are owed exactly when the change
 * that orphans the blobs commits. Duplicates and empty keys are dropped. The first attempt is
 * `flushBlobDeletes` right after the commit; cleanup only picks a row up a minute later, so the
 * two rarely overlap (when they do, deleting twice is harmless).
 */
export async function enqueueBlobDeletes(
  tx: Executor,
  targets: ReadonlyArray<string | BlobDeleteTarget | null | undefined>,
  opts: { reason: BlobDeleteReason; now: Date },
): Promise<PendingBlobDeletes> {
  const seen = new Set<string>();
  const values: { key: string; isPrefix: boolean }[] = [];
  for (const t of targets) {
    if (!t) continue;
    const { key, isPrefix = false } = typeof t === "string" ? { key: t } : t;
    // An empty prefix would mean the whole bucket: refuse it rather than skip it.
    if (isPrefix) assertSafePrefix(key);
    if (!key) continue;
    const id = `${isPrefix ? "p" : "k"}:${key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    values.push({ key, isPrefix });
  }
  if (values.length === 0) return NO_PENDING_BLOB_DELETES;
  const nextAttemptAt = new Date(opts.now.getTime() + blobDeleteBackoffMs(0));
  const rows = await tx
    .insert(pendingBlobDeletes)
    .values(values.map((v) => ({ ...v, reason: opts.reason, createdAt: opts.now, nextAttemptAt })))
    .returning({
      id: pendingBlobDeletes.id,
      key: pendingBlobDeletes.key,
      isPrefix: pendingBlobDeletes.isPrefix,
    });
  return { rows };
}

interface Attempt {
  done: number[];
  failed: { id: number; error: string }[];
}

/** Deletes the objects of each row; never throws. */
async function attemptDeletes(
  ctx: Pick<ServiceContext, "blobs">,
  rows: readonly QueuedDelete[],
): Promise<Attempt> {
  const out: Attempt = { done: [], failed: [] };
  const keyRows = rows.filter((r) => !r.isPrefix);
  if (keyRows.length > 0) {
    let failedKeys: Map<string, string>;
    try {
      const { failed } = await ctx.blobs.deleteManyBestEffort(keyRows.map((r) => r.key));
      failedKeys = new Map(failed.map((f) => [f.key, f.error]));
    } catch (err) {
      // deleteManyBestEffort promises not to throw; treat a broken store as failing everything.
      failedKeys = new Map(keyRows.map((r) => [r.key, errorText(err)]));
    }
    for (const r of keyRows) {
      const error = failedKeys.get(r.key);
      if (error === undefined) out.done.push(r.id);
      else out.failed.push({ id: r.id, error });
    }
  }
  for (const r of rows.filter((r) => r.isPrefix)) {
    try {
      const listed = await ctx.blobs.list(r.key);
      const { failed } = await ctx.blobs.deleteManyBestEffort(listed.map((b) => b.key));
      if (failed.length === 0) out.done.push(r.id);
      else
        out.failed.push({
          id: r.id,
          error: `${failed.length} object(s) not deleted (first: ${failed[0]!.key}: ${failed[0]!.error})`,
        });
    } catch (err) {
      out.failed.push({ id: r.id, error: errorText(err) });
    }
  }
  return out;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_CHARS);
}

/**
 * Removes the rows whose deletion succeeded and records the error on the others. `bump` counts a
 * failed attempt and schedules the next one (the in-process flush); a drained row was already
 * counted and rescheduled when it was claimed.
 */
async function settle(db: Executor, attempt: Attempt, now: Date, bump: boolean): Promise<void> {
  if (attempt.done.length > 0)
    await db.delete(pendingBlobDeletes).where(inArray(pendingBlobDeletes.id, attempt.done));
  for (const f of attempt.failed) {
    await db
      .update(pendingBlobDeletes)
      .set({
        lastError: f.error.slice(0, MAX_ERROR_CHARS),
        ...(bump
          ? {
              attempts: sql`${pendingBlobDeletes.attempts} + 1`,
              nextAttemptAt: nextAttemptSql(now, sql`${pendingBlobDeletes.attempts} + 1`),
            }
          : {}),
      })
      .where(eq(pendingBlobDeletes.id, f.id));
  }
}

/**
 * The first attempt at deletions queued by `enqueueBlobDeletes`, after their transaction
 * committed. Never throws: what it can't delete stays queued for cleanup.
 */
export async function flushBlobDeletes(
  ctx: Pick<ServiceContext, "db" | "blobs" | "clock" | "logger">,
  ...pending: ReadonlyArray<PendingBlobDeletes | null | undefined>
): Promise<void> {
  const rows = pending.flatMap((p) => p?.rows ?? []);
  if (rows.length === 0) return;
  const attempt = await attemptDeletes(ctx, rows);
  if (attempt.failed.length > 0)
    ctx.logger?.warn(
      { failed: attempt.failed.length, first: attempt.failed[0]?.error },
      "blob deletion failed; cleanup will retry",
    );
  try {
    await settle(ctx.db, attempt, ctx.clock.now(), true);
  } catch (err) {
    // The rows stay as they were and cleanup retries them (deleting twice is harmless).
    ctx.logger?.error({ err }, "recording blob deletion results failed");
  }
}

/**
 * Deletes blobs that were never part of a committed change (a write whose transaction failed or
 * lost a race), through the outbox so a failure is retried. Never throws: when the database is
 * the problem, it falls back to one direct best-effort attempt.
 */
export async function discardBlobs(
  ctx: Pick<ServiceContext, "db" | "blobs" | "clock" | "logger">,
  keys: ReadonlyArray<string | null | undefined>,
  reason: BlobDeleteReason,
): Promise<void> {
  const list = keys.filter((k): k is string => !!k);
  if (list.length === 0) return;
  let pending: PendingBlobDeletes;
  try {
    pending = await enqueueBlobDeletes(ctx.db, list, { reason, now: ctx.clock.now() });
  } catch (err) {
    ctx.logger?.error({ err, count: list.length }, "queueing blob deletion failed");
    const { failed } = await ctx.blobs
      .deleteManyBestEffort(list)
      .catch((e: unknown) => ({ failed: [{ key: list[0]!, error: errorText(e) }] }));
    if (failed.length > 0)
      ctx.logger?.error({ count: failed.length, first: failed[0] }, "blob deletion failed");
    return;
  }
  await flushBlobDeletes(ctx, pending);
}

export interface DrainReport {
  /** Rows whose blobs are now gone. */
  deleted: number;
  /** Rows that failed again (retried later). */
  failed: number;
}

/**
 * Retries due deletions (cleanup). Rows are claimed with `FOR UPDATE SKIP LOCKED` and
 * rescheduled in the same statement (attempts + 1, next try after 2^attempts minutes, at most a
 * day), so overlapping runs never take the same row and a crash mid-run just delays it.
 */
export async function drainBlobDeletes(
  ctx: Pick<ServiceContext, "db" | "blobs" | "clock" | "logger">,
  limit: number = BLOB_DELETE_DRAIN_LIMIT,
): Promise<DrainReport> {
  const now = ctx.clock.now();
  const due = ctx.db
    .select({ id: pendingBlobDeletes.id })
    .from(pendingBlobDeletes)
    .where(lte(pendingBlobDeletes.nextAttemptAt, now))
    .orderBy(asc(pendingBlobDeletes.nextAttemptAt))
    .limit(limit)
    .for("update", { skipLocked: true });
  const claimed = await ctx.db
    .update(pendingBlobDeletes)
    .set({
      attempts: sql`${pendingBlobDeletes.attempts} + 1`,
      nextAttemptAt: nextAttemptSql(now, sql`${pendingBlobDeletes.attempts} + 1`),
    })
    .where(inArray(pendingBlobDeletes.id, due))
    .returning({
      id: pendingBlobDeletes.id,
      key: pendingBlobDeletes.key,
      isPrefix: pendingBlobDeletes.isPrefix,
    });
  if (claimed.length === 0) return { deleted: 0, failed: 0 };
  const attempt = await attemptDeletes(ctx, claimed);
  await settle(ctx.db, attempt, now, false);
  if (attempt.failed.length > 0)
    ctx.logger?.warn(
      { failed: attempt.failed.length, first: attempt.failed[0]?.error },
      "queued blob deletions failed again",
    );
  return { deleted: attempt.done.length, failed: attempt.failed.length };
}
