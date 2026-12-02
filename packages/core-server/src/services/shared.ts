import type { Readable } from "node:stream";
import { parseTrace, type Trace } from "@traces-host/format";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import {
  auditLog,
  exportsTable,
  exportTraces,
  type TraceRow,
  type UserRow,
  users,
} from "../db/schema.js";
import { conflict, forbidden, notFound, unauthorized } from "../errors.js";
import { hasAcceptedTerms, TERMS_VERSION } from "../legal.js";
import { BlobNotFoundError } from "../storage/blob-store.js";
import { gunzipGuarded } from "../util/gzip.js";

/** Who is making a request. `null` = anonymous. */
export type Viewer = { userId: string; role: "user" | "admin" } | null;

export const isAdmin = (v: Viewer): boolean => v?.role === "admin";

export function requireViewer(v: Viewer): { userId: string; role: "user" | "admin" } {
  if (!v) throw unauthorized();
  return v;
}

export function requireAdmin(v: Viewer): { userId: string; role: "admin" } {
  const u = requireViewer(v);
  if (u.role !== "admin") throw forbidden("Admin only");
  return { userId: u.userId, role: "admin" };
}

/** Loads an active (not banned) user or throws. */
export async function loadActiveUser(db: Executor, userId: string): Promise<UserRow> {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u) throw notFound("User");
  if (u.bannedAt) throw forbidden("Your account is banned", { reason: "banned" });
  return u;
}

/** Throws unless the user accepted the current Terms (required to publish). */
export function requireAcceptedTerms(u: UserRow): void {
  if (!hasAcceptedTerms(u)) {
    throw forbidden("Accept the current Terms of Service in Settings → Account before publishing", {
      reason: "terms_required",
      termsVersion: TERMS_VERSION,
    });
  }
}

/**
 * Expires cached exports that contain any of the given traces (deleted, re-revised, quarantined,
 * removed). Returns blob keys to delete after the transaction commits.
 */
export async function invalidateExportsForTraces(
  tx: Executor,
  traceIds: string[],
  now: Date,
): Promise<string[]> {
  if (traceIds.length === 0) return [];
  const rows = await tx
    .update(exportsTable)
    .set({
      status: "expired",
      error: "Invalidated: a trace in this export changed or was removed",
      expiresAt: now,
    })
    .where(
      and(
        inArray(exportsTable.status, ["queued", "building", "ready"]),
        inArray(
          exportsTable.id,
          tx
            .selectDistinct({ id: exportTraces.exportId })
            .from(exportTraces)
            .where(inArray(exportTraces.traceId, traceIds)),
        ),
      ),
    )
    .returning({ blobKey: exportsTable.blobKey });
  return rows.flatMap((r) => (r.blobKey ? [r.blobKey] : []));
}

/**
 * Decompressed-size guard for a stored canonical blob: its recorded JSON size when known (every
 * writer records the exact size), otherwise the global decompression-bomb limit.
 */
export function canonicalByteLimit(
  ctx: Pick<ServiceContext, "config">,
  t: Pick<TraceRow, "sizeBytes">,
): number {
  return t.sizeBytes > 0 ? t.sizeBytes + 1 : ctx.config.limits.maxDecompressedBytes;
}

/** A stored canonical blob, still gzipped and not yet read. */
export interface StoredBlob {
  /** The gzip object as stored. The caller consumes or destroys it. */
  stream: Readable;
  /** Size of the gzip object in the bucket. */
  compressedBytes: number;
  /** Most bytes the decompressed JSON may have (see `canonicalByteLimit`). */
  maxDecompressedBytes: number;
}

/**
 * Opens the stored canonical blob of a revision without decompressing or parsing it. Stored blobs
 * are written by the server after validation, so serving them as is is safe
 * (docs/plans/BETA_READINESS_PLAN.md W1).
 */
export async function openStoredBlob(
  ctx: Pick<ServiceContext, "blobs" | "config">,
  t: Pick<TraceRow, "blobKey" | "sizeBytes">,
): Promise<StoredBlob> {
  if (!t.blobKey) throw conflict("This trace has not been processed yet");
  const head = await ctx.blobs.head(t.blobKey);
  if (!head) throw new BlobNotFoundError(t.blobKey);
  return {
    stream: await ctx.blobs.getStream(t.blobKey),
    compressedBytes: head.size,
    maxDecompressedBytes: canonicalByteLimit(ctx, t),
  };
}

/** Reads and validates the stored canonical blob of a processed trace. */
export async function readCanonical(
  ctx: Pick<ServiceContext, "blobs" | "config">,
  t: Pick<TraceRow, "blobKey" | "sizeBytes">,
): Promise<Trace> {
  if (!t.blobKey) throw conflict("This trace has not been processed yet");
  const stream = await ctx.blobs.getStream(t.blobKey);
  const { data } = await gunzipGuarded(stream, canonicalByteLimit(ctx, t));
  const parsed = parseTrace(JSON.parse(data.toString("utf8")));
  if (!parsed.ok) throw new Error(`stored trace failed validation: ${parsed.issues[0]}`);
  return parsed.trace;
}

/** Best-effort blob deletion after a commit; failures are logged (cleanup retries what it can find). */
export async function deleteBlobsQuietly(
  ctx: Pick<ServiceContext, "blobs" | "logger">,
  keys: string[],
): Promise<void> {
  if (keys.length === 0) return;
  try {
    await ctx.blobs.deleteMany([...new Set(keys)]);
  } catch (err) {
    ctx.logger?.error({ err, count: keys.length }, "blob deletion failed");
  }
}

export async function writeAudit(
  tx: Executor,
  entry: {
    actorId: string | null;
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  },
  now: Date,
): Promise<void> {
  await tx.insert(auditLog).values({ ...entry, details: entry.details ?? {}, createdAt: now });
}

/** Lowercase URL slug from a title. */
export function slugify(title: string, max = 60): string {
  const s = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return s || "collection";
}

export const sqlNow = (d: Date) => sql`${d.toISOString()}::timestamptz`;
