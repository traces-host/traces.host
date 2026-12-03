import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import {
  collectionPath,
  type ExportJob,
  type ReplacementMode,
  type TraceFilter,
} from "@traces-host/api-contract";
import { type ExportFormat, parseTrace, SCHEMA_ID, traceJsonSchema } from "@traces-host/format";
import { SURROGATE_VERSION } from "@traces-host/redact/surrogates";
import { and, asc, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import yazl from "yazl";
import type { ServiceContext } from "../context.js";
import { chunked } from "../db/helpers.js";
import {
  collectionItems,
  collections,
  type ExportRow,
  exportsTable,
  exportTraces,
  traces,
  users,
} from "../db/schema.js";
import { badRequest, notFound, payloadTooLarge } from "../errors.js";
import {
  type ExportManifest,
  planShards,
  renderDatasetCard,
  type ShardInfo,
  shardPath,
} from "../exports/dataset-card.js";
import { CC0_LEGAL_CODE } from "../exports/license.js";
import { isPassthrough, materializeTrace } from "../exports/materialize.js";
import { newId } from "../ids.js";
import { toExportJob } from "../mappers.js";
import { JOB_NAMES } from "../queue/jobs.js";
import { RATE_LIMITS } from "../ranking/constants.js";
import { isHidden, resolveQualityFilter } from "../ranking/formulas.js";
import type { SearchService } from "../search/service.js";
import { blobKeys } from "../storage/blob-store.js";
import { gunzipGuarded } from "../util/gzip.js";
import { discardBlobs } from "./blob-outbox.js";
import type { CollectionService } from "./collections.js";
import { canViewCollection } from "./collections.js";
import type { RateLimitService } from "./rate-limit.js";
import { isAdmin, loadActiveUser, requireViewer, type Viewer } from "./shared.js";

/**
 * Export request. Superset of api-contract CreateExportRequest: with `collectionId`, the
 * quality fields of `filter` (preset/minQuality/minRep/includeHidden) also apply.
 */
export interface CreateExportInput {
  collectionId?: string;
  filter?: TraceFilter;
  format?: ExportFormat;
  includeReasoning?: boolean;
  /** Synthetic values ("surrogates", default) or `[REDACTED_…]` placeholders. */
  replacements?: ReplacementMode;
}

export interface ExportView {
  export: ExportRow;
  downloadUrl: string | null;
}

/** Reuse a cached zip only if it stays valid at least this long. */
const MIN_REUSE_MS = 60 * 60 * 1000;

function qualityOnly(f: TraceFilter | undefined): TraceFilter {
  if (!f) return {};
  const out: TraceFilter = {};
  if (f.preset) out.preset = f.preset;
  if (f.minQuality !== undefined) out.minQuality = f.minQuality;
  if (f.minRep !== undefined) out.minRep = f.minRep;
  if (f.includeHidden !== undefined) out.includeHidden = f.includeHidden;
  return out;
}

/** Canonical JSON for cache keys (sorted keys, undefined dropped). */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableStringify(x)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export type ExportService = ReturnType<typeof createExportService>;

export function createExportService(
  ctx: ServiceContext,
  deps: { search: SearchService; collections: CollectionService; rateLimit: RateLimitService },
) {
  const { db, clock, config } = ctx;
  const L = config.limits;

  /**
   * Snapshots the traces to export, applies quality filters and limits, and either reuses a
   * cached export with the same content key or enqueues `export.build`.
   */
  async function createExport(viewer: Viewer, input: CreateExportInput): Promise<ExportRow> {
    const v = requireViewer(viewer);
    await loadActiveUser(db, v.userId);
    if (!input.collectionId && !input.filter)
      throw badRequest("Provide a collectionId or a filter");
    const format: ExportFormat = input.format ?? "canonical";
    if (format !== "canonical" && format !== "openai-chat")
      throw badRequest("Unknown export format");
    const includeReasoning = input.includeReasoning ?? true;
    const replacements: ReplacementMode = input.replacements ?? "surrogates";
    if (replacements !== "surrogates" && replacements !== "placeholders")
      throw badRequest("Unknown replacements mode");
    const now = clock.now();

    let selected: { id: string; revision: number; sizeBytes: number }[];
    let excludedReasons: Record<string, number> = {};
    let storedFilter: Record<string, unknown>;
    let sourceKey: unknown;
    let restricted = false;
    let collectionId: string | null = null;

    if (input.collectionId) {
      const { collection } = await deps.collections.loadVisible(input.collectionId, viewer);
      collectionId = collection.id;
      restricted = collection.visibility === "private";
      const qf = qualityOnly(input.filter);
      const { minQuality, minRep } = resolveQualityFilter(qf);
      const items = await db
        .select({
          id: traces.id,
          status: traces.status,
          revision: traces.revision,
          sizeBytes: traces.sizeBytes,
          quality: traces.quality,
          upW: traces.upW,
          downW: traces.downW,
          authorRep: users.reputation,
          bannedAt: users.bannedAt,
        })
        .from(collectionItems)
        .innerJoin(traces, eq(traces.id, collectionItems.traceId))
        .innerJoin(users, eq(users.id, traces.userId))
        .where(eq(collectionItems.collectionId, collection.id))
        .orderBy(asc(collectionItems.position), asc(collectionItems.addedAt));
      selected = [];
      const bump = (k: string) => {
        excludedReasons[k] = (excludedReasons[k] ?? 0) + 1;
      };
      for (const it of items) {
        if (it.status !== "published" || it.bannedAt) bump("not_published");
        else if (minQuality !== undefined && it.quality < minQuality) bump("quality");
        else if (minRep !== undefined && it.authorRep < minRep) bump("author_reputation");
        else if (qf.includeHidden === false && isHidden(it.quality, it.upW, it.downW))
          bump("hidden");
        else selected.push(it);
      }
      storedFilter = qf as Record<string, unknown>;
      sourceKey = {
        collection: collection.id,
        title: collection.title,
        description: collection.description,
        visibility: collection.visibility,
        name: collection.name,
        tags: collection.tags,
        readme: collection.readme
          ? createHash("sha256").update(collection.readme).digest("hex")
          : null,
      };
    } else {
      const filter = input.filter!;
      const matched = await deps.search.matchTraces(filter, L.exportMaxTraces + 1);
      if (matched.length > L.exportMaxTraces) {
        throw payloadTooLarge(
          `An export can contain at most ${L.exportMaxTraces} traces; narrow the filter`,
        );
      }
      selected = matched;
      const { preset: _p, minQuality: _q, minRep: _r, ...nonQuality } = filter;
      const unfiltered = await deps.search.countTraces(
        { ...nonQuality, includeHidden: true },
        L.exportMaxTraces * 10,
      );
      const excluded = Math.max(0, unfiltered - matched.length);
      if (excluded > 0) excludedReasons = { quality: excluded };
      storedFilter = filter as Record<string, unknown>;
      sourceKey = "filter";
    }

    if (selected.length === 0) throw badRequest("No published traces to export");
    if (selected.length > L.exportMaxTraces) {
      throw payloadTooLarge(`An export can contain at most ${L.exportMaxTraces} traces`);
    }
    const totalBytes = selected.reduce((n, t) => n + t.sizeBytes, 0);
    if (totalBytes > L.exportMaxBytes) {
      throw payloadTooLarge(`An export can contain at most ${L.exportMaxBytes} bytes of traces`, {
        totalBytes,
      });
    }

    const cacheKey = createHash("sha256")
      .update(
        stableStringify({
          v: 2,
          source: sourceKey,
          traces: selected.map((t) => `${t.id}@${t.revision}`).sort(),
          format,
          includeReasoning,
          replacements,
          filter: storedFilter,
        }),
      )
      .digest("hex");

    const [cached] = await db
      .select()
      .from(exportsTable)
      .where(
        and(
          eq(exportsTable.cacheKey, cacheKey),
          or(
            inArray(exportsTable.status, ["queued", "building"]),
            and(
              eq(exportsTable.status, "ready"),
              gt(exportsTable.expiresAt, new Date(now.getTime() + MIN_REUSE_MS)),
            ),
          ),
          // Never hand a restricted export to someone else.
          restricted ? eq(exportsTable.userId, v.userId) : sql`true`,
        ),
      )
      .orderBy(desc(exportsTable.createdAt))
      .limit(1);
    if (cached) {
      if (collectionId) await deps.collections.recordDownload(collectionId);
      return cached;
    }

    // Rate-limit only real builds (cache hits are free).
    await deps.rateLimit.consumeOrThrow(`export:${v.userId}`, 1, RATE_LIMITS.export);
    const excludedCount = Object.values(excludedReasons).reduce((a, b) => a + b, 0);
    const row = await db.transaction(async (tx) => {
      const [e] = await tx
        .insert(exportsTable)
        .values({
          id: newId("export"),
          userId: v.userId,
          collectionId,
          filter: storedFilter,
          format,
          includeReasoning,
          replacements,
          status: "queued",
          cacheKey,
          restricted,
          excludedCount,
          excludedReasons,
          createdAt: now,
        })
        .returning();
      for (const batch of chunked(
        selected.map((t, i) => ({ ...t, position: i })),
        1000,
      )) {
        await tx.insert(exportTraces).values(
          batch.map((t) => ({
            exportId: e!.id,
            traceId: t.id,
            revision: t.revision,
            position: t.position,
          })),
        );
      }
      return e!;
    });
    await ctx.queue.send(JOB_NAMES.exportBuild, { exportId: row.id }, { singletonKey: row.id });
    if (collectionId) await deps.collections.recordDownload(collectionId);
    return row;
  }

  function canViewExport(e: ExportRow, viewer: Viewer, collectionVisible: boolean | null): boolean {
    if (isAdmin(viewer)) return true;
    if (e.restricted) return viewer?.userId === e.userId;
    if (collectionVisible === false) return viewer?.userId === e.userId;
    return true;
  }

  async function getExport(id: string, viewer: Viewer): Promise<ExportView> {
    const [e] = await db.select().from(exportsTable).where(eq(exportsTable.id, id));
    if (!e) throw notFound("Export");
    let collectionVisible: boolean | null = null;
    if (e.collectionId) {
      const c = await deps.collections.loadVisible(e.collectionId, viewer).catch(() => null);
      collectionVisible = c ? canViewCollection(c.collection, viewer) : false;
    }
    if (!canViewExport(e, viewer, collectionVisible)) throw notFound("Export");
    return { export: e, downloadUrl: await downloadUrlFor(e) };
  }

  async function downloadUrlFor(e: ExportRow): Promise<string | null> {
    const now = clock.now();
    if (e.status !== "ready" || !e.blobKey || !e.expiresAt || e.expiresAt <= now) return null;
    const remainingSec = Math.floor((e.expiresAt.getTime() - now.getTime()) / 1000);
    return ctx.blobs.presignGet(e.blobKey, {
      expiresInSec: Math.max(1, Math.min(24 * 3600, remainingSec)),
      downloadName: e.fileName ?? `${e.id}.zip`,
      contentType: "application/zip",
    });
  }

  async function getExportJob(id: string, viewer: Viewer): Promise<ExportJob> {
    const v = await getExport(id, viewer);
    return toExportJob(v.export, v.downloadUrl);
  }

  async function listMine(viewer: Viewer, limit = 50): Promise<ExportRow[]> {
    const v = requireViewer(viewer);
    return db
      .select()
      .from(exportsTable)
      .where(eq(exportsTable.userId, v.userId))
      .orderBy(desc(exportsTable.createdAt))
      .limit(Math.min(limit, 200));
  }

  // ------------------------------------------------------------- build

  async function traceLine(
    t: { id: string; blobKey: string; sizeBytes: number },
    format: ExportFormat,
    includeReasoning: boolean,
    replacements: ReplacementMode,
  ): Promise<Buffer> {
    const { data } = await gunzipGuarded(
      await ctx.blobs.getStream(t.blobKey),
      Math.max(L.maxDecompressedBytes, t.sizeBytes + 1),
    );
    if (isPassthrough({ format, includeReasoning, replacements })) {
      // Stored blobs are single-line JSON.stringify output: stream them through untouched.
      const end = data.length > 0 && data[data.length - 1] === 0x0a ? data.length - 1 : data.length;
      return Buffer.concat([data.subarray(0, end), Buffer.from("\n")]);
    }
    const parsed = parseTrace(JSON.parse(data.toString("utf8")));
    if (!parsed.ok) throw new Error(`stored trace invalid: ${parsed.issues[0]}`);
    const out = materializeTrace(parsed.trace, {
      seed: t.id,
      format,
      includeReasoning,
      replacements,
    });
    return Buffer.from(`${JSON.stringify(out)}\n`, "utf8");
  }

  /**
   * Worker entry point for `export.build`: streams traces from the bucket into JSONL shards inside
   * a zip that is itself streamed back to the bucket (multipart), then marks the export ready.
   */
  async function buildExport(
    exportId: string,
    opts: { finalAttempt?: boolean } = {},
  ): Promise<"ready" | "failed" | "skipped"> {
    const finalAttempt = opts.finalAttempt ?? true;
    const startedAt = clock.now();
    const claimed = await db
      .update(exportsTable)
      .set({ status: "building", startedAt, error: null })
      .where(
        and(eq(exportsTable.id, exportId), inArray(exportsTable.status, ["queued", "building"])),
      )
      .returning();
    const e = claimed[0];
    if (!e) return "skipped";
    const key = blobKeys.export(exportId);
    let output: Readable | null = null;

    try {
      const snapshot = await db
        .select({
          id: traces.id,
          status: traces.status,
          revision: traces.revision,
          blobKey: traces.blobKey,
          sizeBytes: traces.sizeBytes,
          bannedAt: users.bannedAt,
        })
        .from(exportTraces)
        .innerJoin(traces, eq(traces.id, exportTraces.traceId))
        .innerJoin(users, eq(users.id, traces.userId))
        .where(eq(exportTraces.exportId, exportId))
        .orderBy(asc(exportTraces.position));
      const [{ planned } = { planned: 0 }] = await db
        .select({ planned: sql<number>`count(*)::int` })
        .from(exportTraces)
        .where(eq(exportTraces.exportId, exportId));
      const excludedReasons: Record<string, number> = { ...e.excludedReasons };
      const bump = (k: string, n = 1) => {
        if (n > 0) excludedReasons[k] = (excludedReasons[k] ?? 0) + n;
      };
      // Rows for deleted traces vanish via FK cascade; count them as unavailable.
      bump("unavailable", Math.max(0, planned - snapshot.length));
      const usable = snapshot.filter((t) => {
        const ok = t.status === "published" && !t.bannedAt && t.blobKey;
        if (!ok) bump("unavailable");
        return ok;
      }) as { id: string; revision: number; blobKey: string; sizeBytes: number }[];

      const shards = planShards(usable, L.exportShardBytes);
      const shardInfos: ShardInfo[] = shards.map((_, i) => ({
        path: shardPath(i, shards.length),
        traces: 0,
        bytes: 0,
        sha256: "",
      }));
      const included: { id: string; revision: number }[] = [];
      let totalBytes = 0;
      const maxBytes = Math.floor(L.exportMaxBytes * 1.25); // converted formats can differ from stored sizes

      const zip = new yazl.ZipFile();
      const out = zip.outputStream as unknown as Readable;
      output = out;
      zip.on("error", (err: Error) => out.destroy(err));
      const uploadP = ctx.blobs.putStream(key, out, { contentType: "application/zip" });
      // Avoid an unhandled rejection while shards are still being produced.
      uploadP.catch(() => {});

      const mtime = clock.now();
      zip.addBuffer(Buffer.from(CC0_LEGAL_CODE, "utf8"), "LICENSE", { mtime });
      zip.addBuffer(
        Buffer.from(`${JSON.stringify(traceJsonSchema(), null, 2)}\n`, "utf8"),
        "schema.json",
        { mtime },
      );

      const format = e.format;
      const shardDone = shards.map((items, i) => {
        const info = shardInfos[i]!;
        return new Promise<void>((resolve, reject) => {
          zip.addReadStreamLazy(info.path, { mtime }, (cb) => {
            const hash = createHash("sha256");
            const gen = async function* () {
              for (const t of items) {
                let line: Buffer;
                try {
                  line = await traceLine(t, format, e.includeReasoning, e.replacements);
                } catch (err) {
                  ctx.logger?.warn(
                    { err, traceId: t.id, exportId },
                    "export: skipping unreadable trace",
                  );
                  bump("unavailable");
                  continue;
                }
                totalBytes += line.length;
                if (totalBytes > maxBytes) throw new Error("Export exceeds the maximum size");
                hash.update(line);
                info.traces++;
                info.bytes += line.length;
                included.push({ id: t.id, revision: t.revision });
                yield line;
              }
              info.sha256 = hash.digest("hex");
            };
            const stream = Readable.from(gen(), { objectMode: false });
            stream.once("end", () => resolve());
            stream.once("error", reject);
            cb(null, stream);
          });
        });
      });
      // If the upload settles before every shard was produced, it failed: don't wait forever.
      await Promise.race([
        Promise.all(shardDone),
        uploadP.then(() => {
          throw new Error("Upload finished before the zip was complete");
        }),
      ]);

      const exportedAt = clock.now();
      const [collection] = e.collectionId
        ? await db
            .select({ collection: collections, owner: users })
            .from(collections)
            .innerJoin(users, eq(users.id, collections.ownerId))
            .where(eq(collections.id, e.collectionId))
        : [];
      const excluded = Object.values(excludedReasons).reduce((a, b) => a + b, 0);
      const manifest: ExportManifest = {
        name: `traces-host-${collection ? `${collection.owner.username}-${collection.collection.name}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-") : "search"}`,
        schema: SCHEMA_ID,
        format,
        includeReasoning: e.includeReasoning,
        replacements: e.replacements,
        ...(e.replacements === "surrogates" ? { surrogateVersion: SURROGATE_VERSION } : {}),
        exportId,
        createdAt: e.createdAt.toISOString(),
        exportedAt: exportedAt.toISOString(),
        source: collection
          ? {
              type: "collection",
              collection: {
                id: collection.collection.id,
                title: collection.collection.title,
                description: collection.collection.description,
                name: collection.collection.name,
                tags: collection.collection.tags,
                url: `${config.appUrl}${collectionPath(collection.owner.username, collection.collection.name)}`,
                owner: collection.owner.username,
              },
            }
          : { type: "filter" },
        filters: e.filter,
        counts: {
          traces: included.length,
          excluded,
          excludedReasons,
          shards: shards.length,
          bytes: totalBytes,
        },
        shards: shardInfos,
        traces: included,
        license: "CC0-1.0",
        generator: "traces.host",
      };
      zip.addBuffer(
        Buffer.from(
          renderDatasetCard(manifest, config.appUrl, {
            readme: collection?.collection.readme,
          }),
          "utf8",
        ),
        "README.md",
        {
          mtime,
        },
      );
      zip.addBuffer(
        Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
        "manifest.json",
        { mtime },
      );
      zip.end();
      const { size } = await uploadP;

      const fileName = `traces-host-${manifest.name.replace(/^traces-host-/, "")}-${exportedAt.toISOString().slice(0, 10)}.zip`;
      const done = await db
        .update(exportsTable)
        .set({
          status: "ready",
          blobKey: key,
          fileName,
          traceCount: included.length,
          excludedCount: excluded,
          excludedReasons,
          sizeBytes: size,
          manifest: manifest as unknown as Record<string, unknown>,
          completedAt: exportedAt,
          expiresAt: new Date(exportedAt.getTime() + L.exportTtlHours * 3_600_000),
        })
        .where(and(eq(exportsTable.id, exportId), eq(exportsTable.status, "building")))
        .returning({ id: exportsTable.id });
      if (done.length === 0) {
        // Invalidated while building (a trace was deleted/changed): discard the zip. The row is
        // no longer building, so nothing writes this key again and a queued retry is safe.
        await discardBlobs(ctx, [key], "export_invalidated");
        return "skipped";
      }
      return "ready";
    } catch (err) {
      output?.destroy();
      await ctx.blobs.delete(key).catch(() => {});
      if (!finalAttempt) {
        await db
          .update(exportsTable)
          .set({ status: "queued" })
          .where(eq(exportsTable.id, exportId));
        throw err;
      }
      ctx.logger?.error({ err, exportId }, "export build failed");
      // No more attempts will write this key: make sure a partial zip doesn't linger.
      await discardBlobs(ctx, [key], "write_discarded");
      await db
        .update(exportsTable)
        .set({ status: "failed", error: err instanceof Error ? err.message : "Export failed" })
        .where(eq(exportsTable.id, exportId));
      return "failed";
    }
  }

  return { createExport, getExport, getExportJob, listMine, buildExport, toExportJob };
}
