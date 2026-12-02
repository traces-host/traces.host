import type {
  CreateUploadRequest,
  CreateUploadResponse,
  TraceStatus,
} from "@traces-host/api-contract";
import { and, eq, inArray } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import { collections, traces, type UploadRow, uploads } from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound, payloadTooLarge } from "../errors.js";
import { newId } from "../ids.js";
import { JOB_NAMES } from "../queue/jobs.js";
import { RATE_LIMITS } from "../ranking/constants.js";
import { blobKeys } from "../storage/blob-store.js";
import { collectionRoleOf } from "./collections.js";
import type { RateLimitService } from "./rate-limit.js";
import { loadActiveUser, requireAcceptedTerms } from "./shared.js";

export interface ClientInfo {
  /** e.g. "cli/0.3.1" (traces CLI) or "traces-code/0.1.0" (Traces Code) from x-traces-client. */
  clientVersion?: string | null;
  /** e.g. "redact@1.0.0". */
  redactorVersion?: string | null;
}

/**
 * Parses `x-traces-client: cli/<ver> redact/<ver>` (traces CLI) or `traces-code/<ver>` (Traces
 * Code, which calls the API but never uploads). The client prefix is kept so version checks can
 * tell the two apart.
 */
export function parseClientHeader(value: string | null | undefined): ClientInfo {
  if (!value) return {};
  const agent = /\btraces-code\/([\w.+-]+)/.exec(value)?.[1];
  const cli = /\bcli\/([\w.+-]+)/.exec(value)?.[1];
  const redact = /\bredact\/([\w.+-]+)/.exec(value)?.[1];
  return {
    clientVersion: agent ? `traces-code/${agent}` : cli ? `cli/${cli}` : null,
    redactorVersion: redact ? `redact@${redact}` : null,
  };
}

export type UploadService = ReturnType<typeof createUploadService>;

export function createUploadService(ctx: ServiceContext, deps: { rateLimit: RateLimitService }) {
  const { db, clock, config } = ctx;

  /**
   * Starts an upload: validates size, finds-or-creates the trace for (user, sourceKeyHash),
   * and returns a presigned PUT for `incoming/<uploadId>.json.gz`.
   */
  async function createUpload(
    userId: string,
    req: CreateUploadRequest,
    client: ClientInfo = {},
  ): Promise<CreateUploadResponse> {
    const now = clock.now();
    const user = await loadActiveUser(db, userId);
    if (req.publish) requireAcceptedTerms(user);
    if (req.sizeBytes > config.limits.maxUploadBytes) {
      throw payloadTooLarge(`Upload exceeds ${config.limits.maxUploadBytes} bytes (gzipped)`, {
        maxBytes: config.limits.maxUploadBytes,
      });
    }
    if (!/^[a-f0-9]{64}$/.test(req.sha256) || !/^[a-f0-9]{64}$/.test(req.sourceKeyHash)) {
      throw badRequest("sha256 and sourceKeyHash must be lowercase hex sha256");
    }
    const collectionId = req.collectionId ? await checkCollection(userId, req.collectionId) : null;
    await deps.rateLimit.consumeOrThrow(`upload:${userId}`, 1, RATE_LIMITS.upload);

    const uploadId = newId("upload");
    const key = blobKeys.incoming(uploadId);
    const { traceId, isUpdate } = await db.transaction(async (tx) => {
      await tx
        .insert(traces)
        .values({
          id: newId("trace"),
          userId,
          status: "uploading",
          sourceKeyHash: req.sourceKeyHash,
          agent: req.agent,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: [traces.userId, traces.sourceKeyHash] });
      const [t] = await tx
        .select({
          id: traces.id,
          status: traces.status,
          revision: traces.revision,
          agent: traces.agent,
        })
        .from(traces)
        .where(and(eq(traces.userId, userId), eq(traces.sourceKeyHash, req.sourceKeyHash)))
        .for("update");
      if (!t) throw new Error("trace row missing after upsert");
      if (t.status === "removed")
        throw forbidden("This trace was removed by a moderator and cannot be re-uploaded");
      if (t.agent !== req.agent)
        throw conflict("sourceKeyHash belongs to a trace from a different agent");
      const busy = await tx
        .select({ id: uploads.id })
        .from(uploads)
        .where(and(eq(uploads.traceId, t.id), eq(uploads.status, "processing")));
      if (busy.length > 0)
        throw conflict("A previous upload of this trace is still being processed");
      // Supersede earlier uploads that were never completed (cleanup deletes their objects).
      await tx
        .update(uploads)
        .set({ status: "expired", error: "Superseded by a newer upload" })
        .where(and(eq(uploads.traceId, t.id), eq(uploads.status, "pending")));
      const update = t.revision > 0;
      await tx.insert(uploads).values({
        id: uploadId,
        userId,
        traceId: t.id,
        sourceKeyHash: req.sourceKeyHash,
        agent: req.agent,
        sizeBytes: req.sizeBytes,
        sha256: req.sha256,
        publish: req.publish ?? false,
        collectionId,
        isUpdate: update,
        blobKey: key,
        status: "pending",
        clientVersion: client.clientVersion ?? null,
        redactorVersionClient: client.redactorVersion ?? null,
        createdAt: now,
        expiresAt: new Date(now.getTime() + config.limits.uploadUrlTtlSec * 1000),
      });
      return { traceId: t.id, isUpdate: update };
    });

    const put = await ctx.blobs.presignPut(key, {
      contentLength: req.sizeBytes,
      sha256Hex: req.sha256,
      contentType: "application/gzip",
      expiresInSec: config.limits.uploadUrlTtlSec,
    });
    return {
      uploadId,
      traceId,
      isUpdate,
      collectionId,
      putUrl: put.url,
      putHeaders: put.headers,
      expiresAt: put.expiresAt.toISOString(),
    };
  }

  /**
   * The uploader must own or contribute to the collection, and it must have room. (Membership is
   * checked again when the processed trace is added.)
   */
  async function checkCollection(userId: string, collectionId: string): Promise<string> {
    const [c] = await db
      .select({
        id: collections.id,
        ownerId: collections.ownerId,
        itemCount: collections.itemCount,
      })
      .from(collections)
      .where(eq(collections.id, collectionId));
    const role = c ? await collectionRoleOf(db, c, userId) : null;
    if (!c || !role) throw notFound("Collection");
    if (c.itemCount >= config.limits.collectionMaxItems)
      throw conflict(`A collection can hold at most ${config.limits.collectionMaxItems} traces`);
    return c.id;
  }

  /**
   * Verifies the PUT landed with the declared size, marks processing and enqueues trace.process.
   * `minRedactorVersion` (the web's MIN_REDACTOR_VERSION) travels with the job: processing rejects
   * a trace whose own `redaction.redactor_version` is older, since the header can be forged.
   */
  async function completeUpload(
    userId: string,
    uploadId: string,
    opts: { minRedactorVersion?: string } = {},
  ): Promise<{ traceId: string; status: TraceStatus }> {
    const now = clock.now();
    const [up] = await db
      .select()
      .from(uploads)
      .where(and(eq(uploads.id, uploadId), eq(uploads.userId, userId)));
    if (!up) throw notFound("Upload");
    if (up.status === "processing" || up.status === "processed")
      return { traceId: up.traceId, status: await traceStatus(up.traceId) };
    if (up.status !== "pending") throw conflict(`Upload is ${up.status}`, { status: up.status });
    if (now.getTime() - up.createdAt.getTime() > config.limits.incomingOrphanHours * 3_600_000) {
      throw conflict("Upload session expired; start a new upload", { status: "expired" });
    }
    const head = await ctx.blobs.head(up.blobKey);
    if (!head) throw badRequest("Upload body not found; PUT the file before completing");
    if (head.size !== up.sizeBytes) {
      await ctx.blobs.delete(up.blobKey);
      await db
        .update(uploads)
        .set({ status: "failed", error: "Size mismatch" })
        .where(eq(uploads.id, uploadId));
      throw badRequest(`Uploaded size ${head.size} does not match declared size ${up.sizeBytes}`);
    }

    const status = await db.transaction(async (tx) => {
      const moved = await tx
        .update(uploads)
        .set({ status: "processing", completedAt: now })
        .where(and(eq(uploads.id, uploadId), eq(uploads.status, "pending")))
        .returning({ id: uploads.id });
      const current = async () =>
        (
          await tx.select({ status: traces.status }).from(traces).where(eq(traces.id, up.traceId))
        )[0]?.status ?? "failed";
      if (moved.length === 0) return current();
      // First uploads show as "processing"; updates keep the current revision visible meanwhile.
      const [t] = await tx
        .update(traces)
        .set({ status: "processing", updatedAt: now })
        .where(and(eq(traces.id, up.traceId), inArray(traces.status, ["uploading", "failed"])))
        .returning({ status: traces.status });
      return t?.status ?? current();
    });
    await ctx.queue.send(
      JOB_NAMES.traceProcess,
      opts.minRedactorVersion
        ? { uploadId, minRedactorVersion: opts.minRedactorVersion }
        : { uploadId },
      { singletonKey: uploadId },
    );
    return { traceId: up.traceId, status };
  }

  async function traceStatus(traceId: string): Promise<TraceStatus> {
    const [t] = await db
      .select({ status: traces.status })
      .from(traces)
      .where(eq(traces.id, traceId));
    if (!t) throw notFound("Trace");
    return t.status;
  }

  async function getUpload(userId: string, uploadId: string): Promise<UploadRow> {
    const [up] = await db
      .select()
      .from(uploads)
      .where(and(eq(uploads.id, uploadId), eq(uploads.userId, userId)));
    if (!up) throw notFound("Upload");
    return up;
  }

  return { createUpload, completeUpload, getUpload };
}
