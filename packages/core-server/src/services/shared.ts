import { and, eq, inArray, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import { auditLog, exportsTable, exportTraces, type UserRow, users } from "../db/schema.js";
import { forbidden, notFound, unauthorized } from "../errors.js";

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
