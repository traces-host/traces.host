import { compareVersions } from "@traces-host/api-contract";
import { parseTrace, refreshDerived, type Trace } from "@traces-host/format";
import { applyCostEstimates, type CostEstimateResult } from "@traces-host/pricing";
import { and, eq, lt } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import {
  collections,
  type TraceRow,
  type TraceStatusValue,
  traces,
  uploads,
} from "../db/schema.js";
import type { RankingService } from "../ranking/service.js";
import { BlobNotFoundError } from "../storage/blob-store.js";
import { DecompressedTooLargeError, gunzipGuarded } from "../util/gzip.js";
import { discardBlobs, enqueueBlobDeletes, flushBlobDeletes } from "./blob-outbox.js";
import { collectionRoleOf, insertCollectionItems } from "./collections.js";
import { earnForTrace } from "./credit.js";
import { loadManualRedactions, ManualRedactionsUnavailableError } from "./manual-redactions.js";
import {
  applyLiveRevision,
  insertRevisionRow,
  nextRevisionNumber,
  purgeSupersededBlobs as purgeSupersededRevisionBlobs,
  supersedeRevision,
  writeRevisionBlob,
} from "./revisions.js";
import { hasMinimumContent } from "./trace-content.js";

/** A failure that retrying cannot fix (bad input). */
export class ProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProcessingError";
  }
}

export type ProcessOutcome =
  | { result: "skipped"; reason: string }
  | { result: "failed"; traceId: string; error: string }
  | {
      result: "processed";
      traceId: string;
      status: TraceStatusValue;
      revision: number;
      /** The upload was stored as the trace's pending revision (live revision unchanged). */
      pending?: true;
    };

/**
 * Decides the trace status after a successful processing run. Redaction happens only on the
 * client (the CLI blocks uploads that fail its verification), so the server never holds a
 * trace back on content.
 */
export function decideStatus(input: {
  previousStatus: TraceStatusValue;
  hadRevision: boolean;
  publishRequested: boolean;
}): TraceStatusValue {
  // Re-uploads never escape a moderation quarantine.
  if (input.previousStatus === "quarantined") return "quarantined";
  if (input.hadRevision && input.previousStatus === "published") return "published";
  return input.publishRequested ? "published" : "draft";
}

/**
 * The trace's own `redaction.redactor_version` must be a traces redactor (`redact@x.y.z`) at least
 * `min`. The `x-traces-client` header the web gates on can be forged; this reads what the client
 * actually wrote into the trace. Neither proves the trace was redacted (a modified client can
 * write any version), which docs/REDACTION.md states under Limitations.
 */
export function checkTraceRedactorVersion(trace: Trace, min: string | undefined): void {
  if (!min || compareVersions(min, "0.0.0") <= 0) return;
  const version = trace.redaction?.redactor_version ?? "";
  if (!/^redact@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version))
    throw new ProcessingError(
      `Trace was not redacted by a recognised traces redactor (got "${version.slice(0, 40)}"); upgrade the traces CLI and upload again`,
    );
  if (compareVersions(version, min) < 0)
    throw new ProcessingError(
      `Trace was redacted by ${version}, older than the minimum redact@${min.replace(/^redact@/, "")}; upgrade the traces CLI (npm i -g @traces-host/cli@latest) and upload again`,
    );
}

function isPermanent(err: unknown): boolean {
  if (
    err instanceof ProcessingError ||
    err instanceof DecompressedTooLargeError ||
    err instanceof SyntaxError
  )
    return true;
  if (err instanceof BlobNotFoundError) return true;
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && code.startsWith("Z_"); // zlib: corrupt gzip
}

export type ProcessingService = ReturnType<typeof createProcessingService>;

export function createProcessingService(ctx: ServiceContext, deps: { ranking: RankingService }) {
  const { db, clock, config } = ctx;
  const log = ctx.logger;

  /**
   * Reads an upload and parses its JSON. The decompressed buffer and the string decoded from it
   * live only inside this call, so they can be collected before the trace is validated and
   * copied (docs/plans/BETA_READINESS_PLAN.md §C5).
   */
  async function readUploadJson(
    blobKey: string,
    expected: { sizeBytes: number; sha256: string },
  ): Promise<unknown> {
    const text = await readUploadText(blobKey, expected);
    try {
      return JSON.parse(text);
    } catch {
      throw new ProcessingError("Body is not valid JSON");
    }
  }

  async function readUploadText(
    blobKey: string,
    expected: { sizeBytes: number; sha256: string },
  ): Promise<string> {
    const stream = await ctx.blobs.getStream(blobKey);
    const { data, compressedBytes, compressedSha256 } = await gunzipGuarded(
      stream,
      config.limits.maxDecompressedBytes,
    );
    if (compressedBytes !== expected.sizeBytes)
      throw new ProcessingError("Uploaded size does not match the declared size");
    if (compressedSha256 !== expected.sha256)
      throw new ProcessingError("Uploaded body does not match the declared sha256");
    return data.toString("utf8");
  }

  async function loadAndValidate(
    blobKey: string,
    expected: { sizeBytes: number; sha256: string },
  ): Promise<Trace> {
    // The raw parsed value is only an argument: once validated, only the schema's copy remains.
    return validateUpload(await readUploadJson(blobKey, expected));
  }

  function validateUpload(json: unknown): Trace {
    const parsed = parseTrace(json);
    if (!parsed.ok)
      throw new ProcessingError(`Invalid traces.host/v1 trace: ${parsed.issues.join("; ")}`);
    if (!hasMinimumContent(parsed.trace)) {
      throw new ProcessingError(
        "A trace needs at least one user message and one assistant message",
      );
    }
    // The server does not redact: only traces redacted on the client are accepted.
    if (!parsed.trace.redaction) {
      throw new ProcessingError(
        "Trace has no redaction summary; upload it with the traces CLI, which redacts it on your machine",
      );
    }
    return parsed.trace;
  }

  async function markFailed(
    uploadId: string,
    traceId: string,
    blobKey: string,
    message: string,
  ): Promise<void> {
    const now = clock.now();
    const queued = await db.transaction(async (tx) => {
      await tx
        .update(uploads)
        .set({ status: "failed", error: message, processedAt: now })
        .where(eq(uploads.id, uploadId));
      const queued = await enqueueBlobDeletes(tx, [blobKey], { reason: "upload_failed", now });
      const [t] = await tx
        .select({ revision: traces.revision })
        .from(traces)
        .where(eq(traces.id, traceId));
      if (!t) return queued;
      // A failed re-upload leaves the existing revision (and status) untouched.
      await tx
        .update(traces)
        .set(
          t.revision === 0
            ? { status: "failed", lastError: message, updatedAt: now }
            : { lastError: message, updatedAt: now },
        )
        .where(eq(traces.id, traceId));
      return queued;
    });
    await flushBlobDeletes(ctx, queued);
  }

  /**
   * The canonical revision for an upload: owner title rules, remembered manual redactions,
   * derived fields and cost estimates.
   */
  function buildCanonical(
    input: Trace,
    traceId: string,
    current: TraceRow,
    manualStrings: string[],
  ): { canonical: Trace; pricing: CostEstimateResult } {
    // A title the owner set on the web is kept (and the stored blob must agree with it);
    // otherwise every upload refreshes the derived title.
    const title = current.titleSource === "user" && current.title ? current.title : input.title;
    let base: Trace = { ...input, id: traceId, title };
    if (manualStrings.length > 0)
      base = ctx.redact.applyManualRedactions(base, manualStrings).trace;
    const pricing = applyCostEstimates(refreshDerived(base));
    return { canonical: pricing.trace, pricing };
  }

  /**
   * Worker entry point for `trace.process`. Idempotent: uploads that are not in `processing`
   * are skipped. Transient errors are rethrown (job retry) unless `finalAttempt` is set,
   * in which case the trace is marked failed.
   *
   * An upload of a published trace that did not ask to publish becomes the trace's pending
   * revision: stored, but the live revision (columns, search, ranking, exports) is untouched
   * until the owner publishes or discards it. Every other upload becomes the live revision.
   */
  async function processTrace(
    uploadId: string,
    opts: { finalAttempt?: boolean; minRedactorVersion?: string } = {},
  ): Promise<ProcessOutcome> {
    const finalAttempt = opts.finalAttempt ?? true;
    const [up] = await db.select().from(uploads).where(eq(uploads.id, uploadId));
    if (!up) return { result: "skipped", reason: "upload not found" };
    if (up.status !== "processing") return { result: "skipped", reason: `upload is ${up.status}` };

    let writtenKey: string | null = null;
    try {
      const input = await loadAndValidate(up.blobKey, up);
      checkTraceRedactorVersion(input, opts.minRedactorVersion);

      const [current] = await db.select().from(traces).where(eq(traces.id, up.traceId));
      if (!current) return { result: "skipped", reason: "trace deleted" };
      const revision = await nextRevisionNumber(db, current);

      let manualStrings: string[];
      try {
        manualStrings = await loadManualRedactions(db, config.secretBox, up.traceId);
      } catch (err) {
        if (!(err instanceof ManualRedactionsUnavailableError)) throw err;
        log?.error({ traceId: up.traceId, reason: err.message }, "manual redactions unavailable");
        throw new ProcessingError(
          "This trace has manual redactions the server cannot re-apply right now, so the upload was not applied. Try again later.",
        );
      }
      const { canonical, pricing } = buildCanonical(input, up.traceId, current, manualStrings);
      const stored = await writeRevisionBlob(ctx, up.traceId, revision, canonical);
      writtenKey = stored.blobKey;

      const now = clock.now();

      const outcome = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select()
          .from(traces)
          .where(eq(traces.id, up.traceId))
          .for("update");
        const [stillProcessing] = await tx
          .select({ id: uploads.id })
          .from(uploads)
          .where(and(eq(uploads.id, uploadId), eq(uploads.status, "processing")));
        if (
          !locked ||
          !stillProcessing ||
          locked.revision !== current.revision ||
          locked.pendingRevision !== current.pendingRevision
        )
          return null;

        // Decided on the locked row: the owner may have published or unpublished meanwhile.
        const hadRevision = locked.revision > 0;
        const pending = hadRevision && locked.status === "published" && !up.publish;
        const status = decideStatus({
          previousStatus: locked.status,
          hadRevision,
          publishRequested: up.publish,
        });
        let invalidated: string[] = [];
        if (pending) {
          // A newer pending upload replaces the previous one (its blob is purged below).
          if (locked.pendingRevision !== null)
            await supersedeRevision(tx, up.traceId, locked.pendingRevision, now);
          await insertRevisionRow(tx, up.traceId, stored, "upload", now);
          await tx
            .update(traces)
            .set({ pendingRevision: revision, lastError: null, updatedAt: now })
            .where(eq(traces.id, up.traceId));
        } else {
          invalidated = await applyLiveRevision(tx, ctx, deps.ranking, {
            traceId: up.traceId,
            locked,
            stored,
            canonical,
            pricing,
            status,
            now,
            redactorVersionClient: up.redactorVersionClient,
            insertRow: { source: "upload" },
          });
          // Live as published: the session earns credit for its new tokens (§9).
          if (status === "published") await earnForTrace(tx, up.traceId, now);
        }
        await tx
          .update(uploads)
          .set({ status: "processed", processedAt: now })
          .where(eq(uploads.id, uploadId));
        let collection: "added" | "skipped" | null = null;
        if (up.collectionId && (status === "draft" || status === "published")) {
          // Re-check membership: the uploader may have been removed since the upload started.
          const [c] = await tx
            .select({ id: collections.id, ownerId: collections.ownerId })
            .from(collections)
            .where(eq(collections.id, up.collectionId));
          const role = c ? await collectionRoleOf(tx, c, up.userId) : null;
          if (c && role) {
            const r = await insertCollectionItems(tx, c.id, [up.traceId], {
              addedBy: up.userId,
              now,
              maxItems: config.limits.collectionMaxItems,
            });
            collection = r.added.length ? "added" : "skipped";
          } else collection = "skipped";
        }
        // The upload file and invalidated exports are now unreachable (§C4).
        const queued = await enqueueBlobDeletes(tx, [up.blobKey, ...invalidated], {
          reason: "upload_consumed",
          now,
        });
        return { queued, collection, status, pending };
      });

      if (!outcome) {
        // Lost a race (trace deleted/updated concurrently): drop what we wrote.
        await discardBlobs(ctx, [stored.blobKey], "write_discarded");
        return { result: "skipped", reason: "trace changed during processing" };
      }
      writtenKey = null;
      const { status, pending } = outcome;
      await flushBlobDeletes(ctx, outcome.queued);
      await purgeSupersededBlobs(up.traceId);
      log?.info(
        {
          traceId: up.traceId,
          revision,
          status,
          pending,
          manualRedactions: manualStrings.length,
          collectionId: up.collectionId,
          collection: outcome.collection,
        },
        "trace processed",
      );
      return {
        result: "processed",
        status,
        traceId: up.traceId,
        revision,
        ...(pending ? { pending: true as const } : {}),
      };
    } catch (err) {
      if (writtenKey) await discardBlobs(ctx, [writtenKey], "write_discarded");
      const permanent = isPermanent(err);
      if (!permanent && !finalAttempt) throw err;
      const message =
        err instanceof DecompressedTooLargeError
          ? `Decompressed trace exceeds ${config.limits.maxDecompressedBytes} bytes`
          : err instanceof BlobNotFoundError
            ? "Upload body not found"
            : permanent
              ? (err as Error).message
              : "Processing failed; please retry the upload";
      log?.warn({ err, uploadId, traceId: up.traceId, permanent }, "trace processing failed");
      await markFailed(uploadId, up.traceId, up.blobKey, message);
      return { result: "failed", traceId: up.traceId, error: message };
    }
  }

  /** Deletes blobs of superseded revisions of one trace (cleanup does the same globally). */
  function purgeSupersededBlobs(traceId?: string, olderThan?: Date): Promise<number> {
    return purgeSupersededRevisionBlobs(ctx, traceId, olderThan);
  }

  /**
   * Fails uploads still `processing` that were created before `before`: their job was lost (the
   * enqueue failed after commit, or the last attempt timed out before `markFailed`). Without this
   * their file, row and placeholder trace would never be cleaned up.
   */
  async function failStuckUploads(before: Date): Promise<number> {
    const stuck = await db
      .select({ id: uploads.id, traceId: uploads.traceId, blobKey: uploads.blobKey })
      .from(uploads)
      .where(and(eq(uploads.status, "processing"), lt(uploads.createdAt, before)));
    for (const up of stuck) {
      await markFailed(
        up.id,
        up.traceId,
        up.blobKey,
        "Processing did not finish; please retry the upload",
      );
    }
    return stuck.length;
  }

  return { processTrace, purgeSupersededBlobs, failStuckUploads };
}
