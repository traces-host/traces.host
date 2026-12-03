import { gunzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BucketSpec,
  parseClientHeader,
  RATE_LIMITS,
  schema,
  toTraceDetail,
} from "../src/index.js";
import { blobKeys } from "../src/storage/blob-store.js";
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

let t: TestContext;
beforeEach(async () => {
  t = await createTestContext();
});
afterEach(async () => {
  await t.close();
});

const as = (u: schema.UserRow) => ({ userId: u.id, role: "user" as const });

async function traceRow(id: string) {
  const [row] = await t.db.select().from(schema.traces).where(eq(schema.traces.id, id));
  return row!;
}

async function revisions(id: string) {
  return t.db
    .select()
    .from(schema.traceRevisions)
    .where(eq(schema.traceRevisions.traceId, id))
    .orderBy(schema.traceRevisions.revision);
}

async function chunkText(id: string) {
  const rows = await t.db
    .select()
    .from(schema.traceSearchChunks)
    .where(eq(schema.traceSearchChunks.traceId, id));
  return rows.map((r) => r.content).join("\n");
}

describe("pending revisions", () => {
  it("holds re-uploads of a published trace for review, then publishes them", async () => {
    const owner = await createUser(t, "jmarlow");
    const first = await uploadTrace(
      t,
      owner.id,
      makeTrace({ title: "Live title", prompt: "Fix the zebra parser", reply: "live answer" }),
      { key: "sess", publish: true },
    );
    const id = first.traceId;
    const liveBefore = await traceRow(id);
    expect(liveBefore.status).toBe("published");
    expect(liveBefore.revision).toBe(1);

    const second = await uploadTrace(
      t,
      owner.id,
      makeTrace({
        title: "Pending title",
        prompt: "Fix the zebra parser",
        reply: "pending quokka answer",
        toolCalls: 4,
      }),
      { key: "sess" },
    );
    expect(second.traceId).toBe(id);

    // Live columns, search and status untouched; the pending revision is stored.
    const live = await traceRow(id);
    expect(live.revision).toBe(1);
    expect(live.pendingRevision).toBe(2);
    expect(live.status).toBe("published");
    expect(live.title).toBe("Live title");
    expect(live.toolCallCount).toBe(liveBefore.toolCallCount);
    expect(live.blobKey).toBe(liveBefore.blobKey);
    expect(live.contentSha256).toBe(liveBefore.contentSha256);
    expect(live.topScore).toBe(liveBefore.topScore);
    expect(await chunkText(id)).not.toContain("quokka");
    expect(JSON.stringify(await t.services.traces.getContent(id, null))).toContain("live answer");
    expect(t.blobs.keys().sort()).toEqual(
      [await revisionBlobKey(t, id, 1), await revisionBlobKey(t, id, 2)].sort(),
    );
    const [up] = await t.db
      .select()
      .from(schema.uploads)
      .where(eq(schema.uploads.id, second.uploadId));
    expect(up?.status).toBe("processed");

    // Only the owner sees it.
    const ownerDetail = toTraceDetail(await t.services.traces.get(id, as(owner)));
    expect(ownerDetail.pendingRevision).toBe(2);
    expect(toTraceDetail(await t.services.traces.get(id, null)).pendingRevision).toBeNull();
    const pending = await t.services.traces.getPendingContent(id, as(owner));
    expect(pending.revision).toBe(2);
    expect(JSON.stringify(pending.content)).toContain("pending quokka answer");
    const stranger = await createUser(t, "ada");
    await expect(t.services.traces.getPendingContent(id, as(stranger))).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(t.services.traces.getPendingContent(id, null)).rejects.toMatchObject({
      code: "unauthorized",
    });
    await expect(t.services.traces.publishPendingRevision(id, as(stranger))).rejects.toMatchObject({
      code: "forbidden",
    });

    // Pending traces are listable for the drafts page.
    const listed = await t.services.traces.listByOwner(owner.id, as(owner), { pendingOnly: true });
    expect(listed.items.map((i) => i.trace.id)).toEqual([id]);

    // Publish the update: applied exactly like a processed upload.
    const published = await t.services.traces.publishPendingRevision(id, as(owner));
    expect(published.trace.revision).toBe(2);
    expect(published.trace.pendingRevision).toBeNull();
    expect(published.trace.status).toBe("published");
    expect(published.trace.title).toBe("Pending title");
    expect(published.trace.toolCallCount).toBe(4);
    expect(published.trace.publishedAt?.toISOString()).toBe(liveBefore.publishedAt?.toISOString());
    expect(await chunkText(id)).toContain("quokka");
    const revs = await revisions(id);
    expect(revs.map((r) => [r.revision, r.supersededAt !== null])).toEqual([
      [1, true],
      [2, false],
    ]);
    expect(t.blobs.keys()).toEqual([await revisionBlobKey(t, id, 2)]);
    await expect(t.services.traces.publishPendingRevision(id, as(owner))).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(t.services.traces.getPendingContent(id, as(owner))).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("invalidates exports only when the pending revision is published", async () => {
    const owner = await createUser(t, "jmarlow");
    const first = await uploadTrace(t, owner.id, makeTrace({ agent: "traces-code" }), {
      key: "tc",
      agent: "traces-code",
      publish: true,
    });
    const e = await t.services.exports.createExport(as(owner), {
      filter: { agent: ["traces-code"] },
      format: "canonical",
      includeReasoning: true,
      replacements: "placeholders",
    });
    await t.drain();
    expect((await t.services.exports.getExportJob(e.id, null)).status).toBe("ready");

    await uploadTrace(t, owner.id, makeTrace({ agent: "traces-code", reply: "turn two" }), {
      key: "tc",
      agent: "traces-code",
    });
    expect((await traceRow(first.traceId)).pendingRevision).toBe(2);
    expect((await t.services.exports.getExportJob(e.id, null)).status).toBe("ready");

    await t.services.traces.publishPendingRevision(first.traceId, as(owner));
    expect((await t.services.exports.getExportJob(e.id, null)).status).toBe("expired");
  });

  it("replaces an earlier pending upload and purges its blob", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ reply: "v1" }), {
      key: "s",
      publish: true,
    });
    await uploadTrace(t, owner.id, makeTrace({ reply: "v2" }), { key: "s" });
    await uploadTrace(t, owner.id, makeTrace({ reply: "v3 newest" }), { key: "s" });
    const row = await traceRow(id);
    expect(row.revision).toBe(1);
    expect(row.pendingRevision).toBe(3);
    const revs = await revisions(id);
    expect(
      revs.map((r) => [r.revision, r.supersededAt !== null, r.blobDeletedAt !== null]),
    ).toEqual([
      [1, false, false],
      [2, true, true],
      [3, false, false],
    ]);
    expect(t.blobs.keys().sort()).toEqual(
      [await revisionBlobKey(t, id, 1), await revisionBlobKey(t, id, 3)].sort(),
    );
    const pending = await t.services.traces.getPendingContent(id, as(owner));
    expect(JSON.stringify(pending.content)).toContain("v3 newest");
  });

  it("discards a pending revision without touching the live one", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ reply: "live" }), {
      key: "s",
      publish: true,
    });
    await uploadTrace(t, owner.id, makeTrace({ reply: "unwanted" }), { key: "s" });
    const before = await traceRow(id);
    const v = await t.services.traces.discardPendingRevision(id, as(owner));
    expect(v.trace.pendingRevision).toBeNull();
    expect(v.trace.revision).toBe(1);
    expect(v.trace.contentSha256).toBe(before.contentSha256);
    expect(t.blobs.keys()).toEqual([await revisionBlobKey(t, id, 1)]);
    const revs = await revisions(id);
    expect(revs.find((r) => r.revision === 2)?.supersededAt).not.toBeNull();
    // Idempotent.
    expect((await t.services.traces.discardPendingRevision(id, as(owner))).trace.revision).toBe(1);
    // The next upload is numbered above the discarded one.
    await uploadTrace(t, owner.id, makeTrace({ reply: "again" }), { key: "s" });
    expect((await traceRow(id)).pendingRevision).toBe(3);
  });

  it("refuses to publish or discard while a newer upload is processing", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace(), {
      key: "s",
      publish: true,
    });
    await uploadTrace(t, owner.id, makeTrace({ reply: "pending" }), { key: "s" });
    const { body, sha256 } = gzipTrace(makeTrace({ reply: "in flight" }));
    const res = await t.services.uploads.createUpload(owner.id, {
      agent: "claude-code",
      sourceKeyHash: sourceKey("s"),
      sizeBytes: body.length,
      sha256,
      publish: false,
    });
    await t.blobs.put(blobKeys.incoming(res.uploadId), body);
    await t.services.uploads.completeUpload(owner.id, res.uploadId); // queued, not drained
    await expect(t.services.traces.publishPendingRevision(id, as(owner))).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(t.services.traces.discardPendingRevision(id, as(owner))).rejects.toMatchObject({
      code: "conflict",
    });
    await t.drain();
    expect((await traceRow(id)).pendingRevision).toBe(3);
  });

  it("keeps today's behavior for drafts and for publish: true", async () => {
    const owner = await createUser(t, "jmarlow");
    const draft = await uploadTrace(t, owner.id, makeTrace({ reply: "d1" }), { key: "d" });
    await uploadTrace(t, owner.id, makeTrace({ reply: "d2" }), { key: "d" });
    const d = await traceRow(draft.traceId);
    expect([d.status, d.revision, d.pendingRevision]).toEqual(["draft", 2, null]);

    const pub = await uploadTrace(t, owner.id, makeTrace({ reply: "p1" }), {
      key: "p",
      publish: true,
    });
    await uploadTrace(t, owner.id, makeTrace({ reply: "p2 pending" }), { key: "p" });
    // publish: true goes live immediately and drops the pending revision.
    await uploadTrace(t, owner.id, makeTrace({ reply: "p3 live" }), { key: "p", publish: true });
    const p = await traceRow(pub.traceId);
    expect([p.status, p.revision, p.pendingRevision]).toEqual(["published", 3, null]);
    expect(JSON.stringify(await t.services.traces.getContent(pub.traceId, null))).toContain(
      "p3 live",
    );
    expect(t.blobs.keys().filter((k) => k.includes(pub.traceId))).toEqual([
      await revisionBlobKey(t, pub.traceId, 3),
    ]);
  });

  it("keeps a pending revision through unpublish and can apply it to the draft", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ reply: "v1" }), {
      key: "s",
      publish: true,
    });
    await uploadTrace(t, owner.id, makeTrace({ reply: "v2" }), { key: "s" });
    await t.services.traces.unpublish(id, as(owner));
    const v = await t.services.traces.publishPendingRevision(id, as(owner));
    expect([v.trace.status, v.trace.revision, v.trace.pendingRevision]).toEqual(["draft", 2, null]);
  });

  it("re-estimates costs without clobbering a pending revision", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ reply: "v1" }), {
      key: "s",
      publish: true,
    });
    await uploadTrace(t, owner.id, makeTrace({ reply: "v2" }), { key: "s" });
    // Force a rewrite: stale pricing version and a wrong estimate in the stored live blob.
    const live = await t.services.traces.getContent(id, null);
    const stale = { ...live, usage: { ...live.usage, estimated_cost_usd: 999 } };
    await t.blobs.put(await revisionBlobKey(t, id, 1), gzipTrace(stale).body);
    await t.pg.query("update traces set pricing_version = 'old' where id = $1", [id]);
    const r = await t.services.pricing.recomputeStale();
    expect(r.rewritten).toBe(1);
    const row = await traceRow(id);
    expect([row.revision, row.pendingRevision]).toEqual([3, 2]);
    const revs = await revisions(id);
    expect(revs.map((x) => [x.revision, x.supersededAt !== null])).toEqual([
      [1, true],
      [2, false],
      [3, false],
    ]);
    const pending = await t.services.traces.getPendingContent(id, as(owner));
    expect(JSON.stringify(pending.content)).toContain("v2");
  });
});

describe("titles", () => {
  it("refreshes a derived title on every upload, pending ones included", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ title: "First" }), {
      key: "s",
    });
    expect((await traceRow(id)).titleSource).toBe("derived");
    await uploadTrace(t, owner.id, makeTrace({ title: "Second" }), { key: "s" });
    expect((await traceRow(id)).title).toBe("Second");

    await t.services.traces.publish(id, as(owner), { acceptCc0: true });
    await uploadTrace(t, owner.id, makeTrace({ title: "Third" }), { key: "s" });
    expect((await traceRow(id)).title).toBe("Second");
    expect((await t.services.traces.getPendingContent(id, as(owner))).content.title).toBe("Third");
    const v = await t.services.traces.publishPendingRevision(id, as(owner));
    expect(v.trace.title).toBe("Third");
  });

  it("keeps an owner-set title on later uploads (live and pending)", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ title: "Derived" }), {
      key: "s",
    });
    const edited = await t.services.traces.update(id, as(owner), { title: "My title" });
    expect(edited.trace.titleSource).toBe("user");
    await uploadTrace(t, owner.id, makeTrace({ title: "Upload title" }), { key: "s" });
    expect((await traceRow(id)).title).toBe("My title");
    expect((await t.services.traces.getContent(id, as(owner))).title).toBe("My title");

    await t.services.traces.publish(id, as(owner), { acceptCc0: true });
    await uploadTrace(t, owner.id, makeTrace({ title: "Another upload title" }), { key: "s" });
    expect((await t.services.traces.getPendingContent(id, as(owner))).content.title).toBe(
      "My title",
    );
  });

  it("does not pin the title when an edit leaves it unchanged", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ title: "Derived" }), {
      key: "s",
    });
    await t.services.traces.update(id, as(owner), { title: "Derived", tags: ["go"] });
    expect((await traceRow(id)).titleSource).toBe("derived");
  });

  it("applies an owner title edit to the pending revision too", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ title: "A" }), {
      key: "s",
      publish: true,
    });
    await uploadTrace(t, owner.id, makeTrace({ title: "B" }), { key: "s" });
    const v = await t.services.traces.update(id, as(owner), { title: "Mine" });
    expect(v.trace.revision).toBe(3);
    expect(v.trace.pendingRevision).toBe(4);
    expect((await t.services.traces.getPendingContent(id, as(owner))).content.title).toBe("Mine");
    expect(t.blobs.keys().sort()).toEqual(
      [await revisionBlobKey(t, id, 3), await revisionBlobKey(t, id, 4)].sort(),
    );
  });
});

describe("manual redactions across uploads", () => {
  it("are sealed at rest and re-applied to later uploads", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(
      t,
      owner.id,
      makeTrace({ prompt: "Ask Jane Doe about the zebra migration" }),
      { key: "s" },
    );
    await t.services.traces.update(id, as(owner), { redactStrings: ["Jane Doe", "Jane Doe"] });

    const [row] = await t.db
      .select()
      .from(schema.traceManualRedactions)
      .where(eq(schema.traceManualRedactions.traceId, id));
    expect(row?.secret).toMatch(/^sb1:/);
    expect(row?.secret).not.toContain("Jane");
    const raw = await t.pg.query("select * from trace_manual_redactions");
    expect(JSON.stringify(raw.rows)).not.toContain("Jane");
    expect(JSON.parse(t.ctx.config.secretBox!.open(row!.secret))).toEqual(["Jane Doe"]);

    // The next upload still contains the name; processing redacts it before storing.
    await uploadTrace(
      t,
      owner.id,
      makeTrace({ prompt: "Ask Jane Doe about the zebra migration", reply: "turn two" }),
      { key: "s" },
    );
    const content = await t.services.traces.getContent(id, as(owner));
    expect(JSON.stringify(content)).not.toContain("Jane Doe");
    expect(JSON.stringify(content)).toContain("turn two");
    expect(content.redaction?.counts.manual).toBeGreaterThan(0);
    expect(await chunkText(id)).not.toContain("Jane");

    // More strings merge into the same set.
    await t.services.traces.update(id, as(owner), { redactStrings: ["zebra"] });
    const [merged] = await t.db
      .select()
      .from(schema.traceManualRedactions)
      .where(eq(schema.traceManualRedactions.traceId, id));
    expect(JSON.parse(t.ctx.config.secretBox!.open(merged!.secret))).toEqual(["Jane Doe", "zebra"]);
  });

  it("are applied to pending uploads and to an existing pending revision", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(
      t,
      owner.id,
      makeTrace({ prompt: "Ask Max Roe about the build" }),
      { key: "s", publish: true },
    );
    // A pending revision exists before the owner redacts.
    await uploadTrace(
      t,
      owner.id,
      makeTrace({ prompt: "Ask Max Roe about the build", reply: "secret-token-123 leaked" }),
      { key: "s" },
    );
    const v = await t.services.traces.update(id, as(owner), {
      redactStrings: ["Max Roe", "secret-token-123"],
    });
    expect(v.trace.pendingRevision).toBe(4);
    const pending = await t.services.traces.getPendingContent(id, as(owner));
    expect(JSON.stringify(pending.content)).not.toContain("Max Roe");
    expect(JSON.stringify(pending.content)).not.toContain("secret-token-123");
    expect(JSON.stringify(await t.services.traces.getContent(id, null))).not.toContain("Max Roe");
    // Old live and pending blobs are deleted immediately.
    expect(t.blobs.keys().sort()).toEqual(
      [await revisionBlobKey(t, id, 3), await revisionBlobKey(t, id, 4)].sort(),
    );
    const revs = await revisions(id);
    expect(revs.filter((r) => r.blobDeletedAt === null).map((r) => r.revision)).toEqual([3, 4]);

    // A later pending upload gets them too.
    await uploadTrace(
      t,
      owner.id,
      makeTrace({ prompt: "Ask Max Roe about the build", reply: "secret-token-123 again" }),
      { key: "s" },
    );
    const next = await t.services.traces.getPendingContent(id, as(owner));
    expect(next.revision).toBe(5);
    expect(JSON.stringify(next.content)).not.toContain("Max Roe");
    expect(JSON.stringify(next.content)).not.toContain("secret-token-123");
  });

  it("without a secret box: applied now, not remembered, never stored in plaintext", async () => {
    t.ctx.config.secretBox = null;
    const lines: string[] = [];
    // Services read ctx.logger at call time for this warning.
    t.ctx.logger = pino({ level: "warn" }, { write: (line: string) => void lines.push(line) });
    const services = t.services;
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(
      t,
      owner.id,
      makeTrace({ prompt: "Ask Jane Doe about it" }),
      { key: "s" },
    );
    await services.traces.update(id, as(owner), { redactStrings: ["Jane Doe"] });
    expect(JSON.stringify(await services.traces.getContent(id, as(owner)))).not.toContain(
      "Jane Doe",
    );
    expect(await t.db.select().from(schema.traceManualRedactions)).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("SECRETS_ENCRYPTION_KEY");
    expect(lines.join("")).not.toContain("Jane");
  });

  it("refuses an upload when stored redactions can't be opened", async () => {
    const owner = await createUser(t, "jmarlow");
    const { traceId: id } = await uploadTrace(
      t,
      owner.id,
      makeTrace({ prompt: "Ask Jane Doe about it", reply: "v1" }),
      { key: "s", publish: true },
    );
    await t.services.traces.update(id, as(owner), { redactStrings: ["Jane Doe"] });
    t.ctx.config.secretBox = null;
    const r = await uploadTrace(
      t,
      owner.id,
      makeTrace({ prompt: "Ask Jane Doe about it", reply: "v2" }),
      { key: "s", publish: true },
    );
    const [up] = await t.db.select().from(schema.uploads).where(eq(schema.uploads.id, r.uploadId));
    expect(up?.status).toBe("failed");
    expect(up?.error).toContain("manual redactions");
    const row = await traceRow(id);
    expect(row.revision).toBe(2); // the manual-redaction revision stays live
    expect(row.lastError).toContain("manual redactions");
    expect(JSON.stringify(await t.services.traces.getContent(id, null))).not.toContain("Jane");
  });
});

describe("Traces Code", () => {
  it("parses the traces-code client header separately from the CLI's", () => {
    expect(parseClientHeader("traces-code/0.1.0")).toEqual({
      clientVersion: "traces-code/0.1.0",
      redactorVersion: null,
    });
    expect(parseClientHeader("traces-code/1.2.3-beta.1")).toEqual({
      clientVersion: "traces-code/1.2.3-beta.1",
      redactorVersion: null,
    });
    expect(parseClientHeader("cli/0.2.0 redact/0.1.0")).toEqual({
      clientVersion: "cli/0.2.0",
      redactorVersion: "redact@0.1.0",
    });
    expect(parseClientHeader("curl/8.0")).toEqual({ clientVersion: null, redactorVersion: null });
  });

  it("sessions are uploaded by the CLI, through the CLI's upload bucket", async () => {
    const owner = await createUser(t, "jmarlow");
    const { body, sha256 } = gzipTrace(makeTrace({ agent: "traces-code" }));
    const res = await t.services.uploads.createUpload(
      owner.id,
      {
        agent: "traces-code",
        sourceKeyHash: sourceKey("traces-code:s1"),
        sizeBytes: body.length,
        sha256,
        publish: false,
      },
      parseClientHeader("cli/0.3.0 redact/0.3.2"),
    );
    const [up] = await t.db
      .select()
      .from(schema.uploads)
      .where(eq(schema.uploads.id, res.uploadId));
    expect(up?.clientVersion).toBe("cli/0.3.0");
    const buckets = await t.db.select().from(schema.rateLimits);
    expect(buckets.map((b) => b.key)).toEqual([`upload:${owner.id}`]);
    expect(buckets[0]!.tokens).toBeCloseTo(RATE_LIMITS.upload.capacity - 1);
  });
});

describe("stored content and large traces (W1)", () => {
  async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  it("opens the stored blob without parsing it, with visibility rules applied", async () => {
    const owner = await createUser(t, "owner");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ reply: "live answer" }), {
      key: "sess",
      publish: true,
    });
    await uploadTrace(t, owner.id, makeTrace({ reply: "pending answer" }), { key: "sess" });
    const row = await traceRow(id);

    const live = await t.services.traces.openContent(id, null);
    expect(live.revision).toBe(row.revision);
    const blob = await live.open();
    const gz = await readAll(blob.stream);
    expect(gz.length).toBe(blob.compressedBytes);
    expect(gz.length).toBe(row.compressedBytes);
    expect(blob.maxDecompressedBytes).toBe(row.sizeBytes + 1);
    expect(gunzipSync(gz).toString("utf8")).toContain("live answer");

    const pending = await t.services.traces.openPendingContent(id, as(owner));
    expect(pending.revision).toBe(row.pendingRevision);
    const p = await pending.open();
    expect(gunzipSync(await readAll(p.stream)).toString("utf8")).toContain("pending answer");
    await expect(t.services.traces.openPendingContent(id, null)).rejects.toMatchObject({
      code: "unauthorized",
    });

    await t.services.traces.unpublish(id, as(owner));
    await expect(t.services.traces.openContent(id, null)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("refuses to convert a download above maxSyncParseBytes, but serves the stored file", async () => {
    const owner = await createUser(t, "owner");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace(), { publish: true });
    t.ctx.config.limits.maxSyncParseBytes = 10;
    await expect(t.services.traces.download(id, null, "openai-chat")).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "too_large", maxSyncParseBytes: 10 },
    });
    const stored = await t.services.traces.download(id, null, "canonical", {
      replacements: "placeholders",
    });
    expect(stored.filename).toBe(`${id}.json.gz`);

    // Under the limit the conversion runs, after the caller's hook.
    t.ctx.config.limits.maxSyncParseBytes = 1024 * 1024 * 1024;
    let hooks = 0;
    const beforeConvert = async () => {
      hooks++;
    };
    await t.services.traces.download(id, null, "openai-chat", { beforeConvert });
    expect(hooks).toBe(1);
    // Cached now: the hook doesn't run again.
    await t.services.traces.download(id, null, "openai-chat", { beforeConvert });
    expect(hooks).toBe(1);
  });

  /** Holds every put of a converted download until released, counting puts and overlaps. */
  function holdConversionPuts() {
    const original = t.blobs.put.bind(t.blobs);
    const state = { puts: [] as string[], active: 0, maxActive: 0, release: () => {} };
    let open = () => {};
    let gate = new Promise<void>((r) => {
      open = r;
    });
    state.release = () => {
      open();
      gate = new Promise<void>((r) => {
        open = r;
      });
    };
    t.blobs.put = async (key, body, opts) => {
      if (!key.includes(".openai-chat")) return original(key, body, opts);
      state.puts.push(key);
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      try {
        await gate;
        return await original(key, body, opts);
      } finally {
        state.active--;
      }
    };
    return state;
  }

  async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(cond()).toBe(true);
  }

  it("runs one conversion for concurrent downloads of the same variant", async () => {
    const owner = await createUser(t, "owner");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace(), { publish: true });
    const held = holdConversionPuts();
    let hooks = 0;
    const beforeConvert = async () => {
      hooks++;
    };
    const downloads = Array.from({ length: 8 }, () =>
      t.services.traces.download(id, null, "openai-chat", { beforeConvert }),
    );
    await until(() => held.puts.length === 1);
    // Every request has joined the one conversion; none starts its own.
    await new Promise((r) => setTimeout(r, 20));
    expect(held.puts).toHaveLength(1);
    held.release();
    const links = await Promise.all(downloads);

    expect(held.puts).toHaveLength(1);
    expect(hooks).toBe(1);
    const row = await traceRow(id);
    const key = blobKeys.traceConverted(id, row.revision, "openai-chat-surrogates");
    expect(held.puts[0]).toBe(key);
    expect(new Set(links.map((l) => l.url)).size).toBe(1);
    const bytes = await t.blobs.getBytes(key);
    expect(JSON.parse(gunzipSync(bytes).toString("utf8"))).toBeTruthy();
    expect(row.downloadCount).toBe(8);

    // A later miss of another variant converts again; a hit doesn't.
    const other = t.services.traces.download(id, null, "openai-chat", { includeReasoning: false });
    await until(() => held.puts.length === 2);
    held.release();
    await other;
    await t.services.traces.download(id, null, "openai-chat");
    expect(held.puts).toHaveLength(2);
  });

  it("runs conversions of different traces one at a time", async () => {
    const owner = await createUser(t, "owner");
    const a = (
      await uploadTrace(t, owner.id, makeTrace({ reply: "a" }), { key: "a", publish: true })
    ).traceId;
    const b = (
      await uploadTrace(t, owner.id, makeTrace({ reply: "b" }), { key: "b", publish: true })
    ).traceId;
    const held = holdConversionPuts();
    const da = t.services.traces.download(a, null, "openai-chat");
    await until(() => held.puts.length === 1);
    let bStarted = false;
    const db = t.services.traces.download(b, null, "openai-chat", {
      beforeConvert: async () => {
        bStarted = true;
      },
    });
    // b's conversion is due to start, but waits for a's to finish.
    await until(() => bStarted);
    await new Promise((r) => setTimeout(r, 50));
    expect(held.puts).toHaveLength(1);
    held.release();
    await da;
    await until(() => held.puts.length === 2);
    held.release();
    await db;
    expect(held.maxActive).toBe(1);
    expect(held.puts[1]).toContain(`traces/${b}/`);
  });

  it("still applies edits and pending publishes above maxSyncParseBytes, one at a time", async () => {
    const owner = await createUser(t, "owner");
    const a = (await uploadTrace(t, owner.id, makeTrace({ reply: "alpha secret" }), { key: "a" }))
      .traceId;
    const b = (await uploadTrace(t, owner.id, makeTrace({ reply: "beta secret" }), { key: "b" }))
      .traceId;
    t.ctx.config.limits.maxSyncParseBytes = 1;
    const [ra, rb] = await Promise.all([
      t.services.traces.update(a, as(owner), { redactStrings: ["alpha secret"] }),
      t.services.traces.update(b, as(owner), { title: "Renamed" }),
    ]);
    expect(ra.trace.revision).toBe(2);
    expect(rb.trace.title).toBe("Renamed");
    expect(JSON.stringify(await t.services.traces.getContent(a, as(owner)))).not.toContain(
      "alpha secret",
    );

    await uploadTrace(t, owner.id, makeTrace({ reply: "newer" }), { key: "b", publish: true });
    await t.services.traces.publish(b, as(owner), { acceptCc0: true });
    await uploadTrace(t, owner.id, makeTrace({ reply: "pending one" }), { key: "b" });
    const published = await t.services.traces.publishPendingRevision(b, as(owner));
    expect(published.trace.pendingRevision).toBeNull();
    expect(JSON.stringify(await t.services.traces.getContent(b, null))).toContain("pending one");
  });

  it("rate-limits canonical rewrites per user and not tag edits", async () => {
    const limits = RATE_LIMITS as { traceRewrite: BucketSpec | null };
    const before = limits.traceRewrite;
    limits.traceRewrite = { capacity: 1, refillPerSec: 1 / 3600 };
    try {
      const owner = await createUser(t, "owner");
      const { traceId: id } = await uploadTrace(t, owner.id, makeTrace());
      await t.services.traces.update(id, as(owner), { title: "First" });
      // Tag and description edits don't rewrite the canonical and aren't limited.
      await t.services.traces.update(id, as(owner), { tags: ["x"] });
      await expect(
        t.services.traces.update(id, as(owner), { title: "Second" }),
      ).rejects.toMatchObject({ code: "rate_limited" });
      const keys = (await t.db.select().from(schema.rateLimits)).map((r) => r.key);
      expect(keys).toContain(`trace-rewrite:${owner.id}`);
    } finally {
      limits.traceRewrite = before;
    }
  });

  it("limits canonical rewrites to the owner's 60 an hour per user", async () => {
    // docs/plans/PRODUCTION_READINESS_PLAN.md § Owner values.
    expect(RATE_LIMITS.traceRewrite).toEqual({ capacity: 60, refillPerSec: 60 / 3600 });
    const owner = await createUser(t, "owner");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace());
    await t.services.traces.update(id, as(owner), { title: "One" });
    const key = `trace-rewrite:${owner.id}`;
    const bucket = () =>
      t.db.select().from(schema.rateLimits).where(eq(schema.rateLimits.key, key));
    expect((await bucket())[0]!.tokens).toBeCloseTo(59);
    // Spend the rest of the burst without running 59 more rewrites.
    await t.db.update(schema.rateLimits).set({ tokens: 0 }).where(eq(schema.rateLimits.key, key));
    const limited = await t.services.traces.update(id, as(owner), { title: "Two" }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(limited).toMatchObject({ code: "rate_limited" });
    const retryAfterMs = (limited as { details: { retryAfterMs: number } }).details.retryAfterMs;
    expect(retryAfterMs).toBeGreaterThanOrEqual(60_000);
    expect(retryAfterMs).toBeLessThanOrEqual(60_001);
    // One token refills a minute later.
    t.clock.advance(60_000);
    await t.services.traces.update(id, as(owner), { title: "Two" });
  });
});
