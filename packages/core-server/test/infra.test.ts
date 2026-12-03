import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppError,
  BlobNotFoundError,
  BucketNotFoundError,
  decideStatus,
  loadConfig,
  MemoryJobQueue,
  packChunks,
  parseClientHeader,
  S3BlobStore,
  schema,
  toApiError,
} from "../src/index.js";
import {
  blobDeleteBackoffMs,
  drainBlobDeletes,
  enqueueBlobDeletes,
} from "../src/services/blob-outbox.js";
import { blobKeys } from "../src/storage/blob-store.js";
import { resolveS3Timeouts, S3_TIMEOUT_PROFILES } from "../src/storage/s3.js";
import {
  createTestContext,
  createUser,
  gzipTrace,
  makeTrace,
  revisionBlobKey,
  sourceKey,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";
import {
  DecompressedTooLargeError,
  encodeJsonGz,
  gunzipGuarded,
  gunzipLimited,
  gzipJson,
  sha256Hex,
} from "../src/util/gzip.js";
import { createSemaphore } from "../src/util/semaphore.js";

describe("cleanup", () => {
  let t: TestContext;
  beforeEach(async () => {
    t = await createTestContext();
  });
  afterEach(async () => {
    await t.close();
  });

  it("removes expired exports, orphaned uploads and superseded revisions", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const ada = await createUser(t, "ada");
    const tr = await uploadTrace(t, ada.id, makeTrace(), { publish: true });
    const e = await t.services.exports.createExport(
      { userId: jmarlow.id, role: "user" },
      { filter: {} },
    );
    await t.drain();

    // An upload that was created and PUT but never completed, plus a stray incoming object.
    const { body, sha256 } = gzipTrace(makeTrace());
    const pending = await t.services.uploads.createUpload(jmarlow.id, {
      agent: "claude-code",
      sourceKeyHash: sourceKey("never"),
      sizeBytes: body.length,
      sha256,
      publish: false,
    });
    await t.blobs.put(blobKeys.incoming(pending.uploadId), body);
    await t.blobs.put("incoming/up_stray00000000000.json.gz", "x");
    // A superseded revision whose blob deletion previously failed.
    await t.blobs.put(blobKeys.traceRevision(tr.traceId, 0), "old");
    await t.db.insert(schema.traceRevisions).values({
      traceId: tr.traceId,
      revision: 0,
      blobKey: blobKeys.traceRevision(tr.traceId, 0),
      contentSha256: "x",
      sizeBytes: 3,
      source: "upload",
      supersededAt: t.clock.now(),
    });

    t.clock.advanceHours(1);
    const early = await t.services.cleanup.run();
    expect(early).toMatchObject({
      expiredExports: 0,
      expiredUploads: 0,
      orphanIncomingBlobs: 0,
      supersededRevisions: 1,
    });

    t.clock.advanceHours(25);
    const report = await t.services.cleanup.run();
    expect(report).toMatchObject({
      expiredExports: 1,
      expiredUploads: 1,
      orphanIncomingBlobs: 1,
      abandonedTraces: 1,
    });
    expect(t.blobs.keys()).toEqual([await revisionBlobKey(t, tr.traceId, 1)]);
    const [ex] = await t.db
      .select()
      .from(schema.exportsTable)
      .where(eq(schema.exportsTable.id, e.id));
    expect(ex).toMatchObject({ status: "expired", blobKey: null });
    expect((await t.services.exports.getExport(e.id, null)).downloadUrl).toBeNull();
    // The placeholder trace of the abandoned upload is gone.
    await expect(
      t.services.traces.get(pending.traceId, { userId: jmarlow.id, role: "user" }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("fails uploads whose processing job was lost, so their file and records are cleaned up", async () => {
    const u = await createUser(t, "stuck");
    const { body, sha256 } = gzipTrace(makeTrace());
    const up = await t.services.uploads.createUpload(u.id, {
      agent: "claude-code",
      sourceKeyHash: sourceKey("stuck"),
      sizeBytes: body.length,
      sha256,
      publish: false,
    });
    await t.blobs.put(blobKeys.incoming(up.uploadId), body);
    // Completed, but the job never ran.
    await t.db
      .update(schema.uploads)
      .set({ status: "processing" })
      .where(eq(schema.uploads.id, up.uploadId));

    t.clock.advanceHours(1);
    expect((await t.services.cleanup.run()).stuckUploads).toBe(0);
    expect(t.blobs.keys()).toContain(blobKeys.incoming(up.uploadId));

    t.clock.advanceHours(25);
    expect((await t.services.cleanup.run()).stuckUploads).toBe(1);
    expect(t.blobs.keys()).not.toContain(blobKeys.incoming(up.uploadId));
    const [row] = await t.db
      .select()
      .from(schema.uploads)
      .where(eq(schema.uploads.id, up.uploadId));
    // Failed, then expired in the same run (both are terminal and kept 30 days).
    expect(row?.status).toBe("expired");
    const [trace] = await t.db.select().from(schema.traces).where(eq(schema.traces.id, up.traceId));
    expect(trace?.status).toBe("failed");
  });
});

describe("blob deletion outbox", () => {
  let t: TestContext;
  beforeEach(async () => {
    t = await createTestContext();
  });
  afterEach(async () => {
    await t.close();
  });
  const outbox = () => t.db.select().from(schema.pendingBlobDeletes);

  it("a failing delete doesn't stop later cleanup steps, and nothing is forgotten", async () => {
    const ada = await createUser(t, "ada");
    const tr = await uploadTrace(t, ada.id, makeTrace(), { publish: true });
    const e = await t.services.exports.createExport(
      { userId: ada.id, role: "user" },
      { filter: {} },
    );
    await t.drain();
    // A superseded revision whose blob is still there (step 5 uses a throwing deleteMany).
    await t.blobs.put(blobKeys.traceRevision(tr.traceId, 0), "old");
    await t.db.insert(schema.traceRevisions).values({
      traceId: tr.traceId,
      revision: 0,
      blobKey: blobKeys.traceRevision(tr.traceId, 0),
      contentSha256: "x",
      sizeBytes: 3,
      source: "upload",
      supersededAt: t.clock.now(),
    });
    // Rows only later steps remove.
    await t.db
      .insert(schema.rateLimits)
      .values({ key: "stale", tokens: 1, updatedAt: new Date("2026-01-01T00:00:00Z") });

    t.blobs.failDeletes = () => true;
    t.clock.advanceHours(25);
    const report = await t.services.cleanup.run();
    expect(report.failedSteps).toEqual(["superseded-revisions"]);
    expect(report).toMatchObject({ expiredExports: 1, staleRateLimits: 1 });
    // The export's zip is still there, so its row keeps pointing at it for the next run.
    const exportRow = async () =>
      (await t.db.select().from(schema.exportsTable).where(eq(schema.exportsTable.id, e.id)))[0];
    expect((await exportRow())?.blobKey).toBe(blobKeys.export(e.id));
    expect(t.blobs.keys()).toContain(blobKeys.export(e.id));

    t.blobs.failDeletes = null;
    const recovered = await t.services.cleanup.run();
    expect(recovered).toMatchObject({ failedSteps: [], supersededRevisions: 1 });
    expect((await exportRow())?.blobKey).toBeNull();
    expect(t.blobs.keys()).toEqual([await revisionBlobKey(t, tr.traceId, 1)]);
  });

  it("the cleanup job doesn't throw when a step does", async () => {
    t.blobs.list = () => Promise.reject(new Error("bucket unreachable"));
    t.clock.advanceHours(25);
    const report = await t.services.cleanup.run();
    expect(report.failedSteps).toEqual(["orphan-incoming"]);
  });

  it("retries a failed deletion with exponential backoff until the bucket confirms it", async () => {
    const ada = await createUser(t, "ada");
    const tr = await uploadTrace(t, ada.id, makeTrace(), { publish: true });
    t.blobs.failDeletes = (k) => k.startsWith(`traces/${tr.traceId}/`);
    await t.services.traces.delete(tr.traceId, { userId: ada.id, role: "user" });
    expect(t.blobs.keys().some((k) => k.startsWith(`traces/${tr.traceId}/`))).toBe(true);
    const start = t.clock.now().getTime();
    const [row] = await outbox();
    expect(row).toMatchObject({
      key: `traces/${tr.traceId}/`,
      isPrefix: true,
      reason: "trace_deleted",
      attempts: 1,
    });
    // The in-process attempt failed once: the next try is 2^1 minutes away.
    expect(row!.nextAttemptAt.getTime() - start).toBe(2 * 60_000);
    expect(row!.lastError).toContain("simulated delete failure");

    // Not due yet: nothing is claimed.
    expect(await drainBlobDeletes(t.ctx)).toEqual({ deleted: 0, failed: 0 });
    t.clock.advance(2 * 60_000);
    expect(await drainBlobDeletes(t.ctx)).toEqual({ deleted: 0, failed: 1 });
    const [again] = await outbox();
    expect(again!.attempts).toBe(2);
    expect(again!.nextAttemptAt.getTime() - t.clock.now().getTime()).toBe(4 * 60_000);
    // A claimed row is rescheduled when it is claimed, so an overlapping run skips it.
    expect(await drainBlobDeletes(t.ctx)).toEqual({ deleted: 0, failed: 0 });

    // Long outages back off to at most a day between tries.
    await t.db
      .update(schema.pendingBlobDeletes)
      .set({ attempts: 40, nextAttemptAt: t.clock.now() });
    expect(await drainBlobDeletes(t.ctx)).toEqual({ deleted: 0, failed: 1 });
    const [capped] = await outbox();
    expect(capped!.nextAttemptAt.getTime() - t.clock.now().getTime()).toBe(86_400_000);

    t.blobs.failDeletes = null;
    t.clock.advance(86_400_000);
    expect(await drainBlobDeletes(t.ctx)).toEqual({ deleted: 1, failed: 0 });
    expect(await outbox()).toHaveLength(0);
    expect(t.blobs.keys().some((k) => k.startsWith(`traces/${tr.traceId}/`))).toBe(false);
  });

  it("drains at most the given number of rows, oldest due first", async () => {
    await t.db.transaction((tx) =>
      enqueueBlobDeletes(tx, ["a/1", "a/2", "a/3"], {
        reason: "write_discarded",
        now: t.clock.now(),
      }),
    );
    for (const k of ["a/1", "a/2", "a/3"]) await t.blobs.put(k, "x");
    t.clock.advance(60_000);
    expect(await drainBlobDeletes(t.ctx, 2)).toEqual({ deleted: 2, failed: 0 });
    expect(await outbox()).toHaveLength(1);
    expect(await drainBlobDeletes(t.ctx, 2)).toEqual({ deleted: 1, failed: 0 });
    expect(t.blobs.keys()).toEqual([]);
  });

  it("queues nothing for empty input, drops duplicates and refuses broad prefixes", async () => {
    const now = t.clock.now();
    expect((await enqueueBlobDeletes(t.db, [], { reason: "trace_deleted", now })).rows).toEqual([]);
    const q = await enqueueBlobDeletes(t.db, ["x/1", "x/1", "", null, { key: "x/1" }], {
      reason: "trace_deleted",
      now,
    });
    expect(q.rows.map((r) => r.key)).toEqual(["x/1"]);
    for (const key of ["", "/", "traces/", "traces//", "traces/t_1"])
      await expect(
        enqueueBlobDeletes(t.db, [{ key, isPrefix: true }], { reason: "trace_deleted", now }),
      ).rejects.toThrow("unsafe prefix");
  });

  it("backs off 2^attempts minutes, capped at a day", () => {
    expect([0, 1, 2, 3, 10, 11, 50].map(blobDeleteBackoffMs)).toEqual([
      60_000, 120_000, 240_000, 480_000, 61_440_000, 86_400_000, 86_400_000,
    ]);
  });
});

describe("storage", () => {
  it("S3 timeouts: web is shorter than the worker, env overrides single values (§C13)", () => {
    expect(S3_TIMEOUT_PROFILES.web).toEqual({
      connectionTimeoutMs: 5_000,
      requestTimeoutMs: 15_000,
      socketTimeoutMs: 30_000,
      maxAttempts: 3,
    });
    expect(S3_TIMEOUT_PROFILES.worker).toEqual({
      ...S3_TIMEOUT_PROFILES.web,
      requestTimeoutMs: 60_000,
    });
    expect(resolveS3Timeouts("web", { requestTimeoutMs: 20_000, maxAttempts: undefined })).toEqual({
      ...S3_TIMEOUT_PROFILES.web,
      requestTimeoutMs: 20_000,
    });
    const opts = { bucket: "b", accessKeyId: "a", secretAccessKey: "s", region: "auto" };
    expect(new S3BlobStore(opts).timeouts).toEqual(S3_TIMEOUT_PROFILES.worker);
    expect(new S3BlobStore({ ...opts, timeoutProfile: "web" }).timeouts).toEqual(
      S3_TIMEOUT_PROFILES.web,
    );

    const env = {
      DATABASE_URL: "postgres://x",
      BUCKET: "b",
      ACCESS_KEY_ID: "a",
      SECRET_ACCESS_KEY: "s",
    };
    expect(loadConfig(env).s3.timeouts).toEqual({});
    expect(
      loadConfig({
        ...env,
        S3_CONNECTION_TIMEOUT_MS: "1000",
        S3_REQUEST_TIMEOUT_MS: "2000",
        S3_SOCKET_TIMEOUT_MS: "3000",
        S3_MAX_ATTEMPTS: "5",
      }).s3.timeouts,
    ).toEqual({
      connectionTimeoutMs: 1000,
      requestTimeoutMs: 2000,
      socketTimeoutMs: 3000,
      maxAttempts: 5,
    });
    expect(() => loadConfig({ ...env, S3_REQUEST_TIMEOUT_MS: "0" })).toThrow(
      /S3_REQUEST_TIMEOUT_MS/,
    );
  });

  it("S3 store gives up on a bucket that never answers, after maxAttempts (§C13)", async () => {
    // A local server that accepts every request and never responds.
    let requests = 0;
    const server = createServer(() => {
      requests++;
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const store = new S3BlobStore({
        bucket: "b",
        accessKeyId: "a",
        secretAccessKey: "s",
        region: "auto",
        endpoint: `http://127.0.0.1:${port}`,
        forcePathStyle: true,
        timeouts: { requestTimeoutMs: 150, maxAttempts: 2 },
      });
      const started = Date.now();
      await expect(store.getBytes("k")).rejects.toMatchObject({ name: "TimeoutError" });
      expect(requests).toBe(2);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("S3 best-effort deletes report per-key failures and never throw", async () => {
    const client = new S3Client({
      region: "auto",
      credentials: { accessKeyId: "a", secretAccessKey: "b" },
    });
    const mock = mockClient(client);
    mock
      .on(DeleteObjectsCommand)
      .resolvesOnce({
        Errors: [
          { Key: "b", Code: "AccessDenied", Message: "nope" },
          { Key: "c", Code: "NoSuchKey", Message: "gone" },
        ],
      })
      .rejectsOnce(new Error("socket hang up"))
      .resolvesOnce({ Errors: [{ Code: "InternalError", Message: "try again" }] });
    const store = new S3BlobStore({
      bucket: "b",
      accessKeyId: "a",
      secretAccessKey: "b",
      region: "auto",
      client,
    });
    expect(await store.deleteManyBestEffort(["a", "b", "c", "a"])).toEqual({
      failed: [{ key: "b", error: "AccessDenied: nope" }],
    });
    expect(mock.commandCalls(DeleteObjectsCommand)[0]!.args[0].input.Delete?.Objects).toEqual([
      { Key: "a" },
      { Key: "b" },
      { Key: "c" },
    ]);
    expect(await store.deleteManyBestEffort(["x", "y"])).toEqual({
      failed: [
        { key: "x", error: "socket hang up" },
        { key: "y", error: "socket hang up" },
      ],
    });
    // An error tied to no key confirms nothing in the batch.
    expect((await store.deleteManyBestEffort(["p", "q"])).failed.map((f) => f.key)).toEqual([
      "p",
      "q",
    ]);
    expect(await store.deleteManyBestEffort([])).toEqual({ failed: [] });
  });

  it("S3 presigned PUT signs content-length and checksum; GET sets the filename", async () => {
    const store = new S3BlobStore({
      bucket: "b",
      accessKeyId: "AKIAEXAMPLEEXAMPLE00",
      secretAccessKey: "secretsecretsecretsecretsecretsecret0000",
      region: "auto",
      endpoint: "https://storage.example.test",
      forcePathStyle: true,
    });
    const sha = sourceKey("body");
    const put = await store.presignPut("incoming/up_1.json.gz", {
      contentLength: 123,
      sha256Hex: sha,
      contentType: "application/gzip",
      expiresInSec: 900,
    });
    const url = new URL(put.url);
    expect(url.host).toBe("storage.example.test");
    expect(url.pathname).toBe("/b/incoming/up_1.json.gz");
    const signed = url.searchParams.get("X-Amz-SignedHeaders")!;
    expect(signed).toContain("content-length");
    expect(signed).toContain("x-amz-checksum-sha256");
    expect(put.headers["x-amz-checksum-sha256"]).toBe(Buffer.from(sha, "hex").toString("base64"));
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    const get = new URL(
      await store.presignGet("exports/x.zip", { expiresInSec: 60, downloadName: "data set.zip" }),
    );
    expect(get.searchParams.get("response-content-disposition")).toContain(
      'filename="data set.zip"',
    );
  });

  it("S3 store maps 404s and reads streams (mocked client)", async () => {
    const client = new S3Client({
      region: "auto",
      credentials: { accessKeyId: "a", secretAccessKey: "b" },
    });
    const mock = mockClient(client);
    const notFound = new S3ServiceException({
      name: "NotFound",
      $fault: "client",
      $metadata: { httpStatusCode: 404 },
    });
    mock.on(HeadObjectCommand, { Key: "missing" }).rejects(notFound);
    mock.on(HeadObjectCommand, { Key: "there" }).resolves({ ContentLength: 5, ContentType: "x/y" });
    mock.on(GetObjectCommand).resolves({ Body: Readable.from([Buffer.from("hello")]) as never });
    mock.on(PutObjectCommand).resolves({});
    const store = new S3BlobStore({
      bucket: "b",
      accessKeyId: "a",
      secretAccessKey: "b",
      region: "auto",
      client,
    });
    expect(await store.head("missing")).toBeNull();
    expect(await store.head("there")).toMatchObject({ size: 5, contentType: "x/y" });
    expect((await store.getBytes("k")).toString()).toBe("hello");
    await store.put("k", "v");
    expect(mock.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({
      Bucket: "b",
      Key: "k",
    });
  });

  it("S3 store reports a deleted bucket as BucketNotFoundError, never as a missing blob", async () => {
    const client = new S3Client({
      region: "auto",
      credentials: { accessKeyId: "a", secretAccessKey: "b" },
    });
    const mock = mockClient(client);
    const noBucket = new S3ServiceException({
      name: "NoSuchBucket",
      $fault: "client",
      $metadata: { httpStatusCode: 404 },
    });
    mock.on(GetObjectCommand).rejects(noBucket);
    mock.on(DeleteObjectCommand).rejects(noBucket);
    mock.on(PutObjectCommand).rejects(noBucket);
    const store = new S3BlobStore({
      bucket: "gone",
      accessKeyId: "a",
      secretAccessKey: "b",
      region: "auto",
      client,
    });
    await expect(store.getStream("traces/t_1/r1.json.gz")).rejects.toBeInstanceOf(
      BucketNotFoundError,
    );
    await expect(store.getBytes("k")).rejects.not.toBeInstanceOf(BlobNotFoundError);
    // A delete used to swallow every 404, so it "succeeded" against a missing bucket.
    await expect(store.delete("k")).rejects.toBeInstanceOf(BucketNotFoundError);
    await expect(store.put("k", "v")).rejects.toThrow("Bucket not found: gone");
  });

  it("gunzip guard stops at the limit", async () => {
    const gz = gzipSync(Buffer.alloc(1_000_000));
    await expect(gunzipGuarded(Readable.from([gz]), 100_000)).rejects.toBeInstanceOf(
      DecompressedTooLargeError,
    );
    const ok = await gunzipGuarded(Readable.from([gz]), 2_000_000);
    expect(ok.data.length).toBe(1_000_000);
    expect(ok.compressedBytes).toBe(gz.length);
  });

  it("streaming gunzip passes data through and errors past the limit", async () => {
    const gz = gzipSync(Buffer.alloc(1_000_000, 1));
    const chunks: Buffer[] = [];
    for await (const c of gunzipLimited(Readable.from([gz]), 1_000_001)) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).equals(Buffer.alloc(1_000_000, 1))).toBe(true);
    const tooBig = async () => {
      for await (const _ of gunzipLimited(Readable.from([gz]), 100_000)) {
        /* drain */
      }
    };
    await expect(tooBig()).rejects.toBeInstanceOf(DecompressedTooLargeError);
  });

  it("a semaphore runs one task at a time and frees its permit on failure", async () => {
    const sem = createSemaphore(1);
    const order: string[] = [];
    let releaseFirst!: () => void;
    const first = sem.run(async () => {
      order.push("first:start");
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      order.push("first:end");
      throw new Error("boom");
    });
    const second = sem.run(async () => {
      order.push("second");
      return 2;
    });
    await Promise.resolve();
    expect(sem.waiting).toBe(1);
    releaseFirst();
    await expect(first).rejects.toThrow("boom");
    expect(await second).toBe(2);
    expect(order).toEqual(["first:start", "first:end", "second"]);
    expect(sem.waiting).toBe(0);
  });
});

describe("misc", () => {
  it("errors map to api-contract shapes", () => {
    const e = new AppError("rate_limited", "slow", { details: { retryAfterMs: 5 } });
    expect(toApiError(e)).toEqual({
      status: 429,
      body: { error: { code: "rate_limited", message: "slow", details: { retryAfterMs: 5 } } },
    });
    expect(toApiError(new Error("boom"))).toEqual({
      status: 500,
      body: { error: { code: "internal", message: "Internal server error" } },
    });
  });

  it("config validates env", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    const c = loadConfig({
      DATABASE_URL: "postgres://x",
      BUCKET: "b",
      ACCESS_KEY_ID: "a",
      SECRET_ACCESS_KEY: "s",
      ENDPOINT: "https://e.test",
      S3_FORCE_PATH_STYLE: "true",
      APP_URL: "https://traces.host/",
    });
    expect(c.s3).toMatchObject({
      bucket: "b",
      region: "auto",
      forcePathStyle: true,
      presignChecksum: true,
    });
    expect(c.service.appUrl).toBe("https://traces.host");
    expect(c.service.limits.maxUploadBytes).toBe(50 * 1024 * 1024);
  });

  it("caps in-request parses at 64 MiB unless MAX_SYNC_PARSE_BYTES says otherwise", () => {
    // Owner value (docs/plans/PRODUCTION_READINESS_PLAN.md § Owner values).
    const env = {
      DATABASE_URL: "postgres://x",
      BUCKET: "b",
      ACCESS_KEY_ID: "a",
      SECRET_ACCESS_KEY: "s",
      APP_URL: "https://traces.host",
    };
    expect(loadConfig(env).service.limits.maxSyncParseBytes).toBe(64 * 1024 * 1024);
    expect(
      loadConfig({ ...env, MAX_SYNC_PARSE_BYTES: "1048576" }).service.limits.maxSyncParseBytes,
    ).toBe(1024 * 1024);
  });

  it("config keeps today's worker concurrency and limits unless overridden (§C5)", () => {
    const base = {
      DATABASE_URL: "postgres://x",
      BUCKET: "b",
      ACCESS_KEY_ID: "a",
      SECRET_ACCESS_KEY: "s",
      APP_URL: "https://traces.host",
    };
    const today = loadConfig(base);
    expect(today.workerConcurrency).toBe(2);
    expect(today.worker).toEqual({ processConcurrency: 2, exportConcurrency: 1 });
    expect(today.service.limits.maxDecompressedBytes).toBe(200 * 1024 * 1024);

    expect(loadConfig({ ...base, WORKER_CONCURRENCY: "5" }).worker).toEqual({
      processConcurrency: 5,
      exportConcurrency: 2,
    });
    const tuned = loadConfig({
      ...base,
      WORKER_CONCURRENCY: "4",
      WORKER_PROCESS_CONCURRENCY: "1",
      WORKER_EXPORT_CONCURRENCY: "1",
      MAX_DECOMPRESSED_BYTES: "1048576",
      MAX_SYNC_PARSE_BYTES: "2048",
    });
    expect(tuned.worker).toEqual({ processConcurrency: 1, exportConcurrency: 1 });
    expect(tuned.service.limits.maxDecompressedBytes).toBe(1024 * 1024);
    expect(tuned.service.limits.maxSyncParseBytes).toBe(2048);
    expect(() => loadConfig({ ...base, WORKER_PROCESS_CONCURRENCY: "0" })).toThrow(
      /WORKER_PROCESS_CONCURRENCY/,
    );
    expect(() => loadConfig({ ...base, MAX_DECOMPRESSED_BYTES: "lots" })).toThrow(
      /MAX_DECOMPRESSED_BYTES/,
    );
  });

  it("encodes JSON blobs off the event loop, hashing the raw bytes (§C5)", async () => {
    const value = { title: "naïve café ☕", n: [1, 2, 3], nested: { s: "x".repeat(10_000) } };
    const json = JSON.stringify(value);
    const enc = await encodeJsonGz(value);
    // Same hash and size as hashing the JSON string, so stored contentSha256 values still match.
    expect(enc.sha256).toBe(sha256Hex(json));
    expect(enc.jsonBytes).toBe(Buffer.byteLength(json, "utf8"));
    expect(enc).not.toHaveProperty("json");
    expect(gunzipSync(enc.gz).toString("utf8")).toBe(json);
    // The sync variant (small download conversions) produces the same bytes.
    const sync = gzipJson(value);
    expect(sync.jsonBytes).toBe(enc.jsonBytes);
    expect(gunzipSync(sync.gz).toString("utf8")).toBe(json);
  });

  it("config requires a public APP_URL on Railway (§I11)", () => {
    const env = {
      DATABASE_URL: "postgres://x",
      BUCKET: "b",
      ACCESS_KEY_ID: "a",
      SECRET_ACCESS_KEY: "s",
    };
    // Off Railway (local, CI, tests) the localhost default still applies.
    expect(loadConfig(env).service.appUrl).toBe("http://localhost:3000");
    expect(loadConfig({ ...env, APP_URL: "http://localhost:3000" }).service.appUrl).toBe(
      "http://localhost:3000",
    );
    const railway = { ...env, RAILWAY_ENVIRONMENT: "production" };
    expect(() => loadConfig(railway)).toThrow(/APP_URL: must be set on Railway/);
    expect(() => loadConfig({ ...railway, APP_URL: "http://localhost:3000" })).toThrow(
      /APP_URL: must be the public origin on Railway, not localhost/,
    );
    expect(() => loadConfig({ ...railway, APP_URL: "http://127.0.0.1:8080" })).toThrow(/APP_URL/);
    expect(() =>
      loadConfig({ ...env, RAILWAY_ENVIRONMENT_NAME: "staging", APP_URL: "http://[::1]:3000" }),
    ).toThrow(/APP_URL/);
    expect(loadConfig({ ...railway, APP_URL: "https://traces.host/" }).service.appUrl).toBe(
      "https://traces.host",
    );
    // Reported together with schema errors.
    expect(() => loadConfig({ RAILWAY_ENVIRONMENT: "staging" })).toThrow(
      /DATABASE_URL[\s\S]*APP_URL: must be set/,
    );
  });

  it("chunks text near the target size", () => {
    const words = Array.from({ length: 5000 }, (_, i) => `w${i}`).join(" ");
    const chunks = packChunks(["short", words, "tail"], 8000);
    expect(chunks.every((c) => c.length <= 8000)).toBe(true);
    expect(chunks.join(" ").replace(/\s+/g, " ")).toContain("w4999");
    expect(packChunks(["x".repeat(20_000)], 8000).map((c) => c.length)).toEqual([8000, 8000, 4000]);
  });

  it("decides processing status", () => {
    const base = {
      previousStatus: "uploading" as const,
      hadRevision: false,
      publishRequested: false,
    };
    expect(decideStatus(base)).toBe("draft");
    expect(decideStatus({ ...base, publishRequested: true })).toBe("published");
    expect(decideStatus({ ...base, previousStatus: "published", hadRevision: true })).toBe(
      "published",
    );
    expect(decideStatus({ ...base, previousStatus: "draft", hadRevision: true })).toBe("draft");
    expect(
      decideStatus({
        ...base,
        previousStatus: "quarantined",
        hadRevision: true,
        publishRequested: true,
      }),
    ).toBe("quarantined");
  });

  it("parses the client header and dedupes queued jobs", async () => {
    expect(parseClientHeader("cli/0.3.1 redact/1.0.0")).toEqual({
      clientVersion: "cli/0.3.1",
      redactorVersion: "redact@1.0.0",
    });
    const q = new MemoryJobQueue();
    expect(await q.send("export.build", { exportId: "x" }, { singletonKey: "x" })).toBeTruthy();
    expect(await q.send("export.build", { exportId: "x" }, { singletonKey: "x" })).toBeNull();
  });
});
