import type { Message, Trace } from "@traces-host/format";
import { QUALITY_SCORER_VERSION } from "@traces-host/quality";
import { and, eq } from "drizzle-orm";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorPrior,
  blendPrior,
  computeTraceScores,
  contentEstimateColumns,
  qualityPrior,
  RANKING,
  schema,
  toTraceDetail,
  traceQuality,
  type UserRow,
} from "../src/index.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  sourceKey,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

const tool = (
  id: string,
  name: string,
  kind: "edit" | "shell",
  args: object,
  out: string,
  isError = false,
): Message[] => [
  {
    role: "assistant",
    model: "claude-opus-4-5",
    usage: null,
    content: [{ type: "tool_call", id, name, kind, arguments: args as Record<string, unknown> }],
  },
  {
    role: "tool",
    tool_call_id: id,
    name,
    is_error: isError,
    content: [{ type: "text", text: out }],
  },
];
const reply = (text: string): Message => ({
  role: "assistant",
  model: "claude-opus-4-5",
  usage: null,
  content: [{ type: "text", text }],
});

/** Edits code, runs the tests, they pass. */
function goodTrace(title = "good"): Trace {
  return makeTrace({
    title,
    prompt: "Fix the flaky retry test in src/http.ts; the backoff should reset after a success.",
    extraMessages: [
      ...tool(
        "e1",
        "Edit",
        "edit",
        { file_path: "src/http.ts", old_string: "a", new_string: "b" },
        "ok",
      ),
      ...tool("t1", "Bash", "shell", { command: "pnpm test" }, "Tests  12 passed (12)"),
      reply("Fixed; all 12 tests pass."),
    ],
  });
}

/** Edits code, tests fail, gives up. */
function badTrace(title = "bad"): Trace {
  return makeTrace({
    title,
    prompt: "fix it",
    extraMessages: [
      ...tool(
        "e1",
        "Edit",
        "edit",
        { file_path: "src/http.ts", old_string: "a", new_string: "b" },
        "ok",
      ),
      ...tool(
        "t1",
        "Bash",
        "shell",
        { command: "pnpm test" },
        "FAIL src/http.test.ts\nTests 3 failed",
        true,
      ),
      reply("Tests still fail."),
    ],
  });
}

describe("content prior formulas", () => {
  it("returns the author prior unchanged without a usable estimate", () => {
    const p = authorPrior(0);
    expect(blendPrior(p, null, 0.5)).toBe(p);
    expect(blendPrior(p, { score: null, confidence: 1 }, 0.5)).toBe(p);
    expect(blendPrior(p, { score: 0.9, confidence: null }, 0.5)).toBe(p);
    expect(blendPrior(p, { score: 0.9, confidence: 0 }, 0.5)).toBe(p);
    expect(blendPrior(p, { score: Number.NaN, confidence: 1 }, 0.5)).toBe(p);
    expect(blendPrior(p, { score: 0.9, confidence: 1 }, 0)).toBe(p);
  });

  it("is in shadow mode by default", () => {
    expect(RANKING.content.beta).toBe(0);
    expect(qualityPrior(0, { score: 0.95, confidence: 1 })).toBe(0.5);
    expect(traceQuality(0, 0, 0, { score: 0.05, confidence: 1 })).toBe(0.5);
  });

  it("blends by beta · confidence and clamps", () => {
    expect(blendPrior(0.5, { score: 0.9, confidence: 1 }, 0.5)).toBeCloseTo(0.7);
    expect(blendPrior(0.5, { score: 0.9, confidence: 0.5 }, 0.5)).toBeCloseTo(0.6);
    expect(blendPrior(0.8, { score: 0.95, confidence: 1 }, 1)).toBe(RANKING.content.maxPrior);
    expect(blendPrior(0.2, { score: 0.05, confidence: 1 }, 1)).toBe(RANKING.content.minPrior);
  });

  it("keeps the prior bounded and monotonic in the content score", () => {
    const unit = fc.double({ min: 0, max: 1, noNaN: true });
    fc.assert(
      fc.property(
        fc.integer({ min: -1e5, max: 1e5 }),
        unit,
        unit,
        unit,
        unit,
        (rep, a, b, conf, beta) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          const pl = qualityPrior(rep, { score: lo, confidence: conf }, beta);
          const ph = qualityPrior(rep, { score: hi, confidence: conf }, beta);
          expect(pl).toBeGreaterThanOrEqual(0.15);
          expect(ph).toBeLessThanOrEqual(0.85);
          expect(ph).toBeGreaterThanOrEqual(pl - 1e-12);
        },
      ),
    );
  });

  it("votes still outweigh the content estimate quickly", () => {
    expect(traceQuality(20, 0, 0, { score: 0.05, confidence: 1 }, 1)).toBeGreaterThan(0.8);
    expect(traceQuality(0, 20, 0, { score: 0.95, confidence: 1 }, 1)).toBeLessThan(0.2);
  });

  it("computeTraceScores reads the content columns", () => {
    const now = new Date();
    const row = { upW: 0, downW: 0, publishedAt: now, contentScore: 0.9, contentConfidence: 1 };
    expect(computeTraceScores(row, 0, now, 0.5).quality).toBeCloseTo(0.7);
    expect(computeTraceScores(row, 0, now, 0).quality).toBe(0.5);
    expect(computeTraceScores({ upW: 0, downW: 0, publishedAt: now }, 0, now, 0.5).quality).toBe(
      0.5,
    );
  });

  it("contentEstimateColumns never throws and stamps the version on failure", () => {
    const errors: unknown[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed input.
    const cols = contentEstimateColumns({ messages: null } as any, (e) => errors.push(e));
    expect(cols).toEqual({
      contentScore: null,
      contentConfidence: null,
      contentSignals: [],
      contentScorerVersion: QUALITY_SCORER_VERSION,
    });
    expect(errors).toHaveLength(1);
  });
});

describe("content estimates in the pipeline", () => {
  let t: TestContext;
  afterEach(async () => {
    await t.close();
  });

  const row = async (id: string) =>
    (await t.db.select().from(schema.traces).where(eq(schema.traces.id, id)))[0]!;
  const expectedQuality = (r: schema.TraceRow, rep: number, beta: number) =>
    traceQuality(
      r.upW,
      r.downW,
      rep,
      { score: r.contentScore, confidence: r.contentConfidence },
      beta,
    );

  it("scores uploads (drafts too) without changing quality in shadow mode", async () => {
    t = await createTestContext();
    const u = await createUser(t, "author");
    const good = await uploadTrace(t, u.id, goodTrace(), { publish: true });
    const draft = await uploadTrace(t, u.id, badTrace());
    const g = await row(good.traceId);
    const d = await row(draft.traceId);
    expect(g.contentScorerVersion).toBe(QUALITY_SCORER_VERSION);
    expect(g.contentScore!).toBeGreaterThan(0.6);
    expect(g.contentConfidence!).toBeGreaterThan(0);
    expect(g.contentSignals.map((s) => s.code)).toContain("verified");
    expect(d.status).toBe("draft");
    expect(d.contentScore!).toBeLessThan(0.4);
    expect(g.quality).toBe(0.5);
    expect(d.quality).toBe(0.5);

    const detail = toTraceDetail(
      await t.services.traces.get(good.traceId, { userId: u.id, role: "user" }),
    );
    expect(detail.contentEstimate).toMatchObject({
      score: g.contentScore,
      version: QUALITY_SCORER_VERSION,
    });
    expect(
      detail.contentEstimate!.signals.find((s) => s.code === "verified")?.impact,
    ).toBeGreaterThan(0);
  });

  it("moves the quality of unvoted traces when beta > 0", async () => {
    t = await createTestContext({ contentQualityBeta: 0.5 });
    const u = await createUser(t, "author");
    const good = await row((await uploadTrace(t, u.id, goodTrace(), { publish: true })).traceId);
    const bad = await row((await uploadTrace(t, u.id, badTrace(), { publish: true })).traceId);
    expect(good.quality).toBeGreaterThan(0.55);
    expect(bad.quality).toBeLessThan(0.45);
    expect(good.quality).toBeCloseTo(expectedQuality(good, 0, 0.5), 12);
    expect(good.topScore).toBeCloseTo(good.quality * Math.log2(2), 12);
  });

  it("keeps the content effect through every recomputation path", async () => {
    t = await createTestContext({ contentQualityBeta: 0.5 });
    const author = await createUser(t, "author");
    const a = await uploadTrace(t, author.id, goodTrace("a"), { publish: true });
    const b = await uploadTrace(t, author.id, badTrace("b"), { publish: true });
    const check = async (rep: number) => {
      for (const id of [a.traceId, b.traceId]) {
        const r = await row(id);
        expect(r.quality).toBeCloseTo(expectedQuality(r, rep, 0.5), 12);
      }
    };
    await check(0);
    // A vote moves the author's reputation → refreshAuthorScores re-derives both traces.
    const voter = await createUser(t, "voter");
    await t.services.ranking.vote(a.traceId, voter.id, 1);
    const rep = (await t.db.select().from(schema.users).where(eq(schema.users.id, author.id)))[0]!
      .reputation;
    expect(rep).toBe(10);
    await check(rep);
    // Nightly rebuild and the 15-minute hot refresh.
    await t.services.ranking.recomputeAll({ reweight: true });
    await check(rep);
    t.clock.advanceHours(1);
    await t.services.ranking.refreshHotScores();
    await check(rep);
  });

  it("re-scores on title edits and manual redactions, and refreshes quality", async () => {
    t = await createTestContext({ contentQualityBeta: 0.5 });
    const u = await createUser(t, "author");
    const viewer = { userId: u.id, role: "user" as const };
    const r = await uploadTrace(t, u.id, goodTrace());
    // Simulate a stale estimate, then edit.
    await t.db
      .update(schema.traces)
      .set({
        contentScore: null,
        contentConfidence: null,
        contentScorerVersion: null,
        quality: 0.5,
      })
      .where(eq(schema.traces.id, r.traceId));
    await t.services.traces.update(r.traceId, viewer, { title: "Renamed" });
    const after = await row(r.traceId);
    expect(after.revision).toBe(2);
    expect(after.contentScorerVersion).toBe(QUALITY_SCORER_VERSION);
    expect(after.contentScore!).toBeGreaterThan(0.6);
    expect(after.quality).toBeCloseTo(expectedQuality(after, 0, 0.5), 12);
    expect(after.quality).toBeGreaterThan(0.5);

    await t.services.traces.update(r.traceId, viewer, { redactStrings: ["pnpm test"] });
    const redacted = await row(r.traceId);
    expect(redacted.revision).toBe(3);
    expect(redacted.quality).toBeCloseTo(expectedQuality(redacted, 0, 0.5), 12);
  });
});

describe("quality.rescore job", () => {
  let t: TestContext;
  let author: UserRow;
  afterEach(async () => {
    await t.close();
  });

  const markStale = async (id: string) =>
    t.db
      .update(schema.traces)
      .set({
        contentScore: null,
        contentConfidence: null,
        contentSignals: [],
        contentScorerVersion: null,
      })
      .where(eq(schema.traces.id, id));
  const row = async (id: string) =>
    (await t.db.select().from(schema.traces).where(eq(schema.traces.id, id)))[0]!;

  it("backfills stale traces in batches, refreshes quality, and is idempotent", async () => {
    t = await createTestContext({ contentQualityBeta: 0.5 });
    author = await createUser(t, "author");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push((await uploadTrace(t, author.id, goodTrace(`g${i}`), { publish: true })).traceId);
    for (const id of ids) {
      await markStale(id);
      await t.db.update(schema.traces).set({ quality: 0.5 }).where(eq(schema.traces.id, id));
    }
    const revisions = await Promise.all(ids.map(async (id) => (await row(id)).revision));

    const first = await t.services.contentScore.rescoreStale({ limit: 2 });
    expect(first).toMatchObject({ scanned: 2, rescored: 2, failed: 0 });
    expect(first.nextCursor).not.toBeNull();
    const second = await t.services.contentScore.rescoreStale({
      afterId: first.nextCursor,
      limit: 2,
    });
    expect(second).toMatchObject({ scanned: 1, rescored: 1, nextCursor: null });
    for (const [i, id] of ids.entries()) {
      const r = await row(id);
      expect(r.contentScorerVersion).toBe(QUALITY_SCORER_VERSION);
      expect(r.quality).toBeGreaterThan(0.5);
      // Columns only: no new revision.
      expect(r.revision).toBe(revisions[i]);
    }
    expect((await t.services.contentScore.rescoreStale()).scanned).toBe(0);
  });

  it("chains batches through the queue when run as a job", async () => {
    t = await createTestContext();
    author = await createUser(t, "author");
    const admin = await createUser(t, "admin", { admin: true });
    const ids: string[] = [];
    for (let i = 0; i < 2; i++)
      ids.push((await uploadTrace(t, author.id, goodTrace(`g${i}`))).traceId);
    for (const id of ids) await markStale(id);
    const viewer = { userId: admin.id, role: "admin" as const };
    expect((await t.services.contentScore.requestRescore(viewer)).jobId).not.toBeNull();
    // Deduplicated while queued.
    expect((await t.services.contentScore.requestRescore(viewer)).jobId).toBeNull();
    await t.drain();
    for (const id of ids) expect((await row(id)).contentScorerVersion).toBe(QUALITY_SCORER_VERSION);
    const audit = await t.db
      .select()
      .from(schema.auditLog)
      .where(
        and(eq(schema.auditLog.action, "quality.rescore"), eq(schema.auditLog.actorId, admin.id)),
      );
    expect(audit).toHaveLength(2);
    expect(audit[0]!.details).toMatchObject({ scorerVersion: QUALITY_SCORER_VERSION });
  });

  it("is admin-only", async () => {
    t = await createTestContext();
    const u = await createUser(t, "user");
    await expect(
      t.services.contentScore.requestRescore({ userId: u.id, role: "user" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("skips traces with an upload in processing (it scores its own content)", async () => {
    t = await createTestContext();
    author = await createUser(t, "author");
    const key = "claude-code:same-session";
    const r = await uploadTrace(t, author.id, goodTrace(), { key });
    await markStale(r.traceId);
    // Second revision uploaded but not processed yet.
    const { gzipTrace } = await import("../src/testing.js");
    const { blobKeys } = await import("../src/storage/index.js");
    const { body, sha256 } = gzipTrace(badTrace());
    const up = await t.services.uploads.createUpload(author.id, {
      agent: "claude-code",
      sourceKeyHash: sourceKey(key),
      sizeBytes: body.length,
      sha256,
      publish: false,
    });
    await t.blobs.put(blobKeys.incoming(up.uploadId), body);
    await t.services.uploads.completeUpload(author.id, up.uploadId);
    const res = await t.services.contentScore.rescoreStale();
    expect(res).toMatchObject({ scanned: 1, skipped: 1, rescored: 0 });
    expect((await row(r.traceId)).contentScorerVersion).toBeNull();
    await t.drain();
    const after = await row(r.traceId);
    expect(after.revision).toBe(2);
    expect(after.contentScorerVersion).toBe(QUALITY_SCORER_VERSION);
    expect(after.contentScore!).toBeLessThan(0.4);
  });

  it("leaves traces without a stored blob alone", async () => {
    t = await createTestContext();
    author = await createUser(t, "author");
    const r = await uploadTrace(t, author.id, goodTrace());
    await markStale(r.traceId);
    await t.db
      .update(schema.traces)
      .set({ status: "removed" })
      .where(eq(schema.traces.id, r.traceId));
    expect((await t.services.contentScore.rescoreStale()).scanned).toBe(0);
  });
});
