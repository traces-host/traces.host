import { and, eq } from "drizzle-orm";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseClientHeader, RATE_LIMITS, schema, toTraceDetail } from "../src/index.js";
import { blobKeys } from "../src/storage/blob-store.js";
import {
  createTestContext,
  createUser,
  gzipTrace,
  makeTrace,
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
      [blobKeys.traceRevision(id, 1), blobKeys.traceRevision(id, 2)].sort(),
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
    expect(t.blobs.keys()).toEqual([blobKeys.traceRevision(id, 2)]);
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
      [blobKeys.traceRevision(id, 1), blobKeys.traceRevision(id, 3)].sort(),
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
    expect(t.blobs.keys()).toEqual([blobKeys.traceRevision(id, 1)]);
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
      blobKeys.traceRevision(pub.traceId, 3),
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
    await t.blobs.put(blobKeys.traceRevision(id, 1), gzipTrace(stale).body);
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
      [blobKeys.traceRevision(id, 3), blobKeys.traceRevision(id, 4)].sort(),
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
      [blobKeys.traceRevision(id, 3), blobKeys.traceRevision(id, 4)].sort(),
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

describe("Traces Code uploads", () => {
  it("parses the traces-code client header separately from the CLI's", () => {
    expect(parseClientHeader("traces-code/0.1.0 redact/0.3.2")).toEqual({
      clientVersion: "traces-code/0.1.0",
      redactorVersion: "redact@0.3.2",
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

  it("stores the client version and uses a separate upload bucket", async () => {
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
      parseClientHeader("traces-code/0.1.0 redact/0.3.2"),
    );
    const [up] = await t.db
      .select()
      .from(schema.uploads)
      .where(eq(schema.uploads.id, res.uploadId));
    expect(up?.clientVersion).toBe("traces-code/0.1.0");
    const buckets = await t.db.select().from(schema.rateLimits);
    expect(buckets.map((b) => b.key)).toEqual([`upload-agent:${owner.id}`]);
    expect(buckets[0]!.tokens).toBeCloseTo(RATE_LIMITS.uploadAgent.capacity - 1);
  });

  it("agent uploads don't drain the CLI bucket (and vice versa)", async () => {
    const owner = await createUser(t, "jmarlow");
    const bucket = async (key: string) =>
      (
        await t.db
          .select()
          .from(schema.rateLimits)
          .where(and(eq(schema.rateLimits.key, key)))
      )[0]?.tokens;
    // Empty the CLI bucket.
    await t.services.rateLimit.consume(
      `upload:${owner.id}`,
      RATE_LIMITS.upload.capacity,
      RATE_LIMITS.upload,
    );
    const create = (agent: "claude-code" | "traces-code", n: number) => {
      const { body, sha256 } = gzipTrace(makeTrace({ agent }));
      return t.services.uploads.createUpload(owner.id, {
        agent,
        sourceKeyHash: sourceKey(`${agent}:${n}`),
        sizeBytes: body.length,
        sha256,
        publish: false,
      });
    };
    await expect(create("claude-code", 1)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(create("traces-code", 1)).resolves.toMatchObject({ isUpdate: false });
    expect(await bucket(`upload-agent:${owner.id}`)).toBeCloseTo(
      RATE_LIMITS.uploadAgent.capacity - 1,
    );

    // Exhausting the agent bucket leaves the CLI's refilled bucket alone.
    t.clock.advance(3600_000);
    await t.services.rateLimit.consume(
      `upload-agent:${owner.id}`,
      RATE_LIMITS.uploadAgent.capacity,
      RATE_LIMITS.uploadAgent,
    );
    await expect(create("traces-code", 2)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(create("claude-code", 2)).resolves.toMatchObject({ isUpdate: false });
  });
});
