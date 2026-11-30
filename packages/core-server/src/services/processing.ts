import { parseTrace, refreshDerived, type Trace } from "@traces-host/format";
import { applyCostEstimates } from "@traces-host/pricing";
import { emptyHints, type RedactResult } from "@traces-host/redact";
import { and, eq, isNull, lt } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import {
  type QuarantineSource,
  type TraceStatusValue,
  traceRevisions,
  traces,
  uploads,
} from "../db/schema.js";
import type { RankingService } from "../ranking/service.js";
import { firstPrompt, reindexTrace } from "../search/indexing.js";
import { BlobNotFoundError, blobKeys } from "../storage/blob-store.js";
import { DecompressedTooLargeError, gunzipGuarded, gzipJson, sha256Hex } from "../util/gzip.js";
import { deleteBlobsQuietly, invalidateExportsForTraces } from "./shared.js";
import {
  extractTraceColumns,
  hasHighSeverityFindings,
  hasMinimumContent,
  mergeRedaction,
  riskFlagsFor,
} from "./trace-content.js";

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
      blocked: boolean;
    };

/** Decides the trace status after a successful processing run. */
export function decideStatus(input: {
  previousStatus: TraceStatusValue;
  hadRevision: boolean;
  publishRequested: boolean;
  blocked: boolean;
  highFindings: boolean;
}): { status: TraceStatusValue; quarantineSource: QuarantineSource | null } {
  if (input.blocked) return { status: "quarantined", quarantineSource: "verification" };
  // Re-uploads never escape a moderation quarantine.
  if (input.previousStatus === "quarantined")
    return { status: "quarantined", quarantineSource: null };
  if (input.hadRevision && input.previousStatus === "published") {
    return { status: input.highFindings ? "draft" : "published", quarantineSource: null };
  }
  if (input.publishRequested && !input.highFindings)
    return { status: "published", quarantineSource: null };
  return { status: "draft", quarantineSource: null };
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

  async function loadAndValidate(
    blobKey: string,
    expected: { sizeBytes: number; sha256: string },
  ): Promise<Trace> {
    const stream = await ctx.blobs.getStream(blobKey);
    const { data, compressedBytes, compressedSha256 } = await gunzipGuarded(
      stream,
      config.limits.maxDecompressedBytes,
    );
    if (compressedBytes !== expected.sizeBytes)
      throw new ProcessingError("Uploaded size does not match the declared size");
    if (compressedSha256 !== expected.sha256)
      throw new ProcessingError("Uploaded body does not match the declared sha256");
    let json: unknown;
    try {
      json = JSON.parse(data.toString("utf8"));
    } catch {
      throw new ProcessingError("Body is not valid JSON");
    }
    const parsed = parseTrace(json);
    if (!parsed.ok)
      throw new ProcessingError(`Invalid traces.host/v1 trace: ${parsed.issues.join("; ")}`);
    if (!hasMinimumContent(parsed.trace)) {
      throw new ProcessingError(
        "A trace needs at least one user message and one assistant message",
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
    await db.transaction(async (tx) => {
      await tx
        .update(uploads)
        .set({ status: "failed", error: message, processedAt: now })
        .where(eq(uploads.id, uploadId));
      const [t] = await tx
        .select({ revision: traces.revision })
        .from(traces)
        .where(eq(traces.id, traceId));
      if (!t) return;
      // A failed re-upload leaves the existing revision (and status) untouched.
      await tx
        .update(traces)
        .set(
          t.revision === 0
            ? { status: "failed", lastError: message, updatedAt: now }
            : { lastError: message, updatedAt: now },
        )
        .where(eq(traces.id, traceId));
    });
    await deleteBlobsQuietly(ctx, [blobKey]);
  }

  /**
   * Worker entry point for `trace.process`. Idempotent: uploads that are not in `processing`
   * are skipped. Transient errors are rethrown (job retry) unless `finalAttempt` is set,
   * in which case the trace is marked failed.
   */
  async function processTrace(
    uploadId: string,
    opts: { finalAttempt?: boolean } = {},
  ): Promise<ProcessOutcome> {
    const finalAttempt = opts.finalAttempt ?? true;
    const [up] = await db.select().from(uploads).where(eq(uploads.id, uploadId));
    if (!up) return { result: "skipped", reason: "upload not found" };
    if (up.status !== "processing") return { result: "skipped", reason: `upload is ${up.status}` };

    let writtenKey: string | null = null;
    try {
      const input = await loadAndValidate(up.blobKey, up);
      const result: RedactResult = await ctx.redact.redactTrace(input, {
        mode: "server",
        hints: emptyHints(),
        ner: ctx.redact.ner,
      });
      const report = result.report;
      const blocked = result.blocked || !report.verification.passed;
      const highFindings = hasHighSeverityFindings(report);

      const [current] = await db.select().from(traces).where(eq(traces.id, up.traceId));
      if (!current) return { result: "skipped", reason: "trace deleted" };
      const hadRevision = current.revision > 0;
      const revision = current.revision + 1;

      // On updates the owner may have edited the title on the web; the stored blob must agree with it.
      const title = hadRevision && current.title ? current.title : result.trace.title;
      const priced = applyCostEstimates(
        refreshDerived({
          ...result.trace,
          id: up.traceId,
          title,
          redaction: mergeRedaction(input.redaction, report),
        }),
      );
      const canonical: Trace = priced.trace;
      const columns = extractTraceColumns(canonical, priced);
      const { gz, json, jsonBytes } = gzipJson(canonical);
      const blobKey = blobKeys.traceRevision(up.traceId, revision);
      await ctx.blobs.put(blobKey, gz, { contentType: "application/gzip" });
      writtenKey = blobKey;

      const decision = decideStatus({
        previousStatus: current.status,
        hadRevision,
        publishRequested: up.publish,
        blocked,
        highFindings,
      });
      const now = clock.now();
      const flags = riskFlagsFor(report, { blocked, clientRedacted: input.redaction !== null });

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
        if (!locked || !stillProcessing || locked.revision !== current.revision) return null;

        const quarantining = decision.status === "quarantined" && locked.status !== "quarantined";
        await tx
          .update(traces)
          .set({
            ...columns,
            status: decision.status,
            revision,
            title,
            blobKey,
            contentSha256: sha256Hex(json),
            sizeBytes: jsonBytes,
            compressedBytes: gz.length,
            redactorVersionClient: input.redaction?.redactor_version ?? up.redactorVersionClient,
            redactorVersionServer: report.redactorVersion,
            redactorPasses: canonical.redaction?.passes ?? [],
            redactionCounts: (canonical.redaction?.counts ?? {}) as Record<string, number>,
            riskFlags: flags,
            blocked,
            headerPrompt: firstPrompt(canonical).slice(0, config.limits.headerPromptChars),
            lastError: null,
            processedAt: now,
            updatedAt: now,
            ...(decision.status === "published" && !locked.publishedAt ? { publishedAt: now } : {}),
            ...(quarantining
              ? {
                  quarantineSource: decision.quarantineSource,
                  quarantineReason: "Server redaction verification failed",
                  statusBeforeQuarantine: hadRevision ? locked.status : "draft",
                  quarantinedAt: now,
                }
              : {}),
          })
          .where(eq(traces.id, up.traceId));
        await tx
          .update(traceRevisions)
          .set({ supersededAt: now })
          .where(and(eq(traceRevisions.traceId, up.traceId), isNull(traceRevisions.supersededAt)));
        await tx.insert(traceRevisions).values({
          traceId: up.traceId,
          revision,
          blobKey,
          contentSha256: sha256Hex(json),
          sizeBytes: jsonBytes,
          source: "upload",
          createdAt: now,
        });
        await tx
          .update(uploads)
          .set({ status: "processed", processedAt: now })
          .where(eq(uploads.id, uploadId));
        const meta = { title, tags: locked.tags, description: locked.description };
        await reindexTrace(tx, up.traceId, canonical, meta, config.limits);
        await deps.ranking.syncTraceStanding(tx, up.traceId, "trace_status");
        const invalidated = hadRevision
          ? await invalidateExportsForTraces(tx, [up.traceId], now)
          : [];
        return { invalidated };
      });

      if (!outcome) {
        // Lost a race (trace deleted/updated concurrently): drop what we wrote.
        await deleteBlobsQuietly(ctx, [blobKey]);
        return { result: "skipped", reason: "trace changed during processing" };
      }
      writtenKey = null;
      await deleteBlobsQuietly(ctx, [up.blobKey, ...outcome.invalidated]);
      await purgeSupersededBlobs(up.traceId);
      log?.info(
        { traceId: up.traceId, revision, status: decision.status, blocked },
        "trace processed",
      );
      return {
        result: "processed",
        status: decision.status,
        traceId: up.traceId,
        revision,
        blocked,
      };
    } catch (err) {
      if (writtenKey) await deleteBlobsQuietly(ctx, [writtenKey]);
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
  async function purgeSupersededBlobs(traceId?: string, olderThan?: Date): Promise<number> {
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
      blobKeys.traceConverted(r.traceId, r.revision, "openai-chat"),
      blobKeys.traceConverted(r.traceId, r.revision, "openai-chat-noreasoning"),
    ]);
    await ctx.blobs.deleteMany(keys);
    const now = clock.now();
    for (const r of stale) {
      await db
        .update(traceRevisions)
        .set({ blobDeletedAt: now })
        .where(and(eq(traceRevisions.traceId, r.traceId), eq(traceRevisions.revision, r.revision)));
    }
    return stale.length;
  }

  return { processTrace, purgeSupersededBlobs };
}
