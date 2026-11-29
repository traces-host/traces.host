import { and, eq } from "drizzle-orm";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  hotScore,
  isHidden,
  qualityPrior,
  RANKING,
  resolveQualityFilter,
  schema,
  topScore,
  traceQuality,
  traceRepContribution,
  type UserRow,
  voterWeight,
} from "../src/index.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

const rep = fc.integer({ min: -100_000, max: 100_000 });
const weight = fc.double({ min: 0, max: 10_000, noNaN: true });

describe("ranking formulas", () => {
  it("voter weight is in [1, 3] and non-decreasing in reputation", () => {
    fc.assert(
      fc.property(rep, rep, (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const wl = voterWeight(lo);
        expect(wl).toBeGreaterThanOrEqual(1);
        expect(voterWeight(hi)).toBeLessThanOrEqual(3);
        expect(voterWeight(hi)).toBeGreaterThanOrEqual(wl);
      }),
    );
    expect(voterWeight(0)).toBe(1);
    expect(voterWeight(-50)).toBe(1);
    expect(voterWeight(90)).toBeCloseTo(2);
    expect(voterWeight(1e9)).toBe(3);
  });

  it("prior is bounded to [0.2, 0.8]", () => {
    fc.assert(
      fc.property(rep, (r) => {
        const p = qualityPrior(r);
        expect(p).toBeGreaterThanOrEqual(0.2);
        expect(p).toBeLessThanOrEqual(0.8);
      }),
    );
    expect(qualityPrior(0)).toBe(0.5);
  });

  it("quality ∈ [0, 1], monotonic in upvotes and anti-monotonic in downvotes", () => {
    fc.assert(
      fc.property(
        weight,
        weight,
        rep,
        fc.double({ min: 0.01, max: 100, noNaN: true }),
        (u, d, r, extra) => {
          const q = traceQuality(u, d, r);
          expect(q).toBeGreaterThanOrEqual(0);
          expect(q).toBeLessThanOrEqual(1);
          expect(traceQuality(u + extra, d, r)).toBeGreaterThanOrEqual(q - 1e-12);
          expect(traceQuality(u, d + extra, r)).toBeLessThanOrEqual(q + 1e-12);
        },
      ),
    );
    expect(traceQuality(0, 0, 0)).toBe(0.5);
    // votes outweigh the prior quickly
    expect(traceQuality(20, 0, -1e6)).toBeGreaterThan(0.8);
  });

  it("reputation contribution is log-damped and odd", () => {
    expect(traceRepContribution(0, 0)).toBe(0);
    expect(traceRepContribution(1, 0)).toBeCloseTo(10);
    expect(traceRepContribution(0, 3)).toBeCloseTo(-20);
    fc.assert(
      fc.property(weight, weight, (u, d) => {
        expect(traceRepContribution(u, d)).toBeCloseTo(-traceRepContribution(d, u), 9);
      }),
    );
    expect(traceRepContribution(1023, 0)).toBeCloseTo(100);
  });

  it("top/hot scores and hidden rule", () => {
    expect(topScore(0.5, 0, 0)).toBe(0.5);
    const now = new Date("2026-11-28T12:00:00Z");
    const pub = new Date(now.getTime() - 10 * 3_600_000);
    expect(hotScore(1, pub, now)).toBeCloseTo(1 / 12 ** 0.8);
    expect(hotScore(1, null, now)).toBe(0);
    expect(isHidden(0.29, 3, 2)).toBe(true);
    expect(isHidden(0.29, 2, 2)).toBe(false);
    expect(resolveQualityFilter({ preset: "trusted", minQuality: 0.4 })).toEqual({
      minQuality: 0.6,
      minRep: 50,
    });
    expect(resolveQualityFilter({ preset: "no_negatives", minRep: 10 })).toEqual({
      minQuality: 0.45,
      minRep: 10,
    });
    expect(RANKING.presets.all).toEqual({});
  });
});

describe("votes & reputation", () => {
  let t: TestContext;
  let author: UserRow;
  beforeEach(async () => {
    t = await createTestContext();
    author = await createUser(t, "author");
  });
  afterEach(async () => {
    await t.close();
  });

  const traceRow = async (id: string) =>
    (await t.db.select().from(schema.traces).where(eq(schema.traces.id, id)))[0]!;
  const userRow = async (id: string) =>
    (await t.db.select().from(schema.users).where(eq(schema.users.id, id)))[0]!;

  it("vote updates counters, quality, scores, author rep and ledger in one go", async () => {
    const tr = await uploadTrace(t, author.id, makeTrace(), { publish: true });
    const voter = await createUser(t, "voter", { reputation: 90 }); // weight 2
    const r = await t.services.ranking.vote(tr.traceId, voter.id, 1);
    expect(r).toMatchObject({ upvotes: 1, downvotes: 0, myVote: 1 });
    const row = await traceRow(tr.traceId);
    expect(row.upW).toBeCloseTo(2);
    // The vote lifted the author's reputation to 16, which also moves this trace's prior.
    expect(row.quality).toBeCloseTo(traceQuality(2, 0, Math.round(10 * Math.log2(3))), 12);
    expect(row.topScore).toBeCloseTo(row.quality * Math.log2(4));
    expect(row.repContribution).toBeCloseTo(10 * Math.log2(3));
    const a = await userRow(author.id);
    expect(a.reputation).toBe(Math.round(10 * Math.log2(3)));
    const ledger = await t.db
      .select()
      .from(schema.reputationEvents)
      .where(eq(schema.reputationEvents.userId, author.id));
    expect(ledger.reduce((s, e) => s + e.delta, 0)).toBeCloseTo(a.repScore);
    expect(ledger[0]).toMatchObject({ reason: "vote", traceId: tr.traceId, voterId: voter.id });

    // Change vote, then unvote
    const down = await t.services.ranking.vote(tr.traceId, voter.id, -1);
    expect(down).toMatchObject({ upvotes: 0, downvotes: 1, myVote: -1 });
    expect((await userRow(author.id)).reputation).toBe(Math.round(-10 * Math.log2(3)));
    const un = await t.services.ranking.unvote(tr.traceId, voter.id);
    expect(un).toMatchObject({ upvotes: 0, downvotes: 0, myVote: null });
    expect((await userRow(author.id)).repScore).toBeCloseTo(0);
  });

  it("rejects self-votes, ineligible voters, and votes on drafts", async () => {
    const tr = await uploadTrace(t, author.id, makeTrace(), { publish: true });
    await expect(t.services.ranking.vote(tr.traceId, author.id, 1)).rejects.toMatchObject({
      code: "forbidden",
    });
    const newbie = await createUser(t, "newbie", { eligible: false });
    await expect(t.services.ranking.vote(tr.traceId, newbie.id, 1)).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "github_unknown" },
    });
    // GitHub old enough but site account too young
    await t.db
      .update(schema.users)
      .set({ githubCreatedAt: new Date("2020-01-01"), createdAt: t.clock.now() })
      .where(eq(schema.users.id, newbie.id));
    await expect(t.services.ranking.vote(tr.traceId, newbie.id, 1)).rejects.toMatchObject({
      details: { reason: "account_too_new" },
    });
    t.clock.advanceHours(73);
    await expect(t.services.ranking.vote(tr.traceId, newbie.id, 1)).resolves.toMatchObject({
      upvotes: 1,
    });
    expect(t.services.users.canVote(await userRow(newbie.id))).toBe(true);

    const draft = await uploadTrace(t, author.id, makeTrace());
    await expect(t.services.ranking.vote(draft.traceId, newbie.id, 1)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("author reputation shifts the quality prior of all their traces", async () => {
    const a = await uploadTrace(t, author.id, makeTrace({ title: "A" }), { publish: true });
    const b = await uploadTrace(t, author.id, makeTrace({ title: "B" }), { publish: true });
    const voters = await Promise.all(Array.from({ length: 6 }, (_, i) => createUser(t, `v${i}`)));
    for (const v of voters) await t.services.ranking.vote(a.traceId, v.id, 1);
    const repNow = (await userRow(author.id)).reputation;
    expect(repNow).toBe(Math.round(10 * Math.log2(7)));
    const rb = await traceRow(b.traceId);
    expect(rb.quality).toBeCloseTo(traceQuality(0, 0, repNow));
    expect(rb.quality).toBeGreaterThan(0.5);
  });

  it("unpublishing removes the trace's reputation contribution", async () => {
    const a = await uploadTrace(t, author.id, makeTrace(), { publish: true });
    const v = await createUser(t, "v");
    await t.services.ranking.vote(a.traceId, v.id, 1);
    expect((await userRow(author.id)).reputation).toBe(10);
    await t.services.traces.unpublish(a.traceId, { userId: author.id, role: "user" });
    expect((await userRow(author.id)).reputation).toBe(0);
    await t.services.traces.publish(
      a.traceId,
      { userId: author.id, role: "user" },
      { acceptCc0: true },
    );
    expect((await userRow(author.id)).reputation).toBe(10);
  });

  it("recomputeAll reproduces the incremental state exactly", async () => {
    // Everyone is both author and voter, so voter weights evolve with earned reputation.
    const people = [
      author,
      ...(await Promise.all(Array.from({ length: 5 }, (_, i) => createUser(t, `p${i}`)))),
    ];
    const traceIds: string[] = [];
    const ownerOf = new Map<string, string>();
    for (const [i, au] of people.entries()) {
      for (let k = 0; k < 2; k++) {
        const id = (
          await uploadTrace(t, au.id, makeTrace({ title: `t${i}${k}` }), { publish: true })
        ).traceId;
        traceIds.push(id);
        ownerOf.set(id, au.id);
        t.clock.advanceHours(2);
      }
    }
    // Deterministic pseudo-random vote sequence including changes and unvotes.
    let seed = 7;
    const rnd = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    for (let step = 0; step < 80; step++) {
      const v = people[Math.floor(rnd() * people.length)]!;
      const tid = traceIds[Math.floor(rnd() * traceIds.length)]!;
      const x = rnd();
      if (ownerOf.get(tid) === v.id) continue;
      if (x < 0.15) await t.services.ranking.unvote(tid, v.id);
      else await t.services.ranking.vote(tid, v.id, x < 0.65 ? 1 : -1);
    }
    await t.services.traces.unpublish(traceIds[0]!, { userId: author.id, role: "user" });

    const snapshot = async () => ({
      traces: (await t.db.select().from(schema.traces))
        .map((r) => ({
          id: r.id,
          upW: r.upW,
          downW: r.downW,
          up: r.upvotes,
          down: r.downvotes,
          q: r.quality,
          top: r.topScore,
          hot: r.hotScore,
          c: r.repContribution,
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      users: (await t.db.select().from(schema.users))
        .map((u) => ({ id: u.id, rep: u.reputation, score: u.repScore }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    });
    const before = await snapshot();
    const res = await t.services.ranking.recomputeAll({ reweight: false });
    const after = await snapshot();
    expect(res.adjusted).toBe(0);
    expect(after.users.map((u) => u.rep)).toEqual(before.users.map((u) => u.rep));
    for (const [i, b] of before.traces.entries()) {
      const a = after.traces[i]!;
      expect(a.up).toBe(b.up);
      expect(a.down).toBe(b.down);
      for (const k of ["upW", "downW", "q", "top", "hot", "c"] as const)
        expect(a[k]).toBeCloseTo(b[k], 9);
    }
    for (const [i, b] of before.users.entries())
      expect(after.users[i]!.score).toBeCloseTo(b.score, 9);
    const recomputeEvents = await t.db
      .select()
      .from(schema.reputationEvents)
      .where(eq(schema.reputationEvents.reason, "recompute"));
    expect(recomputeEvents).toHaveLength(0);
  });

  it("recomputeAll repairs drift and reweights votes", async () => {
    const tr = await uploadTrace(t, author.id, makeTrace(), { publish: true });
    const v = await createUser(t, "v");
    await t.services.ranking.vote(tr.traceId, v.id, 1);
    // Corrupt cached state and boost the voter's reputation.
    await t.db
      .update(schema.users)
      .set({ repScore: 999, reputation: 999 })
      .where(eq(schema.users.id, author.id));
    await t.db
      .update(schema.users)
      .set({ reputation: 90, repScore: 90 })
      .where(eq(schema.users.id, v.id));
    const res = await t.services.ranking.recomputeAll({ reweight: true });
    expect(res.adjusted).toBeGreaterThan(0);
    const [vote] = await t.db
      .select()
      .from(schema.traceVotes)
      .where(and(eq(schema.traceVotes.traceId, tr.traceId), eq(schema.traceVotes.userId, v.id)));
    expect(vote!.weight).toBeCloseTo(2);
    const a = await userRow(author.id);
    expect(a.repScore).toBeCloseTo(10 * Math.log2(3));
    const ledger = await t.db
      .select()
      .from(schema.reputationEvents)
      .where(eq(schema.reputationEvents.userId, author.id));
    // ledger sum equals the original cached value plus adjustments == new score - (999 - real)… i.e. adjustments recorded
    expect(ledger.some((e) => e.reason === "recompute")).toBe(true);
  });

  it("vote rate limit", async () => {
    const tr = await uploadTrace(t, author.id, makeTrace(), { publish: true });
    const v = await createUser(t, "v");
    await t.services.rateLimit.consume(`vote:${v.id}`, 200, {
      capacity: 200,
      refillPerSec: 200 / 86_400,
    });
    await expect(t.services.ranking.vote(tr.traceId, v.id, 1)).rejects.toMatchObject({
      code: "rate_limited",
    });
  });
});

describe("rate limiter", () => {
  let t: TestContext;
  beforeEach(async () => {
    t = await createTestContext();
  });
  afterEach(async () => {
    await t.close();
  });

  it("is a token bucket with refill", async () => {
    const spec = { capacity: 3, refillPerSec: 1 };
    const rl = t.services.rateLimit;
    expect((await rl.consume("k", 1, spec)).remaining).toBe(2);
    expect((await rl.consume("k", 2, spec)).allowed).toBe(true);
    const denied = await rl.consume("k", 1, spec);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(1000);
    t.clock.advance(1500);
    expect((await rl.consume("k", 1, spec)).allowed).toBe(true);
    t.clock.advance(60_000);
    expect((await rl.consume("k", 1, spec)).remaining).toBe(2); // capped at capacity
    expect((await rl.consume("other", 4, spec)).allowed).toBe(false);
    await expect(rl.consumeOrThrow("other", 4, spec)).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
    });
  });
});
