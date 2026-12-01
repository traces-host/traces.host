/**
 * Revision plumbing shared by processing (uploads), owner edits and pending-revision review:
 * revision numbering, revision blobs, making a revision live, and purging superseded blobs.
 */
import { randomUUID } from "node:crypto";
import type { Trace } from "@traces-host/format";
import type { CostEstimateResult } from "@traces-host/pricing";
import { and, eq, isNull, lt, ne, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import { type TraceRow, type TraceStatusValue, traceRevisions, traces } from "../db/schema.js";
import type { RankingService } from "../ranking/service.js";
import { firstPrompt, reindexTrace } from "../search/indexing.js";
import { blobKeys } from "../storage/blob-store.js";
import { gzipJson, sha256Hex } from "../util/gzip.js";
import { invalidateExportsForTraces } from "./shared.js";
import { clientRiskFlags, extractTraceColumns } from "./trace-content.js";

/**
 * Number for the next revision written to a trace: above the live and pending revisions and
 * above every recorded one (a discarded pending revision keeps its number).
 */
export async function nextRevisionNumber(
  db: Executor,
  t: Pick<TraceRow, "id" | "revision" | "pendingRevision">,
): Promise<number> {
  const [r] = await db
    .select({ max: sql<number | null>`max(${traceRevisions.revision})` })
    .from(traceRevisions)
    .where(eq(traceRevisions.traceId, t.id));
  return Math.max(t.revision, t.pendingRevision ?? 0, Number(r?.max ?? 0)) + 1;
}

/** A canonical trace written to `traces/<id>/r<revision>-<tag>.json.gz`. */
export interface StoredRevision {
  revision: number;
  blobKey: string;
  contentSha256: string;
  /** Uncompressed JSON bytes. */
  sizeBytes: number;
  compressedBytes: number;
}

export async function writeRevisionBlob(
  ctx: Pick<ServiceContext, "blobs">,
  traceId: string,
  revision: number,
  canonical: Trace,
): Promise<StoredRevision> {
  const { gz, json, jsonBytes } = gzipJson(canonical);
  // A unique key per write. Two writers that pick the same revision number (a redelivered
  // processing job, two uploads of one trace, an upload racing an edit) must not share a key:
  // the loser's put would overwrite the winner's live blob, and its cleanup would delete it.
  const blobKey = blobKeys.traceRevision(traceId, revision, randomUUID().slice(0, 8));
  await ctx.blobs.put(blobKey, gz, { contentType: "application/gzip" });
  return {
    revision,
    blobKey,
    contentSha256: sha256Hex(json),
    sizeBytes: jsonBytes,
    compressedBytes: gz.length,
  };
}

/** Inserts the `trace_revisions` row for a stored revision. */
export async function insertRevisionRow(
  tx: Executor,
  traceId: string,
  stored: StoredRevision,
  source: "upload" | "manual_redaction" | "edit",
  now: Date,
): Promise<void> {
  await tx.insert(traceRevisions).values({
    traceId,
    revision: stored.revision,
    blobKey: stored.blobKey,
    contentSha256: stored.contentSha256,
    sizeBytes: stored.sizeBytes,
    source,
    createdAt: now,
  });
}

export interface ApplyLiveRevisionInput {
  traceId: string;
  /** The trace row as locked (`for update`) at the start of the transaction. */
  locked: TraceRow;
  stored: StoredRevision;
  /** The canonical trace in `stored` (its title becomes the trace title). */
  canonical: Trace;
  pricing: Pick<CostEstimateResult, "unpricedModels" | "pricingVersion">;
  status: TraceStatusValue;
  now: Date;
  /** Used when the canonical redaction summary names no redactor version. */
  redactorVersionClient: string | null;
  /** Insert the `trace_revisions` row too (null when it exists already, e.g. a pending one). */
  insertRow: { source: "upload" } | null;
}

/**
 * Makes `stored` the live revision, exactly as processing an upload does: refreshes every
 * column derived from the content, reindexes search, syncs ranking, supersedes every other open
 * revision (a pending one included) and clears `pending_revision`. Returns the blob keys of
 * invalidated exports, to delete after the transaction commits.
 */
export async function applyLiveRevision(
  tx: Executor,
  ctx: Pick<ServiceContext, "config">,
  ranking: RankingService,
  input: ApplyLiveRevisionInput,
): Promise<string[]> {
  const { traceId, locked, stored, canonical, now, status } = input;
  const limits = ctx.config.limits;
  await tx
    .update(traces)
    .set({
      ...extractTraceColumns(canonical, input.pricing),
      status,
      revision: stored.revision,
      pendingRevision: null,
      title: canonical.title,
      blobKey: stored.blobKey,
      contentSha256: stored.contentSha256,
      sizeBytes: stored.sizeBytes,
      compressedBytes: stored.compressedBytes,
      redactorVersionClient: canonical.redaction?.redactor_version ?? input.redactorVersionClient,
      redactorVersionServer: null,
      redactorPasses: canonical.redaction?.passes ?? [],
      redactionCounts: (canonical.redaction?.counts ?? {}) as Record<string, number>,
      riskFlags: clientRiskFlags(canonical.redaction),
      // Set only by the retired server verification pass; a new revision replaces that content.
      blocked: false,
      headerPrompt: firstPrompt(canonical).slice(0, limits.headerPromptChars),
      lastError: null,
      processedAt: now,
      updatedAt: now,
      ...(status === "published" && !locked.publishedAt ? { publishedAt: now } : {}),
    })
    .where(eq(traces.id, traceId));
  await tx
    .update(traceRevisions)
    .set({ supersededAt: now })
    .where(
      and(
        eq(traceRevisions.traceId, traceId),
        isNull(traceRevisions.supersededAt),
        ne(traceRevisions.revision, stored.revision),
      ),
    );
  if (input.insertRow) await insertRevisionRow(tx, traceId, stored, input.insertRow.source, now);
  const meta = { title: canonical.title, tags: locked.tags, description: locked.description };
  await reindexTrace(tx, traceId, canonical, meta, limits);
  await ranking.syncTraceStanding(tx, traceId, "trace_status");
  return locked.revision > 0 ? invalidateExportsForTraces(tx, [traceId], now) : [];
}

/** Marks one revision superseded (a replaced or discarded pending revision). */
export async function supersedeRevision(
  tx: Executor,
  traceId: string,
  revision: number,
  now: Date,
): Promise<void> {
  await tx
    .update(traceRevisions)
    .set({ supersededAt: now })
    .where(
      and(
        eq(traceRevisions.traceId, traceId),
        eq(traceRevisions.revision, revision),
        isNull(traceRevisions.supersededAt),
      ),
    );
}

/** The stored blob of one revision (to read a pending revision). */
export async function loadRevisionRow(db: Executor, traceId: string, revision: number) {
  const [row] = await db
    .select()
    .from(traceRevisions)
    .where(and(eq(traceRevisions.traceId, traceId), eq(traceRevisions.revision, revision)));
  return row ?? null;
}

/**
 * Deletes blobs of superseded revisions (of one trace, or all of them, optionally only those
 * superseded before `olderThan`) and records `blob_deleted_at`. Live and pending revisions are
 * never superseded, so they are never touched.
 */
export async function purgeSupersededBlobs(
  ctx: Pick<ServiceContext, "db" | "blobs" | "clock">,
  traceId?: string,
  olderThan?: Date,
): Promise<number> {
  const { db } = ctx;
  const conds = [isNull(traceRevisions.blobDeletedAt)];
  if (traceId) conds.push(eq(traceRevisions.traceId, traceId));
  if (olderThan) conds.push(lt(traceRevisions.supersededAt, olderThan));
  const rows = await db
    .select({
      traceId: traceRevisions.traceId,
      revision: traceRevisions.revision,
      blobKey: traceRevisions.blobKey,
      supersededAt: traceRevisions.supersededAt,
    })
    .from(traceRevisions)
    .where(and(...conds));
  const stale = rows.filter((r) => r.supersededAt !== null);
  if (stale.length === 0) return 0;
  const keys = stale.flatMap((r) => [
    r.blobKey,
    ...blobKeys.traceConvertedAll(r.traceId, r.revision),
  ]);
  await ctx.blobs.deleteMany(keys);
  const now = ctx.clock.now();
  for (const r of stale) {
    await db
      .update(traceRevisions)
      .set({ blobDeletedAt: now })
      .where(and(eq(traceRevisions.traceId, r.traceId), eq(traceRevisions.revision, r.revision)));
  }
  return stale.length;
}
