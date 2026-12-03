import { and, eq, isNull, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import { traceManualRedactions, traceRevisions, traceSearchChunks, traces } from "../db/schema.js";
import { blobKeys } from "../storage/blob-store.js";
import { enqueueBlobDeletes, flushBlobDeletes, type PendingBlobDeletes } from "./blob-outbox.js";

/**
 * Purges the content of a moderator-removed trace: every blob under `traces/<id>/`, the search
 * chunks, the remembered manual redactions and the text columns (title, description, tags, first
 * prompt). The row itself stays as a
 * moderation record (status, reason, dates, stats) and keeps blocking re-uploads of the session.
 *
 * Does nothing unless the trace is removed, not on legal hold and not purged yet; returns whether
 * it purged. `inTx` runs in the same transaction after a purge (the owner's delete uses it for
 * the credit clawback).
 */
export async function purgeRemovedTraceContent(
  ctx: Pick<ServiceContext, "db" | "blobs" | "clock" | "logger">,
  traceId: string,
  now: Date,
  inTx?: (tx: Executor) => Promise<unknown>,
): Promise<boolean> {
  const purged = await ctx.db.transaction(async (tx): Promise<PendingBlobDeletes | null> => {
    const rows = await tx
      .update(traces)
      .set({
        blobKey: null,
        title: "",
        description: null,
        tags: sql`'{}'::text[]`,
        headerPrompt: "",
        headerVector: null,
        contentPurgedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(traces.id, traceId),
          eq(traces.status, "removed"),
          isNull(traces.legalHoldAt),
          isNull(traces.contentPurgedAt),
        ),
      )
      .returning({ id: traces.id });
    if (rows.length === 0) return null;
    await tx.delete(traceSearchChunks).where(eq(traceSearchChunks.traceId, traceId));
    // The remembered "Redact selection" strings are content too (a removed session cannot be
    // uploaded again, so nothing needs them).
    await tx.delete(traceManualRedactions).where(eq(traceManualRedactions.traceId, traceId));
    await tx
      .update(traceRevisions)
      .set({ blobDeletedAt: now })
      .where(and(eq(traceRevisions.traceId, traceId), isNull(traceRevisions.blobDeletedAt)));
    if (inTx) await inTx(tx);
    // Every revision and converted copy lives under traces/<id>/; the deletion is owed from the
    // moment the purge commits, and retried until the bucket confirms it.
    return enqueueBlobDeletes(tx, [{ key: blobKeys.tracePrefix(traceId), isPrefix: true }], {
      reason: "content_purged",
      now,
    });
  });
  if (!purged) return false;
  await flushBlobDeletes(ctx, purged);
  return true;
}
