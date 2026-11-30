import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import { chunked, queryRows } from "../db/helpers.js";
import {
  type QuarantineSource,
  type ReputationReason,
  reputationEvents,
  type TraceStatusValue,
  traces,
  traceVotes,
  users,
} from "../db/schema.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import type { RateLimitService } from "../services/rate-limit.js";
import { RANKING, RATE_LIMITS } from "./constants.js";
import { canUserVote } from "./eligibility.js";
import { computeTraceScores, roundRep, traceRepContribution, voterWeight } from "./formulas.js";

const EPS = 1e-9;

/** Reasons whose ledger deltas are not derived from votes (kept across recomputes). */
export const PENALTY_REASONS: ReputationReason[] = ["spam_removal", "penalty_reversal"];

export interface VoteResult {
  upvotes: number;
  downvotes: number;
  quality: number;
  myVote: 1 | -1 | null;
}

/** Whether a trace's votes count toward its author's reputation right now. */
export function countsTowardRep(t: {
  status: TraceStatusValue;
  quarantineSource: QuarantineSource | null;
  statusBeforeQuarantine: TraceStatusValue | null;
}): boolean {
  if (t.status === "published") return true;
  // PII self-reports are never penalized: a published trace the owner quarantined keeps its standing.
  return (
    t.status === "quarantined" &&
    t.quarantineSource === "self_report" &&
    t.statusBeforeQuarantine === "published"
  );
}

interface ScoreUpdate {
  id: string;
  quality: number;
  topScore: number;
  hotScore: number;
}

async function writeScores(db: Executor, rows: ScoreUpdate[]): Promise<void> {
  for (const batch of chunked(rows, 500)) {
    if (batch.length === 0) continue;
    const values = sql.join(
      batch.map(
        (r) => sql`(${r.id}, ${r.quality}::float8, ${r.topScore}::float8, ${r.hotScore}::float8)`,
      ),
      sql`, `,
    );
    await db.execute(sql`
      update traces as t set quality = v.quality, top_score = v.top, hot_score = v.hot
      from (values ${values}) as v(id, quality, top, hot)
      where t.id = v.id`);
  }
}

export type RankingService = ReturnType<typeof createRankingService>;

export function createRankingService(ctx: ServiceContext, deps: { rateLimit: RateLimitService }) {
  const { db, clock } = ctx;
  /** Weight of the content estimate in the prior (0 = shadow mode). */
  const beta = ctx.config.contentQualityBeta ?? RANKING.content.beta;
  const scoresFor = (t: Parameters<typeof computeTraceScores>[0], authorRep: number, now: Date) =>
    computeTraceScores(t, authorRep, now, beta);

  /** Recomputes U/D and raw counts from the (non-voided) votes table. */
  async function recountTrace(tx: Executor, traceId: string): Promise<void> {
    await tx.execute(sql`
      update traces set
        up_w = coalesce(v.up_w, 0), down_w = coalesce(v.down_w, 0),
        upvotes = coalesce(v.ups, 0), downvotes = coalesce(v.downs, 0)
      from (select
          sum(weight) filter (where value = 1)::float8 as up_w,
          sum(weight) filter (where value = -1)::float8 as down_w,
          count(*) filter (where value = 1)::int as ups,
          count(*) filter (where value = -1)::int as downs
        from trace_votes where trace_id = ${traceId} and voided_at is null) as v
      where traces.id = ${traceId}`);
  }

  /** Recomputes quality/top/hot for every trace of an author using their current integer rep. */
  async function refreshAuthorScores(
    tx: Executor,
    authorId: string,
    authorRep: number,
  ): Promise<void> {
    const now = clock.now();
    const rows = await tx
      .select({
        id: traces.id,
        upW: traces.upW,
        downW: traces.downW,
        publishedAt: traces.publishedAt,
        contentScore: traces.contentScore,
        contentConfidence: traces.contentConfidence,
      })
      .from(traces)
      .where(eq(traces.userId, authorId));
    await writeScores(
      tx,
      rows.map((r) => ({ id: r.id, ...scoresFor(r, authorRep, now) })),
    );
  }

  /** Applies a reputation delta to a user (ledger + cached columns). Returns old/new integer rep. */
  async function applyRepDelta(
    tx: Executor,
    userId: string,
    delta: number,
    reason: ReputationReason,
    refs: { traceId?: string | null; voterId?: string | null } = {},
  ): Promise<{ before: number; after: number }> {
    const [u] = await tx
      .select({ repScore: users.repScore, reputation: users.reputation })
      .from(users)
      .where(eq(users.id, userId))
      .for("update");
    if (!u) return { before: 0, after: 0 };
    if (Math.abs(delta) < EPS) return { before: u.reputation, after: u.reputation };
    const score = u.repScore + delta;
    const after = roundRep(score);
    await tx.insert(reputationEvents).values({
      userId,
      delta,
      reason,
      traceId: refs.traceId ?? null,
      voterId: refs.voterId ?? null,
      createdAt: clock.now(),
    });
    await tx.update(users).set({ repScore: score, reputation: after }).where(eq(users.id, userId));
    return { before: u.reputation, after };
  }

  /**
   * Re-derives a trace's reputation contribution and scores after any change to its votes or status,
   * updating the author's reputation (with a ledger event) and, if the author's integer reputation
   * moved, the quality prior of all their traces.
   */
  async function syncTraceStanding(
    tx: Executor,
    traceId: string,
    reason: ReputationReason,
    refs: { voterId?: string | null } = {},
  ): Promise<void> {
    const [t] = await tx
      .select({
        id: traces.id,
        userId: traces.userId,
        status: traces.status,
        quarantineSource: traces.quarantineSource,
        statusBeforeQuarantine: traces.statusBeforeQuarantine,
        upW: traces.upW,
        downW: traces.downW,
        publishedAt: traces.publishedAt,
        contentScore: traces.contentScore,
        contentConfidence: traces.contentConfidence,
        repContribution: traces.repContribution,
      })
      .from(traces)
      .where(eq(traces.id, traceId))
      .for("update");
    if (!t) return;
    const contribution = countsTowardRep(t) ? traceRepContribution(t.upW, t.downW) : 0;
    const delta = contribution - t.repContribution;
    let rep: { before: number; after: number };
    if (Math.abs(delta) >= EPS) {
      await tx.update(traces).set({ repContribution: contribution }).where(eq(traces.id, traceId));
      rep = await applyRepDelta(tx, t.userId, delta, reason, { traceId, voterId: refs.voterId });
    } else {
      const [u] = await tx
        .select({ reputation: users.reputation })
        .from(users)
        .where(eq(users.id, t.userId));
      rep = { before: u?.reputation ?? 0, after: u?.reputation ?? 0 };
    }
    if (rep.before !== rep.after) {
      await refreshAuthorScores(tx, t.userId, rep.after);
    } else {
      await writeScores(tx, [{ id: t.id, ...scoresFor(t, rep.after, clock.now()) }]);
    }
  }

  /** Called when a trace is about to be hard-deleted: removes its contribution from the author. */
  async function releaseTraceStanding(tx: Executor, traceId: string): Promise<void> {
    const [t] = await tx
      .select({ userId: traces.userId, repContribution: traces.repContribution })
      .from(traces)
      .where(eq(traces.id, traceId))
      .for("update");
    if (!t || Math.abs(t.repContribution) < EPS) return;
    await tx.update(traces).set({ repContribution: 0 }).where(eq(traces.id, traceId));
    const rep = await applyRepDelta(tx, t.userId, -t.repContribution, "trace_deleted", { traceId });
    if (rep.before !== rep.after) await refreshAuthorScores(tx, t.userId, rep.after);
  }

  async function voteState(tx: Executor, traceId: string, userId: string): Promise<VoteResult> {
    const [row] = await tx
      .select({
        upvotes: traces.upvotes,
        downvotes: traces.downvotes,
        quality: traces.quality,
        myVote: traceVotes.value,
        voidedAt: traceVotes.voidedAt,
      })
      .from(traces)
      .leftJoin(traceVotes, and(eq(traceVotes.traceId, traces.id), eq(traceVotes.userId, userId)))
      .where(eq(traces.id, traceId));
    if (!row) throw notFound("Trace");
    const myVote = row.myVote === 1 || row.myVote === -1 ? row.myVote : null;
    return { upvotes: row.upvotes, downvotes: row.downvotes, quality: row.quality, myVote };
  }

  /** Casts or changes a vote. One transaction: vote row, counters, quality/scores, author rep, ledger. */
  async function vote(traceId: string, userId: string, value: 1 | -1): Promise<VoteResult> {
    if (value !== 1 && value !== -1) throw badRequest("Vote value must be 1 or -1");
    const now = clock.now();
    const voter = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!voter) throw notFound("User");
    const eligibility = canUserVote(voter, now);
    if (!eligibility.ok) throw forbidden(eligibility.reason, { reason: eligibility.code });
    await deps.rateLimit.consumeOrThrow(`vote:${userId}`, 1, RATE_LIMITS.vote);

    return db.transaction(async (tx) => {
      const [t] = await tx
        .select({ id: traces.id, userId: traces.userId, status: traces.status })
        .from(traces)
        .where(eq(traces.id, traceId))
        .for("update");
      if (t?.status !== "published") throw notFound("Trace");
      if (t.userId === userId)
        throw forbidden("You cannot vote on your own trace", { reason: "self_vote" });

      const [existing] = await tx
        .select()
        .from(traceVotes)
        .where(and(eq(traceVotes.traceId, traceId), eq(traceVotes.userId, userId)));
      if (existing?.voidedAt)
        throw forbidden("Your vote on this trace was voided by a moderator", { reason: "voided" });
      if (existing && existing.value === value) return voteState(tx, traceId, userId);

      const weight = voterWeight(voter.reputation);
      await tx
        .insert(traceVotes)
        .values({ traceId, userId, value, weight, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: [traceVotes.traceId, traceVotes.userId],
          set: { value, weight, updatedAt: now },
        });
      await recountTrace(tx, traceId);
      await syncTraceStanding(tx, traceId, "vote", { voterId: userId });
      return voteState(tx, traceId, userId);
    });
  }

  /** Removes the caller's vote (no-op if none). */
  async function unvote(traceId: string, userId: string): Promise<VoteResult> {
    return db.transaction(async (tx) => {
      const [t] = await tx
        .select({ id: traces.id, status: traces.status })
        .from(traces)
        .where(eq(traces.id, traceId))
        .for("update");
      if (!t || t.status === "removed") throw notFound("Trace");
      const deleted = await tx
        .delete(traceVotes)
        .where(
          and(
            eq(traceVotes.traceId, traceId),
            eq(traceVotes.userId, userId),
            isNull(traceVotes.voidedAt),
          ),
        )
        .returning({ value: traceVotes.value });
      if (deleted.length > 0) {
        await recountTrace(tx, traceId);
        await syncTraceStanding(tx, traceId, "vote", { voterId: userId });
      }
      return voteState(tx, traceId, userId);
    });
  }

  /** Re-derives counters and standing for a set of traces (after voiding or deleting votes). */
  async function recountTraces(
    tx: Executor,
    traceIds: string[],
    reason: ReputationReason,
  ): Promise<void> {
    for (const id of new Set(traceIds)) {
      await recountTrace(tx, id);
      await syncTraceStanding(tx, id, reason);
    }
  }

  /**
   * Rebuilds everything from the votes table and penalty ledger (nightly job):
   * 1. optionally re-weights every vote from the voter's current reputation,
   * 2. recounts U/D per trace, 3. recomputes contributions and author reputation
   * (writing a "recompute" ledger adjustment where the cached value drifted),
   * 4. recomputes quality/top/hot with the new reputations.
   */
  async function recomputeAll(
    opts: { reweight?: boolean } = {},
  ): Promise<{ users: number; traces: number; adjusted: number }> {
    const now = clock.now();
    return db.transaction(async (tx) => {
      if (opts.reweight) {
        const voters = await queryRows<{ id: string; reputation: number }>(
          tx,
          sql`select u.id, u.reputation from users u where exists (select 1 from trace_votes v where v.user_id = u.id)`,
        );
        for (const batch of chunked(voters, 500)) {
          const values = sql.join(
            batch.map((v) => sql`(${v.id}, ${voterWeight(Number(v.reputation))}::float8)`),
            sql`, `,
          );
          await tx.execute(sql`
            update trace_votes as tv set weight = v.w from (values ${values}) as v(uid, w) where tv.user_id = v.uid`);
        }
      }

      await tx.execute(sql`
        update traces set
          up_w = coalesce(v.up_w, 0), down_w = coalesce(v.down_w, 0),
          upvotes = coalesce(v.ups, 0), downvotes = coalesce(v.downs, 0)
        from traces t2 left join (select trace_id,
            sum(weight) filter (where value = 1)::float8 as up_w,
            sum(weight) filter (where value = -1)::float8 as down_w,
            count(*) filter (where value = 1)::int as ups,
            count(*) filter (where value = -1)::int as downs
          from trace_votes where voided_at is null group by trace_id) as v on v.trace_id = t2.id
        where traces.id = t2.id`);

      const allTraces = await tx
        .select({
          id: traces.id,
          userId: traces.userId,
          status: traces.status,
          quarantineSource: traces.quarantineSource,
          statusBeforeQuarantine: traces.statusBeforeQuarantine,
          upW: traces.upW,
          downW: traces.downW,
          publishedAt: traces.publishedAt,
          contentScore: traces.contentScore,
          contentConfidence: traces.contentConfidence,
        })
        .from(traces);
      const penalties = await tx
        .select({
          userId: reputationEvents.userId,
          total: sql<number>`sum(${reputationEvents.delta})::float8`,
        })
        .from(reputationEvents)
        .where(inArray(reputationEvents.reason, PENALTY_REASONS))
        .groupBy(reputationEvents.userId);
      const allUsers = await tx.select({ id: users.id, repScore: users.repScore }).from(users);

      const scoreByUser = new Map<string, number>();
      for (const u of allUsers) scoreByUser.set(u.id, 0);
      for (const p of penalties)
        scoreByUser.set(p.userId, (scoreByUser.get(p.userId) ?? 0) + Number(p.total));
      const contributions = new Map<string, number>();
      for (const t of allTraces) {
        const c = countsTowardRep(t) ? traceRepContribution(t.upW, t.downW) : 0;
        contributions.set(t.id, c);
        scoreByUser.set(t.userId, (scoreByUser.get(t.userId) ?? 0) + c);
      }

      let adjusted = 0;
      const repByUser = new Map<string, number>();
      for (const u of allUsers) {
        const score = scoreByUser.get(u.id) ?? 0;
        repByUser.set(u.id, roundRep(score));
        const delta = score - u.repScore;
        if (Math.abs(delta) >= EPS) {
          adjusted++;
          await tx
            .insert(reputationEvents)
            .values({ userId: u.id, delta, reason: "recompute", createdAt: now });
          await tx
            .update(users)
            .set({ repScore: score, reputation: roundRep(score) })
            .where(eq(users.id, u.id));
        } else {
          // Keep the integer cache consistent even when the exact score did not move.
          await tx
            .update(users)
            .set({ reputation: roundRep(u.repScore) })
            .where(and(eq(users.id, u.id), sql`${users.reputation} <> ${roundRep(u.repScore)}`));
        }
      }

      for (const batch of chunked(allTraces, 500)) {
        if (batch.length === 0) continue;
        const values = sql.join(
          batch.map((t) => {
            const s = scoresFor(t, repByUser.get(t.userId) ?? 0, now);
            return sql`(${t.id}, ${s.quality}::float8, ${s.topScore}::float8, ${s.hotScore}::float8, ${contributions.get(t.id) ?? 0}::float8)`;
          }),
          sql`, `,
        );
        await tx.execute(sql`
          update traces as t set quality = v.quality, top_score = v.top, hot_score = v.hot, rep_contribution = v.contrib
          from (values ${values}) as v(id, quality, top, hot, contrib) where t.id = v.id`);
      }
      return { users: allUsers.length, traces: allTraces.length, adjusted };
    });
  }

  /** Recomputes hot_score for recently published traces (every 15 minutes). */
  async function refreshHotScores(): Promise<number> {
    const now = clock.now();
    const since = new Date(now.getTime() - RANKING.hot.refreshWindowDays * 86_400_000);
    const rows = await db
      .select({
        id: traces.id,
        upW: traces.upW,
        downW: traces.downW,
        publishedAt: traces.publishedAt,
        contentScore: traces.contentScore,
        contentConfidence: traces.contentConfidence,
        authorRep: users.reputation,
      })
      .from(traces)
      .innerJoin(users, eq(users.id, traces.userId))
      .where(and(eq(traces.status, "published"), gt(traces.publishedAt, since)));
    await writeScores(
      db,
      rows.map((r) => ({ id: r.id, ...scoresFor(r, r.authorRep, now) })),
    );
    return rows.length;
  }

  /** Voids votes (by voter and/or trace) and re-derives the affected traces. Returns affected trace ids. */
  async function voidVotes(
    tx: Executor,
    where: { voterId?: string; traceId?: string },
  ): Promise<string[]> {
    if (!where.voterId && !where.traceId) throw badRequest("voterId or traceId required");
    const conds = [isNull(traceVotes.voidedAt)];
    if (where.voterId) conds.push(eq(traceVotes.userId, where.voterId));
    if (where.traceId) conds.push(eq(traceVotes.traceId, where.traceId));
    const rows = await tx
      .update(traceVotes)
      .set({ voidedAt: clock.now() })
      .where(and(...conds))
      .returning({ traceId: traceVotes.traceId });
    const ids = [...new Set(rows.map((r) => r.traceId))];
    await recountTraces(tx, ids, "vote_void");
    return ids;
  }

  return {
    vote,
    unvote,
    recomputeAll,
    refreshHotScores,
    // Internal building blocks used by other services inside their transactions.
    syncTraceStanding,
    releaseTraceStanding,
    recountTraces,
    applyRepDelta,
    refreshAuthorScores,
    voidVotes,
  };
}
