import type {
  ReplacementMode,
  TraceDetail,
  TraceStatus,
  UpdateTraceRequest,
} from "@traces-host/api-contract";
import { nerAcknowledgementReason } from "@traces-host/api-contract";
import { type ExportFormat, refreshDerived, type Trace } from "@traces-host/format";
import { applyCostEstimates } from "@traces-host/pricing";
import { and, desc, eq, inArray, isNotNull, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import {
  type TraceRow,
  traceRevisions,
  traces,
  traceVotes,
  type UserRow,
  uploads,
  users,
} from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { isPassthrough, materializeTrace } from "../exports/materialize.js";
import { type TraceCardView, type TraceView, toTraceDetail } from "../mappers.js";
import { RATE_LIMITS } from "../ranking/constants.js";
import type { RankingService } from "../ranking/service.js";
import { firstPrompt, reindexHeaderOnly, reindexTrace } from "../search/indexing.js";
import { cardViewFromRow, selectTraceCards } from "../search/service.js";
import { blobKeys, type ConvertedVariant } from "../storage/blob-store.js";
import { gzipJson } from "../util/gzip.js";
import { createSemaphore } from "../util/semaphore.js";
import {
  discardBlobs,
  enqueueBlobDeletes,
  flushBlobDeletes,
  NO_PENDING_BLOB_DELETES,
  type PendingBlobDeletes,
} from "./blob-outbox.js";
import { clawbackForTrace, earnForTrace } from "./credit.js";
import { type MergeResult, mergeManualRedactions } from "./manual-redactions.js";
import type { RateLimitService } from "./rate-limit.js";
import { purgeRemovedTraceContent } from "./removed-content.js";
import {
  applyLiveRevision,
  insertRevisionRow,
  loadRevisionRow,
  nextRevisionNumber,
  purgeSupersededBlobs,
  supersedeRevision,
  writeRevisionBlob,
} from "./revisions.js";
import {
  invalidateExportsForTraces,
  isAdmin,
  loadActiveUser,
  openStoredBlob,
  readCanonical as readCanonicalBlob,
  requireAcceptedTerms,
  requireViewer,
  type StoredBlob,
  type Viewer,
  writeAudit,
} from "./shared.js";
import { clientRiskFlags, extractTraceColumns } from "./trace-content.js";

/** Statuses visible only to the owner (and admins). */
const PRIVATE_STATUSES: TraceStatus[] = [
  "uploading",
  "processing",
  "draft",
  "quarantined",
  "failed",
];

/**
 * Visibility of a trace. A banned author's traces are hidden from everyone but admins (pass the
 * author whenever it is at hand; the owner of a trace is never a banned viewer, because banned
 * users browse as anonymous).
 */
export function canViewTrace(
  t: Pick<TraceRow, "status" | "userId">,
  viewer: Viewer,
  author?: Pick<UserRow, "bannedAt"> | null,
): boolean {
  if (isAdmin(viewer)) return true;
  if (t.status === "removed") return false;
  if (author?.bannedAt) return false;
  if (t.status === "published") return true;
  return viewer?.userId === t.userId && PRIVATE_STATUSES.includes(t.status);
}

/** The owner's view of a trace a moderator removed. */
export interface RemovedTraceInfo {
  id: string;
  /** Empty once the content is purged. */
  title: string;
  reason: string | null;
  removedAt: Date;
  legalHold: boolean;
  contentPurgedAt: Date | null;
  /** When cleanup purges the content (unless it is on legal hold). */
  purgeAfter: Date;
}

export interface DownloadLink {
  url: string;
  filename: string;
  expiresAt: string;
}

export interface ListOwnerOptions {
  /** Only these statuses (owner/admin only; others always see published). */
  status?: TraceStatus[];
  /** Only traces with a pending revision waiting for review (owner/admin only). */
  pendingOnly?: boolean;
  cursor?: string;
  limit?: number;
}

const MANUAL_PLACEHOLDER = "[REDACTED_MANUAL]";

/**
 * Edits and pending publishes that parse more than `limits.maxSyncParseBytes` run one at a time
 * per process, so a few very large traces can't exhaust the web process's memory together. They
 * are never refused: redacting a leak must always be possible (docs/plans/BETA_READINESS_PLAN.md W1).
 */
const largeSyncParses = createSemaphore(1);

/**
 * Download conversions run one at a time per process, and concurrent misses for the same cached
 * variant (trace id, revision and format/options, i.e. the converted blob key) share one
 * conversion, so a burst of anonymous downloads can't parse the same trace many times at once.
 */
const conversions = createSemaphore(1);
const conversionsInFlight = new Map<string, Promise<void>>();

/** Joins the conversion already running for `key`, or starts it (behind `conversions`). */
function convertOnce(key: string, convert: () => Promise<void>): Promise<void> {
  const running = conversionsInFlight.get(key);
  if (running) return running;
  const flight = conversions.run(convert);
  conversionsInFlight.set(key, flight);
  const done = () => {
    if (conversionsInFlight.get(key) === flight) conversionsInFlight.delete(key);
  };
  flight.then(done, done);
  return flight;
}

/** A trace revision's stored content, opened only when the caller needs the bytes. */
export interface ContentHandle {
  revision: number;
  contentSha256: string | null;
  /** Size of the decompressed JSON (0 when unknown), to decide whether parsing it is cheap. */
  sizeBytes: number;
  open(): Promise<StoredBlob>;
}

/** Cache variant for a download, or null when the stored blob is served as-is. */
function convertedVariant(
  format: ExportFormat,
  includeReasoning: boolean,
  replacements: ReplacementMode,
): ConvertedVariant | null {
  if (isPassthrough({ format, includeReasoning, replacements })) return null;
  const surrogates = replacements === "surrogates" ? "-surrogates" : "";
  if (format === "canonical") return "canonical-surrogates";
  return `${includeReasoning ? "openai-chat" : "openai-chat-noreasoning"}${surrogates}` as ConvertedVariant;
}

export type TraceService = ReturnType<typeof createTraceService>;

/**
 * Publishing a trace redacted without name detection (`ner_not_run`, `ner_failed`) or with name
 * detection on part of it only (`ner_budget_exceeded`, docs/plans/PRODUCTION_READINESS_PLAN.md
 * §R20) needs the owner's explicit acknowledgement that they checked it for names themselves.
 */
function requireNerAcknowledgement(
  flags: readonly { code: string }[],
  acknowledged: boolean | undefined,
): void {
  if (acknowledged === true) return;
  const reason = nerAcknowledgementReason(flags);
  if (reason === null) return;
  const what =
    reason === "ner_not_run"
      ? "Name detection didn't run on this trace when it was redacted"
      : "Name detection covered only part of this trace when it was redacted (it had more text than the detector scans)";
  throw badRequest(
    `${what}, so names of people and organizations may remain. Check it, then confirm (acknowledgeNerNotRun: true) to publish.`,
    { reason },
  );
}

export function createTraceService(
  ctx: ServiceContext,
  deps: { ranking: RankingService; rateLimit: RateLimitService },
) {
  const { db, clock, config } = ctx;

  /** Runs `fn` directly, or behind `largeSyncParses` when it parses more than the limit. */
  function withSyncParse<T>(bytes: number, fn: () => Promise<T>): Promise<T> {
    return bytes > config.limits.maxSyncParseBytes ? largeSyncParses.run(fn) : fn();
  }

  async function loadView(id: string, viewer: Viewer): Promise<TraceView> {
    const rows = await db
      .select({ trace: traces, author: users, myVote: traceVotes.value })
      .from(traces)
      .innerJoin(users, eq(users.id, traces.userId))
      .leftJoin(
        traceVotes,
        viewer
          ? and(
              eq(traceVotes.traceId, traces.id),
              eq(traceVotes.userId, viewer.userId),
              isNull(traceVotes.voidedAt),
            )
          : sql`false`,
      )
      .where(eq(traces.id, id));
    const row = rows[0];
    if (!row || !canViewTrace(row.trace, viewer, row.author)) throw notFound("Trace");
    return {
      trace: row.trace,
      author: row.author,
      myVote: row.myVote ?? null,
      isOwner: viewer?.userId === row.trace.userId,
    };
  }

  async function loadOwned(
    id: string,
    viewer: Viewer,
    opts: { allowAdmin?: boolean; allowRemoved?: boolean } = {},
  ): Promise<TraceRow> {
    const v = requireViewer(viewer);
    const [t] = await db.select().from(traces).where(eq(traces.id, id));
    const ownRemoved = opts.allowRemoved && t?.status === "removed" && t.userId === v.userId;
    if (!t || (!ownRemoved && !canViewTrace(t, viewer))) throw notFound("Trace");
    if (t.userId !== v.userId && !(opts.allowAdmin && isAdmin(viewer)))
      throw forbidden("Only the owner can do this");
    return t;
  }

  const readCanonical = (t: Pick<TraceRow, "blobKey" | "sizeBytes">) => readCanonicalBlob(ctx, t);

  /** Trace metadata with visibility rules applied (removed → 404 except for admins). */
  async function get(id: string, viewer: Viewer): Promise<TraceView> {
    return loadView(id, viewer);
  }

  async function getDetail(id: string, viewer: Viewer): Promise<TraceDetail> {
    return toTraceDetail(await loadView(id, viewer));
  }

  /** Full canonical trace (decompressed) for the viewer page. */
  async function getContent(id: string, viewer: Viewer): Promise<Trace> {
    const v = await loadView(id, viewer);
    return readCanonical(v.trace);
  }

  /**
   * The live revision's stored blob, with visibility rules applied. The blob is opened only on
   * `open()`, so an ETag match never touches the bucket.
   */
  async function openContent(
    id: string,
    viewer: Viewer,
  ): Promise<ContentHandle & { trace: TraceRow }> {
    const { trace } = await loadView(id, viewer);
    return {
      trace,
      revision: trace.revision,
      contentSha256: trace.contentSha256,
      sizeBytes: trace.sizeBytes,
      open: () => openStoredBlob(ctx, trace),
    };
  }

  /** The owner's pending revision as a stored blob (404 when there is none). */
  async function openPendingContent(id: string, viewer: Viewer): Promise<ContentHandle> {
    const { row } = await loadPending(id, viewer);
    return {
      revision: row.revision,
      contentSha256: row.contentSha256,
      sizeBytes: row.sizeBytes,
      open: () => openStoredBlob(ctx, row),
    };
  }

  async function incrementDownload(id: string): Promise<void> {
    await db
      .update(traces)
      .set({ downloadCount: sql`${traces.downloadCount} + 1` })
      .where(and(eq(traces.id, id), eq(traces.status, "published")));
  }

  /**
   * Presigned download of the stored canonical blob, or of a conversion (openai-chat and/or
   * synthetic replacements for placeholders) that is generated once per revision and cached in
   * the bucket. Counts a download for published traces.
   *
   * A conversion that isn't cached yet parses the trace in this process: above
   * `limits.maxSyncParseBytes` it answers 409 (reason `too_large`), and `beforeConvert` runs first
   * otherwise (the web route rate-limits there). Conversions run one at a time per process, and
   * concurrent misses for the same variant share one conversion (see `convertOnce`).
   */
  async function download(
    id: string,
    viewer: Viewer,
    format: ExportFormat = "canonical",
    opts: {
      includeReasoning?: boolean;
      replacements?: ReplacementMode;
      beforeConvert?: () => Promise<void>;
    } = {},
  ): Promise<DownloadLink> {
    const { trace: t } = await loadView(id, viewer);
    if (!t.blobKey) throw conflict("This trace has not been processed yet");
    if (format !== "canonical" && format !== "openai-chat")
      throw badRequest(`Unknown format ${String(format)}`);
    const replacements = opts.replacements ?? "surrogates";
    if (replacements !== "surrogates" && replacements !== "placeholders")
      throw badRequest(`Unknown replacements mode ${String(replacements)}`);
    // Canonical downloads always include reasoning (as before); the flag applies to openai-chat.
    const includeReasoning = format === "canonical" ? true : (opts.includeReasoning ?? true);
    let key = t.blobKey;
    let filename = `${t.id}.json.gz`;
    const variant = convertedVariant(format, includeReasoning, replacements);
    if (variant) {
      key = blobKeys.traceConverted(t.id, t.revision, variant);
      if (format === "openai-chat") filename = `${t.id}.openai-chat.json.gz`;
      if (!(await ctx.blobs.head(key))) {
        if (t.sizeBytes > config.limits.maxSyncParseBytes) {
          throw conflict(
            "This trace is too large to convert on request. Download the stored file (format=canonical&replacements=placeholders) or create an export of it.",
            { reason: "too_large", maxSyncParseBytes: config.limits.maxSyncParseBytes },
          );
        }
        // A request that joins a conversion already running doesn't pay the caller's hook (it
        // costs no extra parse); the hook runs before a request starts one.
        if (!conversionsInFlight.has(key)) await opts.beforeConvert?.();
        const target = key;
        await convertOnce(target, async () => {
          // An earlier conversion (here or on another replica) may have finished while this one
          // waited for the gate.
          if (await ctx.blobs.head(target)) return;
          const out = materializeTrace(await readCanonical(t), {
            seed: t.id,
            format,
            includeReasoning,
            replacements,
          });
          await ctx.blobs.put(target, gzipJson(out).gz, { contentType: "application/gzip" });
        });
      }
    }
    const ttl = config.limits.downloadUrlTtlSec;
    const url = await ctx.blobs.presignGet(key, {
      expiresInSec: ttl,
      downloadName: filename,
      contentType: "application/gzip",
    });
    if (t.status === "published") await incrementDownload(t.id);
    return { url, filename, expiresAt: new Date(clock.now().getTime() + ttl * 1000).toISOString() };
  }

  /** Applies an owner edit (title and/or manual redactions) to one canonical revision. */
  function rewriteCanonical(
    source: Trace,
    traceId: string,
    title: string | undefined,
    redactStrings: string[],
  ) {
    let canonical = title !== undefined ? { ...source, title } : source;
    let manualCount = 0;
    if (redactStrings.length > 0) {
      const r = ctx.redact.applyManualRedactions(canonical, redactStrings);
      canonical = r.trace;
      manualCount = r.count;
    }
    // applyManualRedactions already adds its count to `redaction.counts.manual`; only a trace
    // that had no redaction summary at all needs one created here.
    // Re-estimated so a new revision always carries current prices.
    const priced = applyCostEstimates(
      refreshDerived({
        ...canonical,
        id: traceId,
        redaction:
          canonical.redaction ??
          (manualCount > 0
            ? { redactor_version: "manual", counts: { manual: manualCount }, passes: ["manual"] }
            : null),
      }),
    );
    return { canonical: priced.trace, priced };
  }

  /**
   * Owner edits. Title changes and manual redactions rewrite the canonical blob as a new revision
   * (and reindex); description/tag-only edits just update columns and the header vector.
   * A pending revision gets the same title and redactions (as a new pending revision), a title
   * change pins the title against later uploads, and redacted strings are remembered (sealed)
   * so processing re-applies them to later uploads.
   */
  async function update(id: string, viewer: Viewer, req: UpdateTraceRequest): Promise<TraceView> {
    const t = await loadOwned(id, viewer);
    if (t.status === "uploading" || t.status === "processing" || t.status === "failed") {
      throw conflict(`Cannot edit a trace while it is ${t.status}`);
    }
    const now = clock.now();
    const tags = req.tags ? [...new Set(req.tags.map((x) => x.toLowerCase()))] : t.tags;
    const redactStrings = [...new Set((req.redactStrings ?? []).filter((s) => s.length > 0))];
    let description = req.description === undefined ? t.description : req.description;
    if (description && redactStrings.length > 0) {
      for (const s of redactStrings) description = description.split(s).join(MANUAL_PLACEHOLDER);
    }
    const titleChanged = req.title !== undefined && req.title !== t.title;

    if (!titleChanged && redactStrings.length === 0) {
      await db.transaction(async (tx) => {
        await tx.update(traces).set({ tags, description, updatedAt: now }).where(eq(traces.id, id));
        await reindexHeaderOnly(tx, id, {
          title: t.title,
          tags,
          description,
          firstPrompt: t.headerPrompt,
          meta: [t.agent, ...t.models, ...t.toolNames],
        });
      });
      return loadView(id, viewer);
    }

    // New revision: title change and/or manual redaction (plus a new pending revision).
    if (RATE_LIMITS.traceRewrite)
      await deps.rateLimit.consumeOrThrow(`trace-rewrite:${t.userId}`, 1, RATE_LIMITS.traceRewrite);
    const pendingRow =
      t.pendingRevision !== null ? await loadRevisionRow(db, id, t.pendingRevision) : null;
    return withSyncParse(t.sizeBytes + (pendingRow?.sizeBytes ?? 0), () =>
      rewriteRevision(t, viewer, pendingRow, {
        req,
        tags,
        description,
        titleChanged,
        redactStrings,
      }),
    );
  }

  /** The part of `update` that writes a new revision (and a new pending one). */
  async function rewriteRevision(
    t: TraceRow,
    viewer: Viewer,
    pendingRow: Awaited<ReturnType<typeof loadRevisionRow>>,
    e: {
      req: UpdateTraceRequest;
      tags: string[];
      description: string | null;
      titleChanged: boolean;
      redactStrings: string[];
    },
  ): Promise<TraceView> {
    const { req, tags, description, titleChanged, redactStrings } = e;
    const id = t.id;
    const now = clock.now();
    const live = rewriteCanonical(await readCanonical(t), id, req.title, redactStrings);
    const pending = pendingRow
      ? rewriteCanonical(
          await readCanonical(pendingRow),
          id,
          titleChanged ? req.title : undefined,
          redactStrings,
        )
      : null;
    const canonical = live.canonical;
    const counts: Record<string, number> = { ...(canonical.redaction?.counts ?? {}) };
    const revision = await nextRevisionNumber(db, t);
    const written: string[] = [];
    // Assigned inside the transaction callback (TS cannot see that).
    let mergeResult = "stored" as MergeResult;
    let queued: PendingBlobDeletes = NO_PENDING_BLOB_DELETES;
    let keep: number[] = [revision];
    try {
      const stored = await writeRevisionBlob(ctx, id, revision, canonical);
      written.push(stored.blobKey);
      const storedPending = pending
        ? await writeRevisionBlob(ctx, id, revision + 1, pending.canonical)
        : null;
      if (storedPending) {
        written.push(storedPending.blobKey);
        keep = [revision, storedPending.revision];
      }
      await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ revision: traces.revision, pendingRevision: traces.pendingRevision })
          .from(traces)
          .where(eq(traces.id, id))
          .for("update");
        if (
          !locked ||
          locked.revision !== t.revision ||
          locked.pendingRevision !== t.pendingRevision
        )
          throw conflict("The trace changed while editing; reload and retry");
        await tx
          .update(traces)
          .set({
            ...extractTraceColumns(canonical, live.priced),
            title: canonical.title,
            description,
            tags,
            revision,
            blobKey: stored.blobKey,
            contentSha256: stored.contentSha256,
            sizeBytes: stored.sizeBytes,
            compressedBytes: stored.compressedBytes,
            redactionCounts: counts,
            // The excerpt feeds later header reindexes, so it must not keep redacted text.
            headerPrompt: firstPrompt(canonical).slice(0, config.limits.headerPromptChars),
            updatedAt: now,
            ...(titleChanged ? { titleSource: "user" as const } : {}),
            ...(storedPending ? { pendingRevision: storedPending.revision } : {}),
          })
          .where(eq(traces.id, id));
        await tx
          .update(traceRevisions)
          .set({ supersededAt: now })
          .where(and(eq(traceRevisions.traceId, id), isNull(traceRevisions.supersededAt)));
        const source = redactStrings.length > 0 ? "manual_redaction" : "edit";
        await insertRevisionRow(tx, id, stored, source, now);
        if (storedPending) await insertRevisionRow(tx, id, storedPending, source, now);
        await reindexTrace(
          tx,
          id,
          canonical,
          { title: canonical.title, tags, description },
          config.limits,
        );
        const invalidated = await invalidateExportsForTraces(tx, [id], now);
        if (redactStrings.length > 0)
          mergeResult = await mergeManualRedactions(tx, config.secretBox, id, redactStrings, now);
        // Every other revision's blobs go now: manual redactions exist to remove leaked content.
        // The deletion is queued in this transaction so a failed delete is retried (§C4).
        const replaced = await tx
          .update(traceRevisions)
          .set({ blobDeletedAt: now })
          .where(
            and(
              eq(traceRevisions.traceId, id),
              notInArray(traceRevisions.revision, keep),
              isNull(traceRevisions.blobDeletedAt),
            ),
          )
          .returning({ revision: traceRevisions.revision, blobKey: traceRevisions.blobKey });
        queued = await enqueueBlobDeletes(
          tx,
          [
            t.blobKey,
            ...blobKeys.traceConvertedAll(id, t.revision),
            pendingRow?.blobKey,
            ...replaced.flatMap((r) => [r.blobKey, ...blobKeys.traceConvertedAll(id, r.revision)]),
            ...invalidated,
          ],
          { reason: redactStrings.length > 0 ? "manual_redaction" : "revision_replaced", now },
        );
      });
    } catch (err) {
      await discardBlobs(ctx, written, "write_discarded");
      throw err;
    }
    if (mergeResult === "no_secret_box") {
      ctx.logger?.warn(
        { traceId: id },
        "SECRETS_ENCRYPTION_KEY is not configured: manual redactions were applied but not remembered, so later uploads of this trace won't re-apply them",
      );
    } else if (mergeResult === "unreadable") {
      ctx.logger?.error(
        { traceId: id },
        "stored manual redactions could not be decrypted; the new strings were applied but not remembered",
      );
    }
    await flushBlobDeletes(ctx, queued);
    return loadView(id, viewer);
  }

  /** Throws when an upload of the trace is being processed (it would lose its race). */
  async function assertNoUploadInFlight(tx: Executor, id: string): Promise<void> {
    const [busy] = await tx
      .select({ id: uploads.id })
      .from(uploads)
      .where(and(eq(uploads.traceId, id), eq(uploads.status, "processing")))
      .limit(1);
    if (busy)
      throw conflict("A newer upload of this session is being processed; try again in a moment");
  }

  /** The owner's pending revision (404 when there is none). */
  async function loadPending(id: string, viewer: Viewer) {
    const t = await loadOwned(id, viewer);
    const row =
      t.pendingRevision !== null ? await loadRevisionRow(db, id, t.pendingRevision) : null;
    if (!row || row.supersededAt || row.blobDeletedAt) throw notFound("Pending update");
    return { trace: t, row };
  }

  /** Content of the pending revision (owner only), for the review page. */
  async function getPendingContent(
    id: string,
    viewer: Viewer,
  ): Promise<{ revision: number; contentSha256: string; sizeBytes: number; content: Trace }> {
    const { row } = await loadPending(id, viewer);
    return {
      revision: row.revision,
      contentSha256: row.contentSha256,
      sizeBytes: row.sizeBytes,
      content: await readCanonical(row),
    };
  }

  /**
   * Makes the pending revision live, exactly as processing applies an upload (derived columns,
   * search index, ranking, exports), and supersedes the previous live revision. The status is
   * unchanged: a published trace stays published with the new content.
   */
  async function publishPendingRevision(
    id: string,
    viewer: Viewer,
    req: { acknowledgeNerNotRun?: boolean } = {},
  ): Promise<TraceView> {
    const t = await loadOwned(id, viewer);
    const owner = await loadActiveUser(db, t.userId);
    if (t.pendingRevision === null) throw conflict("There is no pending update to publish");
    // On a published trace this makes new content public, which needs the current Terms.
    if (t.status === "published") requireAcceptedTerms(owner);
    if (t.status === "quarantined")
      throw forbidden("This trace is quarantined pending review", { reason: "quarantined" });
    if (t.status !== "published" && t.status !== "draft")
      throw conflict(`Cannot publish an update while the trace is ${t.status}`);
    const { row } = await loadPending(id, viewer);
    await withSyncParse(row.sizeBytes, () =>
      applyPendingRevision(t, row, req.acknowledgeNerNotRun === true),
    );
    await purgeSupersededBlobs(ctx, id);
    return loadView(id, viewer);
  }

  /** The part of `publishPendingRevision` that parses the pending revision and makes it live. */
  async function applyPendingRevision(
    t: TraceRow,
    row: NonNullable<Awaited<ReturnType<typeof loadRevisionRow>>>,
    acknowledgeNerNotRun: boolean,
  ): Promise<void> {
    const id = t.id;
    const canonical = await readCanonical(row);
    // Making a pending update public needs the same acknowledgement as publishing a draft.
    if (t.status === "published")
      requireNerAcknowledgement(clientRiskFlags(canonical.redaction), acknowledgeNerNotRun);
    const pricing = applyCostEstimates(canonical);
    const compressedBytes = (await ctx.blobs.head(row.blobKey))?.size ?? 0;
    const now = clock.now();
    const invalidated = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(traces).where(eq(traces.id, id)).for("update");
      if (
        !locked ||
        locked.revision !== t.revision ||
        locked.pendingRevision !== t.pendingRevision ||
        locked.status !== t.status
      )
        throw conflict("The trace changed; reload and retry");
      await assertNoUploadInFlight(tx, id);
      const keys = await applyLiveRevision(tx, ctx, deps.ranking, {
        traceId: id,
        locked,
        stored: {
          revision: row.revision,
          blobKey: row.blobKey,
          contentSha256: row.contentSha256,
          sizeBytes: row.sizeBytes,
          compressedBytes,
        },
        canonical,
        pricing,
        status: locked.status,
        now,
        redactorVersionClient: locked.redactorVersionClient,
        insertRow: null,
      });
      // A new live revision of a published trace earns credit for its new tokens (§9).
      if (locked.status === "published") await earnForTrace(tx, id, now);
      return enqueueBlobDeletes(tx, keys, { reason: "export_invalidated", now });
    });
    await flushBlobDeletes(ctx, invalidated);
  }

  /** Drops the pending revision (its blob is deleted); the live revision is unchanged. */
  async function discardPendingRevision(id: string, viewer: Viewer): Promise<TraceView> {
    const t = await loadOwned(id, viewer);
    if (t.pendingRevision === null) return loadView(id, viewer);
    const pendingRevision = t.pendingRevision;
    const now = clock.now();
    await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({ pendingRevision: traces.pendingRevision })
        .from(traces)
        .where(eq(traces.id, id))
        .for("update");
      if (!locked || locked.pendingRevision !== pendingRevision)
        throw conflict("The trace changed; reload and retry");
      await assertNoUploadInFlight(tx, id);
      await supersedeRevision(tx, id, pendingRevision, now);
      await tx
        .update(traces)
        .set({ pendingRevision: null, updatedAt: now })
        .where(eq(traces.id, id));
    });
    await purgeSupersededBlobs(ctx, id);
    return loadView(id, viewer);
  }

  /** Publishes a draft under CC0. Requires explicit acceptance; quarantined/blocked traces cannot be published. */
  async function publish(
    id: string,
    viewer: Viewer,
    req: { acceptCc0: boolean; acknowledgeNerNotRun?: boolean },
  ): Promise<TraceView> {
    if (req.acceptCc0 !== true)
      throw badRequest("You must accept the CC0-1.0 dedication to publish");
    const t = await loadOwned(id, viewer);
    requireAcceptedTerms(await loadActiveUser(db, t.userId));
    if (t.status === "published") return loadView(id, viewer);
    if (t.status === "quarantined")
      throw forbidden("This trace is quarantined pending review", { reason: "quarantined" });
    if (t.blocked)
      throw forbidden("Server verification failed for this trace", { reason: "blocked" });
    if (t.status !== "draft") throw conflict(`Cannot publish a trace that is ${t.status}`);
    requireNerAcknowledgement(t.riskFlags, req.acknowledgeNerNotRun);
    const now = clock.now();
    await db.transaction(async (tx) => {
      const changed = await tx
        .update(traces)
        .set({ status: "published", publishedAt: t.publishedAt ?? now, updatedAt: now })
        .where(and(eq(traces.id, id), eq(traces.status, "draft")))
        .returning({ id: traces.id });
      if (changed.length === 0) throw conflict("The trace changed; reload and retry");
      await deps.ranking.syncTraceStanding(tx, id, "trace_status");
      await earnForTrace(tx, id, now);
    });
    return loadView(id, viewer);
  }

  /**
   * Returns a published trace to draft (votes are kept but stop counting toward reputation).
   * The owner's unpublish takes back 5% of the credit the session earned, every time; an admin
   * unpublishing someone else's trace takes nothing.
   */
  async function unpublish(id: string, viewer: Viewer): Promise<TraceView> {
    const t = await loadOwned(id, viewer, { allowAdmin: true });
    if (t.status === "draft") return loadView(id, viewer);
    if (t.status !== "published") throw conflict(`Cannot unpublish a trace that is ${t.status}`);
    const byOwner = viewer?.userId === t.userId;
    const now = clock.now();
    let invalidated: PendingBlobDeletes = NO_PENDING_BLOB_DELETES;
    await db.transaction(async (tx) => {
      const changed = await tx
        .update(traces)
        .set({ status: "draft", updatedAt: now })
        .where(and(eq(traces.id, id), eq(traces.status, "published")))
        .returning({ userId: traces.userId, sourceKeyHash: traces.sourceKeyHash });
      await deps.ranking.syncTraceStanding(tx, id, "trace_status");
      invalidated = await enqueueBlobDeletes(tx, await invalidateExportsForTraces(tx, [id], now), {
        reason: "export_invalidated",
        now,
      });
      const row = changed[0];
      if (row && byOwner)
        await clawbackForTrace(tx, { traceId: id, ...row, kind: "unpublish" }, now);
      if (row && !byOwner)
        await writeAudit(
          tx,
          {
            actorId: viewer!.userId,
            action: "trace.unpublish",
            targetType: "trace",
            targetId: id,
            details: { ownerId: row.userId },
          },
          now,
        );
    });
    await flushBlobDeletes(ctx, invalidated);
    return loadView(id, viewer);
  }

  /**
   * Hard delete: rows, every blob, and cached exports containing the trace. When the owner deletes
   * a trace a moderator removed, only its content is purged: the row stays as the moderation
   * record (and keeps blocking re-uploads). Traces on legal hold cannot be purged.
   *
   * The owner's delete takes back 50% of the credit the session earned (a removed trace's
   * session already gave everything back, so the ceiling leaves nothing); an admin deleting
   * someone else's trace takes nothing.
   */
  async function remove(id: string, viewer: Viewer): Promise<void> {
    const t = await loadOwned(id, viewer, { allowAdmin: true, allowRemoved: true });
    const byOwner = viewer?.userId === t.userId;
    if (t.status === "removed" && !isAdmin(viewer)) {
      if (t.contentPurgedAt) return;
      if (t.legalHoldAt) {
        throw forbidden(
          "This trace is on legal hold and cannot be deleted yet. Contact us to ask about it.",
          { reason: "legal_hold" },
        );
      }
      const now = clock.now();
      await purgeRemovedTraceContent(ctx, id, now, (tx) =>
        clawbackForTrace(
          tx,
          { traceId: id, userId: t.userId, sourceKeyHash: t.sourceKeyHash, kind: "delete" },
          now,
        ),
      );
      return;
    }
    if (!byOwner && t.legalHoldAt) {
      throw forbidden("This trace is on legal hold. Release the hold before deleting it.", {
        reason: "legal_hold",
      });
    }
    await deleteTraceInternal(id, byOwner ? { ownerDelete: true } : { adminId: viewer!.userId });
  }

  /**
   * What the owner may know about their own trace that a moderator removed (the trace itself is
   * hidden from them). Null when it isn't their removed trace.
   */
  async function getRemovedForOwner(id: string, viewer: Viewer): Promise<RemovedTraceInfo | null> {
    if (!viewer) return null;
    const [t] = await db
      .select()
      .from(traces)
      .where(
        and(eq(traces.id, id), eq(traces.userId, viewer.userId), eq(traces.status, "removed")),
      );
    if (!t) return null;
    const removedAt = t.removedAt ?? t.updatedAt;
    return {
      id: t.id,
      title: t.title,
      reason: t.removedReason,
      removedAt,
      legalHold: t.legalHoldAt !== null,
      contentPurgedAt: t.contentPurgedAt,
      purgeAfter: new Date(
        removedAt.getTime() + config.limits.removedContentRetentionDays * 86_400_000,
      ),
    };
  }

  /**
   * `ownerDelete`: the owner asked, so the session's credit clawback (50%) applies.
   * `adminId`: an admin deleted someone else's trace, which is recorded in the audit log.
   */
  async function deleteTraceInternal(
    id: string,
    opts: { ownerDelete?: boolean; adminId?: string } = {},
  ): Promise<void> {
    const now = clock.now();
    const queued = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select({
          userId: traces.userId,
          sourceKeyHash: traces.sourceKeyHash,
          status: traces.status,
        })
        .from(traces)
        .where(eq(traces.id, id))
        .for("update");
      if (locked && opts.ownerDelete)
        await clawbackForTrace(
          tx,
          {
            traceId: id,
            userId: locked.userId,
            sourceKeyHash: locked.sourceKeyHash,
            kind: "delete",
          },
          now,
        );
      if (locked && opts.adminId)
        await writeAudit(
          tx,
          {
            actorId: opts.adminId,
            action: "trace.delete",
            targetType: "trace",
            targetId: id,
            details: { ownerId: locked.userId, status: locked.status },
          },
          now,
        );
      await deps.ranking.releaseTraceStanding(tx, id);
      const invalidated = await invalidateExportsForTraces(tx, [id], now);
      // Upload rows go with the trace (cascade), so their files are queued here too.
      const pendingUploads = await tx
        .select({ blobKey: uploads.blobKey })
        .from(uploads)
        .where(eq(uploads.traceId, id));
      await tx.execute(sql`
        update collections set item_count = item_count - 1, updated_at = ${now.toISOString()}::timestamptz
        where id in (select collection_id from collection_items where trace_id = ${id})`);
      await tx.delete(traces).where(eq(traces.id, id));
      // Every revision and converted copy lives under traces/<id>/.
      return enqueueBlobDeletes(
        tx,
        [
          ...pendingUploads.map((u) => u.blobKey),
          ...invalidated,
          { key: blobKeys.tracePrefix(id), isPrefix: true },
        ],
        { reason: "trace_deleted", now },
      );
    });
    await flushBlobDeletes(ctx, queued);
  }

  /** A user's traces (newest first). Non-owners only see published ones. */
  async function listByOwner(
    ownerId: string,
    viewer: Viewer,
    opts: ListOwnerOptions = {},
  ): Promise<{ items: TraceCardView[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
    const privileged = viewer?.userId === ownerId || isAdmin(viewer);
    const conds = [eq(traces.userId, ownerId)];
    if (!privileged) conds.push(eq(traces.status, "published"));
    else if (opts.status?.length) conds.push(inArray(traces.status, opts.status));
    else conds.push(ne(traces.status, "removed"));
    if (privileged && opts.pendingOnly) conds.push(isNotNull(traces.pendingRevision));
    if (opts.cursor) {
      const c = decodeOwnerCursor(opts.cursor);
      conds.push(sql`(${traces.createdAt}, ${traces.id}) < (${c.t}::timestamptz, ${c.id})`);
    }
    const rows = await selectTraceCards(db, viewer?.userId ?? null)
      .where(and(...conds))
      .orderBy(desc(traces.createdAt), desc(traces.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => cardViewFromRow(r)),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify({ t: last.createdAt.toISOString(), id: last.id })).toString(
              "base64url",
            )
          : null,
    };
  }

  return {
    get,
    getDetail,
    getContent,
    openContent,
    openPendingContent,
    download,
    update,
    publish,
    unpublish,
    getPendingContent,
    publishPendingRevision,
    discardPendingRevision,
    delete: remove,
    getRemovedForOwner,
    incrementDownload,
    listByOwner,
    // internal (used by moderation/user deletion)
    deleteTraceInternal,
    readCanonical,
  };
}

function decodeOwnerCursor(raw: string): { t: string; id: string } {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof c.t !== "string" || typeof c.id !== "string" || Number.isNaN(Date.parse(c.t)))
      throw new Error();
    return { t: c.t, id: c.id };
  } catch {
    throw badRequest("Invalid cursor");
  }
}
