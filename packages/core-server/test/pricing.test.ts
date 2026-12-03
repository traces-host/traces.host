import type { Trace } from "@traces-host/format";
import { costOf, PRICING_VERSION, resolveModelPrice } from "@traces-host/pricing";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { schema, toTraceDetail } from "../src/index.js";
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
import { encodeJsonGz, sha256Hex } from "../src/util/gzip.js";

let t: TestContext;
beforeEach(async () => {
  t = await createTestContext();
});
afterEach(async () => {
  await t.close();
});

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Expected estimate for makeTrace()'s single assistant message, from the bundled price list. */
function expectedEstimate(model: string, input: number, output: number): number {
  const r = resolveModelPrice(model);
  if (!r) throw new Error(`no price for ${model}`);
  return round6(
    costOf(
      {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: null,
      },
      r.price,
    ),
  );
}

async function row(traceId: string) {
  const [r] = await t.db.select().from(schema.traces).where(eq(schema.traces.id, traceId));
  return r!;
}

/** Overwrites the stored blob of the current revision (simulates an older estimate). */
async function rewriteStoredBlob(traceId: string, edit: (tr: Trace) => Trace) {
  const r = await row(traceId);
  const owner = { userId: r.userId, role: "user" as const };
  const current = await t.services.traces.getContent(traceId, owner);
  const { gz, sha256, jsonBytes } = await encodeJsonGz(edit(current));
  await t.blobs.put(r.blobKey!, gz);
  await t.db
    .update(schema.traces)
    .set({ contentSha256: sha256, sizeBytes: jsonBytes, compressedBytes: gz.length })
    .where(eq(schema.traces.id, traceId));
}

describe("cost estimates during processing", () => {
  it("stores the estimate in the blob, the columns and the API detail", async () => {
    const u = await createUser(t, "jmarlow");
    const trace = makeTrace({
      model: "claude-sonnet-4-5",
      tokens: { input: 10_000, output: 2_000 },
    });
    const r = await uploadTrace(t, u.id, trace);
    const expected = expectedEstimate("claude-sonnet-4-5", 10_000, 2_000);
    expect(expected).toBeGreaterThan(0);

    const tr = await row(r.traceId);
    expect(tr.estimatedCostUsd).toBe(expected);
    expect(tr.costUsd).toBeNull();
    expect(tr.costUnpricedModels).toEqual([]);
    expect(tr.pricingVersion).toBe(PRICING_VERSION);

    const viewer = { userId: u.id, role: "user" as const };
    const content = await t.services.traces.getContent(r.traceId, viewer);
    expect(content.usage.estimated_cost_usd).toBe(expected);
    const assistant = content.messages.find((m) => m.role === "assistant");
    expect(assistant?.role === "assistant" && assistant.usage?.estimated_cost_usd).toBe(expected);

    const detail = toTraceDetail(await t.services.traces.get(r.traceId, viewer));
    expect(detail.estimatedCostUsd).toBe(expected);
    expect(detail.costUnpricedModels).toEqual([]);
  });

  it("records unpriced models and leaves the estimate null when nothing could be priced", async () => {
    const u = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, u.id, makeTrace({ model: "acme-internal-model-zz9" }));
    const tr = await row(r.traceId);
    expect(tr.estimatedCostUsd).toBeNull();
    expect(tr.costUnpricedModels).toEqual(["acme-internal-model-zz9"]);
    expect(tr.pricingVersion).toBe(PRICING_VERSION);
  });

  it("accepts uploads from CLIs that predate estimated_cost_usd and keeps reported costs", async () => {
    const u = await createUser(t, "jmarlow");
    type LooseUsage = Record<string, unknown>;
    const old = JSON.parse(JSON.stringify(makeTrace({ model: "gpt-5" }))) as {
      usage: LooseUsage;
      messages: { usage?: LooseUsage | null }[];
    };
    delete old.usage.estimated_cost_usd;
    for (const m of old.messages) {
      if (!m.usage) continue;
      delete m.usage.estimated_cost_usd;
      m.usage.cost_usd = 0.5;
    }
    old.usage.cost_usd = 0.5;
    const r = await uploadTrace(t, u.id, old);
    const tr = await row(r.traceId);
    expect(tr.status).toBe("draft");
    expect(tr.costUsd).toBe(0.5);
    expect(tr.estimatedCostUsd).toBe(expectedEstimate("gpt-5", 1000, 200));
  });

  it("re-estimates when the owner edits a trace into a new revision", async () => {
    const u = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, u.id, makeTrace({ model: "claude-sonnet-4-5" }));
    await t.db
      .update(schema.traces)
      .set({ pricingVersion: "old", estimatedCostUsd: 123 })
      .where(eq(schema.traces.id, r.traceId));
    const viewer = { userId: u.id, role: "user" as const };
    await t.services.traces.update(r.traceId, viewer, { title: "Renamed" });
    const tr = await row(r.traceId);
    expect(tr.revision).toBe(2);
    expect(tr.pricingVersion).toBe(PRICING_VERSION);
    expect(tr.estimatedCostUsd).toBe(expectedEstimate("claude-sonnet-4-5", 1000, 200));
  });
});

describe("pricing.recomputeStale", () => {
  it("only stamps the version when the stored estimate is already current", async () => {
    const u = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, u.id, makeTrace());
    await t.db
      .update(schema.traces)
      .set({ pricingVersion: "2020-01-01.deadbeef+r1" })
      .where(eq(schema.traces.id, r.traceId));

    const res = await t.services.pricing.recomputeStale();
    expect(res).toMatchObject({
      scanned: 1,
      stamped: 1,
      rewritten: 0,
      failed: 0,
      nextCursor: null,
    });
    const tr = await row(r.traceId);
    expect(tr.revision).toBe(1);
    expect(tr.pricingVersion).toBe(PRICING_VERSION);

    expect((await t.services.pricing.recomputeStale()).scanned).toBe(0);
  });

  it("writes a pricing revision when the stored estimate is outdated", async () => {
    const u = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, u.id, makeTrace({ model: "claude-sonnet-4-5" }), {
      publish: true,
    });
    const before = await row(r.traceId);
    // A trace processed before estimates existed: no estimate anywhere, no pricing version.
    await rewriteStoredBlob(r.traceId, (tr) => ({
      ...tr,
      usage: { ...tr.usage, estimated_cost_usd: null },
      messages: tr.messages.map((m) =>
        m.role === "assistant" && m.usage
          ? { ...m, usage: { ...m.usage, estimated_cost_usd: null } }
          : m,
      ),
    }));
    await t.db
      .update(schema.traces)
      .set({ pricingVersion: null, estimatedCostUsd: null })
      .where(eq(schema.traces.id, r.traceId));

    const res = await t.services.pricing.recomputeStale();
    expect(res).toMatchObject({ scanned: 1, rewritten: 1, stamped: 0 });

    const tr = await row(r.traceId);
    const expected = expectedEstimate("claude-sonnet-4-5", 1000, 200);
    expect(tr.revision).toBe(2);
    expect(tr.status).toBe("published");
    expect(tr.estimatedCostUsd).toBe(expected);
    expect(tr.pricingVersion).toBe(PRICING_VERSION);
    expect(tr.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(tr.publishedAt?.getTime()).toBe(before.publishedAt?.getTime());

    const content = await t.services.traces.getContent(r.traceId, null);
    expect(content.usage.estimated_cost_usd).toBe(expected);
    expect(sha256Hex(JSON.stringify(content))).toBe(tr.contentSha256);

    const revisions = await t.db
      .select()
      .from(schema.traceRevisions)
      .where(eq(schema.traceRevisions.traceId, r.traceId));
    const rev2 = revisions.find((x) => x.revision === 2)!;
    expect(rev2.source).toBe("pricing");
    // Distinct from the deterministic key an upload/edit of revision 2 would use.
    expect(rev2.blobKey).toMatch(
      new RegExp(`^traces/${r.traceId}/r2-pricing-[0-9a-f]{8}\\.json\\.gz$`),
    );
    expect(tr.blobKey).toBe(rev2.blobKey);
    expect(rev2.supersededAt).toBeNull();
    expect(revisions.find((x) => x.revision === 1)?.supersededAt).not.toBeNull();
  });

  it("leaves traces with an upload in processing to that upload", async () => {
    const u = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, u.id, makeTrace({ model: "claude-sonnet-4-5" }), {
      key: "same-session",
    });
    await rewriteStoredBlob(r.traceId, (tr) => ({
      ...tr,
      usage: { ...tr.usage, estimated_cost_usd: 42 },
    }));
    await t.db
      .update(schema.traces)
      .set({ pricingVersion: null })
      .where(eq(schema.traces.id, r.traceId));

    // A re-upload of the same session: completed (status processing) but not yet processed.
    const again = makeTrace({ model: "claude-sonnet-4-5", tokens: { input: 5_000, output: 500 } });
    const { body, sha256 } = gzipTrace(again);
    const up = await t.services.uploads.createUpload(u.id, {
      agent: "claude-code",
      sourceKeyHash: sourceKey("same-session"),
      sizeBytes: body.length,
      sha256,
      publish: false,
    });
    expect(up.traceId).toBe(r.traceId);
    await t.blobs.put(blobKeys.incoming(up.uploadId), body);
    await t.services.uploads.completeUpload(u.id, up.uploadId);

    const res = await t.services.pricing.recomputeStale();
    expect(res).toMatchObject({ scanned: 1, skipped: 1, rewritten: 0 });
    expect((await row(r.traceId)).revision).toBe(1);

    await t.drain();
    const tr = await row(r.traceId);
    expect(tr.revision).toBe(2);
    expect(tr.pricingVersion).toBe(PRICING_VERSION);
    expect(tr.estimatedCostUsd).toBe(expectedEstimate("claude-sonnet-4-5", 5_000, 500));
    const [upload] = await t.db
      .select()
      .from(schema.uploads)
      .where(eq(schema.uploads.id, up.uploadId));
    expect(upload!.status).toBe("processed");
  });

  it("skips traces that are not in a stored, visible state", async () => {
    const u = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, u.id, makeTrace());
    await t.db
      .update(schema.traces)
      .set({ pricingVersion: null, status: "removed" })
      .where(eq(schema.traces.id, r.traceId));
    expect((await t.services.pricing.recomputeStale()).scanned).toBe(0);
  });

  it("counts unreadable blobs as failed and leaves them stale for the next run", async () => {
    const u = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, u.id, makeTrace());
    const tr = await row(r.traceId);
    await t.blobs.delete(tr.blobKey!);
    await t.db
      .update(schema.traces)
      .set({ pricingVersion: null })
      .where(eq(schema.traces.id, r.traceId));
    const res = await t.services.pricing.recomputeStale();
    expect(res).toMatchObject({ scanned: 1, failed: 1 });
    expect((await row(r.traceId)).pricingVersion).toBeNull();
  });

  it("works in batches: the job enqueues the next batch until every trace is current", async () => {
    const u = await createUser(t, "jmarlow");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await uploadTrace(t, u.id, makeTrace())).traceId);
    await t.db.update(schema.traces).set({ pricingVersion: null });

    const first = await t.services.pricing.recomputeStale({ limit: 2 });
    expect(first.scanned).toBe(2);
    expect(first.nextCursor).toBe([...ids].sort()[1]);
    const rest = await t.services.pricing.recomputeStale({ afterId: first.nextCursor, limit: 2 });
    expect(rest).toMatchObject({ scanned: 1, nextCursor: null });

    // Through the job runner (one batch per job, continuation enqueued automatically).
    await t.db.update(schema.traces).set({ pricingVersion: null });
    const admin = await createUser(t, "admin", { admin: true });
    const { jobId } = await t.services.pricing.requestRecompute({
      userId: admin.id,
      role: "admin",
    });
    expect(jobId).not.toBeNull();
    await t.drain();
    const rows = await t.db.select().from(schema.traces);
    expect(rows.every((x) => x.pricingVersion === PRICING_VERSION)).toBe(true);
  });
});

describe("pricing.requestRecompute", () => {
  it("is admin-only, audited and deduplicated while queued", async () => {
    const user = await createUser(t, "jmarlow");
    await expect(
      t.services.pricing.requestRecompute({ userId: user.id, role: "user" }),
    ).rejects.toMatchObject({ code: "forbidden" });

    const admin = await createUser(t, "admin", { admin: true });
    const viewer = { userId: admin.id, role: "admin" as const };
    expect((await t.services.pricing.requestRecompute(viewer)).jobId).not.toBeNull();
    expect((await t.services.pricing.requestRecompute(viewer)).jobId).toBeNull();
    expect(t.queue.jobs.filter((j) => j.name === "pricing.recompute")).toHaveLength(1);

    const audit = await t.db
      .select()
      .from(schema.auditLog)
      .where(
        and(eq(schema.auditLog.action, "pricing.recompute"), eq(schema.auditLog.actorId, admin.id)),
      );
    expect(audit).toHaveLength(2);
    expect(audit[0]!.details).toMatchObject({ pricingVersion: PRICING_VERSION });
  });
});
