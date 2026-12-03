/**
 * Credit for published Traces Code traces (docs/plans/AGENT_PLAN.md §9) and credit flags (§10).
 *
 * Both credit rates (input and output) are 10 USD per 1M counted tokens unless a test says
 * otherwise, i.e. 10 micro-USD per token, so a session the gateway served 1000 input + 200 output
 * tokens earns 12 000 micro-USD.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../src/db/migrations.js";
import { schema } from "../src/index.js";
import {
  bpsOf,
  CREDIT_FLAG_SEVERITY,
  CREDIT_RULES,
  clawbackAmount,
  countedTokens,
  creditEarningOn,
  earnForTrace,
  effectiveDebt,
  grossCredit,
  planEarn,
  takeFromLots,
} from "../src/services/credit.js";
import type { SettingsPatch } from "../src/services/inference.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  sourceKey,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

const DAY = 86_400_000;
const RATE_USD = 10;

type V = { userId: string; role: "user" | "admin" };

let t: TestContext;
let admin: V;
let alice: V;
let bob: V;

beforeEach(async () => {
  t = await createTestContext();
  admin = { userId: (await createUser(t, "root", { admin: true })).id, role: "admin" };
  alice = { userId: (await createUser(t, "alice")).id, role: "user" };
  bob = { userId: (await createUser(t, "bob")).id, role: "user" };
});
afterEach(() => t.close());

// ------------------------------------------------------------------ helpers

async function enableCredit(patch: SettingsPatch = {}) {
  await t.services.inferenceAdmin.updateSettings(admin, {
    creditInputUsdPerMtok: RATE_USD,
    creditOutputUsdPerMtok: RATE_USD,
    ...patch,
  });
}

/** The gateway recording one request for a session (`key` is the raw session key). */
function serve(
  userId: string,
  key: string,
  input: number,
  output: number,
  opts: { status?: "ok" | "error" | "aborted"; cost?: number; session?: string | null } = {},
) {
  return t.services.inference.recordUsage({
    userId,
    modelId: "m",
    providerId: null,
    keyId: null,
    sessionKey: opts.session === undefined ? sourceKey(key) : opts.session,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: 5000,
    cacheWriteTokens: 300,
    costMicros: opts.cost ?? 0,
    status: opts.status ?? "ok",
    httpStatus: 200,
    durationMs: 5,
    startedAt: t.clock.now(),
  });
}

/** Uploads a Traces Code session claiming `input`/`output` tokens; returns the trace id. */
async function upload(
  userId: string,
  key: string,
  tokens: { input: number; output: number },
  opts: { publish?: boolean; agent?: "traces-code" | "claude-code"; reply?: string } = {},
): Promise<string> {
  const agent = opts.agent ?? "traces-code";
  const r = await uploadTrace(t, userId, makeTrace({ agent, tokens, reply: opts.reply }), {
    agent,
    key,
    publish: opts.publish,
  });
  return r.traceId;
}

const publish = (id: string, v: V) => t.services.traces.publish(id, v, { acceptCc0: true });
const unpublish = (id: string, v: V) => t.services.traces.unpublish(id, v);

/** Served and published in one go: 1000 in + 200 out = 12 000 micro-USD. */
async function earnSession(v: V, key: string, tokens = { input: 1000, output: 200 }) {
  await serve(v.userId, key, tokens.input, tokens.output);
  return upload(v.userId, key, tokens, { publish: true });
}

const events = (userId: string) =>
  t.db
    .select()
    .from(schema.inferenceCreditEvents)
    .where(eq(schema.inferenceCreditEvents.userId, userId))
    .orderBy(schema.inferenceCreditEvents.id);
const lots = (userId: string) =>
  t.db
    .select()
    .from(schema.inferenceCreditLots)
    .where(eq(schema.inferenceCreditLots.userId, userId))
    .orderBy(schema.inferenceCreditLots.createdAt, schema.inferenceCreditLots.id);
const flags = (userId: string) =>
  t.db
    .select()
    .from(schema.inferenceCreditFlags)
    .where(eq(schema.inferenceCreditFlags.userId, userId))
    .orderBy(schema.inferenceCreditFlags.firstSeenAt, schema.inferenceCreditFlags.id);
async function debtRow(userId: string) {
  const [r] = await t.db
    .select()
    .from(schema.inferenceCreditDebts)
    .where(eq(schema.inferenceCreditDebts.userId, userId));
  return r ?? null;
}
const state = (userId: string) => t.services.inference.userState(userId);
const kinds = async (userId: string) => (await events(userId)).map((e) => e.kind);
async function balance(userId: string) {
  return (await state(userId))!.creditMicros;
}
async function usage(userId: string) {
  return (await t.services.inference.usageFor(userId))!.credit;
}
async function windows(userId: string) {
  return t.db
    .select()
    .from(schema.inferenceUsageWindows)
    .where(eq(schema.inferenceUsageWindows.userId, userId));
}

/** Leaves `userId` with `micros` of debt: earn 12 000, spend it all, then delete the trace. */
async function makeDebt(v: V, key: string) {
  const id = await earnSession(v, key);
  await serve(v.userId, "spend", 0, 0, { cost: 12_000, session: null });
  expect(await balance(v.userId)).toBe(0);
  await t.services.traces.delete(id, v);
  return id;
}

// ------------------------------------------------------------------ pure helpers

describe("pure helpers", () => {
  it("counts min(claimed, verified) per token type, and nothing without verified totals", () => {
    const v = { inputTokens: 500, outputTokens: 100 };
    expect(countedTokens({ inputTokens: 1000, outputTokens: 200 }, v)).toEqual({
      input: 500,
      output: 100,
    });
    expect(countedTokens({ inputTokens: 100, outputTokens: 20 }, v)).toEqual({
      input: 100,
      output: 20,
    });
    expect(countedTokens({ inputTokens: null, outputTokens: 30 }, v)).toEqual({
      input: 0,
      output: 30,
    });
    // Each type is bounded on its own: claimed output beyond verified output doesn't borrow the
    // unclaimed verified input (a combined min would have counted 600 here).
    expect(countedTokens({ inputTokens: 100, outputTokens: 500 }, v)).toEqual({
      input: 100,
      output: 100,
    });
    expect(countedTokens({ inputTokens: 1000, outputTokens: 200 }, null)).toEqual({
      input: 0,
      output: 0,
    });
    expect(countedTokens({ inputTokens: -5, outputTokens: Number.NaN }, v)).toEqual({
      input: 0,
      output: 0,
    });
  });

  it("is on when either rate is positive", () => {
    expect(creditEarningOn({ inputMicrosPerMtok: null, outputMicrosPerMtok: null })).toBe(false);
    expect(creditEarningOn({ inputMicrosPerMtok: 0, outputMicrosPerMtok: 0 })).toBe(false);
    expect(creditEarningOn({ inputMicrosPerMtok: 1, outputMicrosPerMtok: null })).toBe(true);
    expect(creditEarningOn({ inputMicrosPerMtok: null, outputMicrosPerMtok: 1 })).toBe(true);
  });

  it("adds the input and output amounts, then floors once, exactly even for huge numbers", () => {
    const same = (r: number | null) => ({ inputMicrosPerMtok: r, outputMicrosPerMtok: r });
    const tok = (input: number, output: number) => ({ input, output });
    expect(grossCredit(same(10_000_000), tok(1000, 200))).toBe(12_000);
    expect(grossCredit(same(3_000_000), tok(300, 33))).toBe(999); // 999.000 exactly
    expect(grossCredit(same(3_333_333), tok(1, 0))).toBe(3); // 3.333333 → 3
    expect(grossCredit(same(999_999), tok(1, 0))).toBe(0);
    expect(grossCredit(same(null), tok(1000, 0))).toBe(0);
    expect(grossCredit(same(0), tok(1000, 0))).toBe(0);
    expect(grossCredit(same(15_000_000), tok(0, 0))).toBe(0);
    // Different rates: 1000 × $3 + 200 × $15 per 1M = 3000 + 3000 micro-USD.
    const split = { inputMicrosPerMtok: 3_000_000, outputMicrosPerMtok: 15_000_000 };
    expect(grossCredit(split, tok(1000, 200))).toBe(6000);
    // Only one rate set: the other type earns nothing.
    expect(
      grossCredit({ inputMicrosPerMtok: null, outputMicrosPerMtok: 15_000_000 }, tok(1000, 200)),
    ).toBe(3000);
    expect(
      grossCredit({ inputMicrosPerMtok: 3_000_000, outputMicrosPerMtok: 0 }, tok(1000, 200)),
    ).toBe(3000);
    // One floor of the sum, not one per type: 0.5 + 0.5 micro-USD = 1, not 0 + 0.
    expect(
      grossCredit({ inputMicrosPerMtok: 500_000, outputMicrosPerMtok: 500_000 }, tok(1, 1)),
    ).toBe(1);
    // 15 USD/Mtok × 10^12 tokens = 15 000 000 000 000 micro-USD, beyond 2^53 / 1e6 precision.
    expect(grossCredit(same(15_000_000), tok(1_000_000_000_000, 0))).toBe(15_000_000_000_000);
    expect(grossCredit(same(15_000_000), tok(500_000_000_000, 500_000_000_000))).toBe(
      15_000_000_000_000,
    );
  });

  it("rounds clawback shares half up", () => {
    expect(bpsOf(30, 500)).toBe(2); // 1.5
    expect(bpsOf(10, 500)).toBe(1); // 0.5
    expect(bpsOf(9, 500)).toBe(0); // 0.45
    expect(bpsOf(3, 5000)).toBe(2); // 1.5
    expect(bpsOf(12_000, 500)).toBe(600);
    expect(bpsOf(12_345, 5000)).toBe(6173); // 6172.5
    expect(bpsOf(0, 5000)).toBe(0);
    expect(bpsOf(5, 10_000)).toBe(5);
  });

  it("caps clawbacks at what the session earned", () => {
    expect(clawbackAmount("unpublish", 12_000, 0)).toBe(600);
    expect(clawbackAmount("delete", 12_000, 600)).toBe(6000);
    expect(clawbackAmount("moderation", 12_000, 6600)).toBe(5400);
    expect(clawbackAmount("unpublish", 12_000, 11_800)).toBe(200);
    expect(clawbackAmount("unpublish", 12_000, 12_000)).toBe(0);
    expect(clawbackAmount("delete", 12_000, 13_000)).toBe(0);
    expect(clawbackAmount("moderation", 0, 0)).toBe(0);
  });

  it("plans grants: trace cap, earned so far, week cap, debt first, balance cap", () => {
    const base = {
      gross: 10_000,
      maxPerTrace: null,
      earnedSoFar: 0,
      maxPerWeek: null,
      earnedThisWeek: 0,
      debt: 0,
      balance: 0,
      maxBalance: null,
    };
    expect(planEarn(base)).toEqual({ owed: 10_000, repay: 0, lot: 10_000, granted: 10_000 });
    expect(planEarn({ ...base, maxPerTrace: 4000 })).toMatchObject({ owed: 4000, granted: 4000 });
    expect(planEarn({ ...base, earnedSoFar: 7000 })).toMatchObject({ owed: 3000, lot: 3000 });
    expect(planEarn({ ...base, maxPerTrace: 4000, earnedSoFar: 7000 })).toMatchObject({
      owed: 0,
      granted: 0,
    });
    expect(planEarn({ ...base, maxPerWeek: 5000, earnedThisWeek: 2000 })).toMatchObject({
      owed: 10_000,
      lot: 3000,
      granted: 3000,
    });
    expect(planEarn({ ...base, maxPerWeek: 5000, earnedThisWeek: 9000 }).granted).toBe(0);
    expect(planEarn({ ...base, debt: 2500 })).toEqual({
      owed: 10_000,
      repay: 2500,
      lot: 7500,
      granted: 10_000,
    });
    expect(planEarn({ ...base, debt: 25_000 })).toEqual({
      owed: 10_000,
      repay: 10_000,
      lot: 0,
      granted: 10_000,
    });
    // The balance cap limits the new lot only; repayment is never capped by it.
    expect(planEarn({ ...base, debt: 2000, balance: 9000, maxBalance: 10_000 })).toEqual({
      owed: 10_000,
      repay: 2000,
      lot: 1000,
      granted: 3000,
    });
    expect(planEarn({ ...base, balance: 12_000, maxBalance: 10_000 }).granted).toBe(0);
  });

  it("splits amounts across lots in order", () => {
    const l = [
      { id: "a", remainingMicros: 300 },
      { id: "b", remainingMicros: 0 },
      { id: "c", remainingMicros: 500 },
    ];
    expect(takeFromLots(l, 600)).toEqual({
      takes: [
        { lot: l[0], take: 300 },
        { lot: l[2], take: 300 },
      ],
      taken: 600,
    });
    expect(takeFromLots(l, 1000).taken).toBe(800);
    expect(takeFromLots(l, 0)).toEqual({ takes: [], taken: 0 });
  });

  it("treats debt unchanged for 15 days as 0", () => {
    const changedAt = new Date("2026-11-01T00:00:00Z");
    const row = { debtMicros: 500, changedAt };
    expect(effectiveDebt(row, new Date(changedAt.getTime() + 15 * DAY - 1))).toBe(500);
    expect(effectiveDebt(row, new Date(changedAt.getTime() + 15 * DAY))).toBe(0);
    expect(effectiveDebt(null, changedAt)).toBe(0);
    expect(effectiveDebt({ debtMicros: 0, changedAt }, changedAt)).toBe(0);
  });

  it("documents the fixed rules", () => {
    expect(CREDIT_RULES).toMatchObject({
      expiryDays: 30,
      debtForgivenessDays: 15,
      sessionTotalsRetentionDays: 180,
      clawbackBps: { unpublish: 500, delete: 5000, moderation: 10_000 },
      flags: {
        repeatUnpublishSameTrace: 2,
        repeatUnpublishUser: 3,
        repeatUnpublishWindowDays: 30,
        repeatDebtForgiven: 2,
        repeatDebtForgivenWindowDays: 90,
      },
    });
    expect(CREDIT_FLAG_SEVERITY).toEqual({
      delete_after_credit: "warn",
      spent_then_clawed: "warn",
      debt_forgiven: "high",
      repeat_unpublish: "warn",
      repeat_debt_forgiven: "high",
    });
  });
});

// ------------------------------------------------------------------ earning

describe("earning", () => {
  beforeEach(() => enableCredit());

  it("grants min(claimed, verified) as a 30-day lot when a draft is published", async () => {
    await serve(alice.userId, "traces-code:s1", 600, 100);
    await serve(alice.userId, "traces-code:s1", 400, 100, { status: "aborted" });
    const id = await upload(alice.userId, "traces-code:s1", { input: 1000, output: 200 });
    expect(await events(alice.userId)).toEqual([]); // a draft earns nothing
    const now = t.clock.now();
    await publish(id, alice);
    const [lot] = await lots(alice.userId);
    expect(lot).toMatchObject({
      source: "earned",
      traceId: id,
      sourceKeyHash: sourceKey("traces-code:s1"),
      amountMicros: 12_000,
      remainingMicros: 12_000,
      expiresAt: new Date(now.getTime() + 30 * DAY),
      revokedAt: null,
    });
    const [ev] = await events(alice.userId);
    expect(ev).toMatchObject({
      kind: "earn",
      traceId: id,
      tokens: 1200,
      inputTokens: 1000,
      outputTokens: 200,
      amountMicros: 12_000,
      lotId: lot!.id,
      actorId: null,
    });
    expect(await balance(alice.userId)).toBe(12_000);
    expect(await usage(alice.userId)).toEqual({
      balanceUsd: 0.012,
      debtUsd: 0,
      nextExpiry: { usd: 0.012, at: new Date(now.getTime() + 30 * DAY).toISOString() },
    });
  });

  it("counts only what the gateway verified when the trace claims more, and vice versa", async () => {
    await serve(alice.userId, "traces-code:a", 500, 100); // verified 600
    const a = await upload(alice.userId, "traces-code:a", { input: 1000, output: 200 });
    await publish(a, alice);
    await serve(alice.userId, "traces-code:b", 5000, 1000); // verified 6000
    const b = await upload(alice.userId, "traces-code:b", { input: 100, output: 20 }); // claims 120
    await publish(b, alice);
    const earned = (await events(alice.userId)).map((e) => [e.traceId, e.tokens, e.amountMicros]);
    expect(earned).toEqual([
      [a, 600, 6000],
      [b, 120, 1200],
    ]);
  });

  it("bounds input and output by their own verified totals", async () => {
    // Verified 500 input + 100 output; the trace claims 100 input + 500 output. A combined min
    // would count 600; per type it is min(100, 500) + min(500, 100) = 200.
    await serve(alice.userId, "traces-code:s", 500, 100);
    await upload(alice.userId, "traces-code:s", { input: 100, output: 500 }, { publish: true });
    expect((await events(alice.userId))[0]).toMatchObject({
      tokens: 200,
      inputTokens: 100,
      outputTokens: 100,
      amountMicros: 2000,
    });
  });

  it("earns the input and output amounts at their own rates, added together", async () => {
    // $3 per 1M input, $15 per 1M output: 1000 × 3 + 200 × 15 = 6000 micro-USD.
    await enableCredit({ creditInputUsdPerMtok: 3, creditOutputUsdPerMtok: 15 });
    const id = await earnSession(alice, "traces-code:s");
    expect((await events(alice.userId))[0]).toMatchObject({
      traceId: id,
      tokens: 1200,
      inputTokens: 1000,
      outputTokens: 200,
      amountMicros: 6000,
    });
    // An update earns only the new amount: verified now 1500 + 300 → 4500 + 4500 = 9000 total.
    await serve(alice.userId, "traces-code:s", 500, 100);
    await upload(alice.userId, "traces-code:s", { input: 1500, output: 300 }, { publish: true });
    expect((await events(alice.userId)).map((e) => e.amountMicros)).toEqual([6000, 3000]);
  });

  it("earns from one token type when only that rate is set", async () => {
    await enableCredit({ creditInputUsdPerMtok: null, creditOutputUsdPerMtok: 15 });
    await earnSession(alice, "traces-code:out"); // 200 × 15
    await enableCredit({ creditInputUsdPerMtok: 3, creditOutputUsdPerMtok: 0 });
    await earnSession(alice, "traces-code:in"); // 1000 × 3
    expect((await events(alice.userId)).map((e) => [e.tokens, e.amountMicros])).toEqual([
      [1200, 3000],
      [1200, 3000],
    ]);
    // Input-only rate, output-only session: nothing to earn, no event.
    await earnSession(alice, "traces-code:none", { input: 0, output: 500 });
    expect(await events(alice.userId)).toHaveLength(2);
  });

  it("counts uncached input and output only; error rows and session-less requests verify nothing", async () => {
    await serve(alice.userId, "traces-code:s", 100, 50); // cache tokens are ignored
    await serve(alice.userId, "traces-code:s", 9000, 9000, { status: "error" });
    await serve(alice.userId, "traces-code:s", 9000, 9000, { session: null });
    const [totals] = await t.db.select().from(schema.inferenceSessionTotals);
    expect(totals).toMatchObject({
      userId: alice.userId,
      sessionKey: sourceKey("traces-code:s"),
      inputTokens: 100,
      outputTokens: 50,
      requestCount: 1,
    });
    await upload(
      alice.userId,
      "traces-code:s",
      { input: 10_000, output: 10_000 },
      { publish: true },
    );
    expect((await events(alice.userId))[0]).toMatchObject({ tokens: 150, amountMicros: 1500 });
  });

  it("earns nothing for other agents, other users' sessions, missing or old totals, or with earning off", async () => {
    // Another agent's trace, even with totals for its key.
    await serve(alice.userId, "claude-code:x", 1000, 200);
    await upload(
      alice.userId,
      "claude-code:x",
      { input: 1000, output: 200 },
      {
        agent: "claude-code",
        publish: true,
      },
    );
    // A session the gateway served for bob, uploaded by alice.
    await serve(bob.userId, "traces-code:shared", 1000, 200);
    await upload(
      alice.userId,
      "traces-code:shared",
      { input: 1000, output: 200 },
      { publish: true },
    );
    // No gateway totals at all.
    await upload(alice.userId, "traces-code:none", { input: 1000, output: 200 }, { publish: true });
    // Totals whose last request is 180 days old (reads ignore them before cleanup prunes).
    await serve(alice.userId, "traces-code:old", 1000, 200);
    t.clock.advanceDays(180);
    await upload(alice.userId, "traces-code:old", { input: 1000, output: 200 }, { publish: true });
    expect(await events(alice.userId)).toEqual([]);
    expect(await events(bob.userId)).toEqual([]);

    // Earning switched off.
    await t.services.inferenceAdmin.updateSettings(admin, {
      creditInputUsdPerMtok: null,
      creditOutputUsdPerMtok: 0,
    });
    await serve(alice.userId, "traces-code:off", 1000, 200);
    await upload(alice.userId, "traces-code:off", { input: 1000, output: 200 }, { publish: true });
    expect(await events(alice.userId)).toEqual([]);
    expect(await t.db.select().from(schema.inferenceCreditDebts)).toEqual([]); // no lock taken
  });

  it("earns when processing an upload that goes live as published", async () => {
    await serve(alice.userId, "traces-code:s", 1000, 200);
    const id = await upload(
      alice.userId,
      "traces-code:s",
      { input: 1000, output: 200 },
      {
        publish: true,
      },
    );
    expect(await kinds(alice.userId)).toEqual(["earn"]);
    expect((await events(alice.userId))[0]!.traceId).toBe(id);
  });

  it("earns only new tokens when an update goes live (pending publish, publish: true re-upload)", async () => {
    const id = await earnSession(alice, "traces-code:s"); // 1200 counted
    await serve(alice.userId, "traces-code:s", 500, 300); // verified 2000
    // A plain re-upload of a published trace waits for review and earns nothing yet.
    await upload(alice.userId, "traces-code:s", { input: 1500, output: 500 }, { reply: "two" });
    expect(await kinds(alice.userId)).toEqual(["earn"]);
    await t.services.traces.publishPendingRevision(id, alice);
    expect((await events(alice.userId)).map((e) => [e.tokens, e.amountMicros])).toEqual([
      [1200, 12_000],
      [2000, 8000],
    ]);
    // A publish: true re-upload goes live at once and earns its new tokens.
    await serve(alice.userId, "traces-code:s", 100, 0);
    await upload(
      alice.userId,
      "traces-code:s",
      { input: 1600, output: 500 },
      {
        publish: true,
        reply: "three",
      },
    );
    expect((await events(alice.userId)).at(-1)).toMatchObject({ tokens: 2100, amountMicros: 1000 });
    expect(await balance(alice.userId)).toBe(21_000);
  });

  it("does not earn when a pending revision goes live on a draft", async () => {
    await serve(alice.userId, "traces-code:s", 1000, 200);
    const id = await upload(alice.userId, "traces-code:s", { input: 1000, output: 200 });
    // Drafts take re-uploads as live revisions; nothing is pending, nothing is earned.
    await upload(alice.userId, "traces-code:s", { input: 1000, output: 200 }, { reply: "two" });
    expect((await t.services.traces.get(id, alice)).trace.status).toBe("draft");
    expect(await events(alice.userId)).toEqual([]);
  });

  it("never earns again for republishing the same tokens", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await unpublish(id, alice);
    await publish(id, alice);
    await unpublish(id, alice);
    await publish(id, alice);
    expect(await kinds(alice.userId)).toEqual(["earn", "clawback_unpublish", "clawback_unpublish"]);
  });

  it("never earns twice for a session that is deleted and uploaded again", async () => {
    const first = await earnSession(alice, "traces-code:s");
    await t.services.traces.delete(first, alice);
    const second = await upload(
      alice.userId,
      "traces-code:s",
      { input: 1000, output: 200 },
      {
        publish: true,
      },
    );
    expect(second).not.toBe(first);
    expect(await kinds(alice.userId)).toEqual(["earn", "clawback_delete"]);
    // New tokens on the re-uploaded session still earn, just the new ones.
    await serve(alice.userId, "traces-code:s", 100, 0);
    await upload(
      alice.userId,
      "traces-code:s",
      { input: 1100, output: 200 },
      {
        publish: true,
        reply: "two",
      },
    );
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "earn",
      traceId: second,
      tokens: 1300,
      amountMicros: 1000,
    });
  });

  it("pays new accounts their share; old accounts and the default setting earn in full", async () => {
    await enableCredit({ newAccountMinGithubAgeDays: 30, newAccountCreditEarnPercent: 25 });
    // alice's GitHub age is unknown, so she counts as new: 25% of 12 000.
    await t.db
      .update(schema.users)
      .set({ githubCreatedAt: null })
      .where(eq(schema.users.id, alice.userId));
    await earnSession(alice, "traces-code:new");
    expect(await balance(alice.userId)).toBe(3000);
    // bob's GitHub account is 400 days old.
    await earnSession(bob, "traces-code:old");
    expect(await balance(bob.userId)).toBe(12_000);
    // 0% earns nothing, and the session still publishes.
    await t.services.inferenceAdmin.updateSettings(admin, { newAccountCreditEarnPercent: 0 });
    const id = await earnSession(alice, "traces-code:zero");
    expect(await balance(alice.userId)).toBe(3000);
    const [trace] = await t.db.select().from(schema.traces).where(eq(schema.traces.id, id));
    expect(trace!.status).toBe("published");
    // 100% (the default) is today's behaviour for everyone.
    await t.services.inferenceAdmin.updateSettings(admin, { newAccountCreditEarnPercent: 100 });
    await earnSession(alice, "traces-code:full");
    expect(await balance(alice.userId)).toBe(15_000);
  });

  it("caps what one session can earn in total", async () => {
    await enableCredit({ creditMaxPerTraceUsd: 0.005 });
    const id = await earnSession(alice, "traces-code:s");
    expect((await events(alice.userId))[0]!.amountMicros).toBe(5000);
    await serve(alice.userId, "traces-code:s", 5000, 0);
    await upload(
      alice.userId,
      "traces-code:s",
      { input: 6000, output: 200 },
      {
        publish: true,
        reply: "two",
      },
    );
    expect(await kinds(alice.userId)).toEqual(["earn"]);
    expect((await t.services.traces.get(id, alice)).trace.status).toBe("published");
  });

  it("caps grants per rolling week; the capped-out part can be earned later", async () => {
    await enableCredit({ creditMaxPerWeekUsd: 0.01 });
    const a = await earnSession(alice, "traces-code:a"); // owed 12 000, capped to 10 000
    const b = await earnSession(alice, "traces-code:b"); // nothing left this week
    expect((await events(alice.userId)).map((e) => [e.traceId, e.amountMicros])).toEqual([
      [a, 10_000],
    ]);
    t.clock.advanceDays(7);
    // A new live revision of b earns once the week has rolled; the earlier grant no longer counts.
    await unpublish(b, alice); // b never earned: no clawback
    await publish(b, alice);
    expect((await events(alice.userId)).map((e) => [e.kind, e.traceId, e.amountMicros])).toEqual([
      ["earn", a, 10_000],
      ["earn", b, 10_000],
    ]);
  });

  it("limits the new lot to the balance cap, counting only what was granted", async () => {
    await enableCredit({ creditMaxBalanceUsd: 0.015 });
    await earnSession(alice, "traces-code:a"); // 12 000
    t.clock.advanceHours(1);
    const b = await earnSession(alice, "traces-code:b"); // room for 3000 of 12 000
    expect((await lots(alice.userId)).map((l) => l.amountMicros)).toEqual([12_000, 3000]);
    expect((await events(alice.userId)).at(-1)).toMatchObject({ traceId: b, amountMicros: 3000 });
    // Spending makes room; the next live revision of b earns the rest it is owed.
    await serve(alice.userId, "spend", 0, 0, { cost: 15_000, session: null });
    await unpublish(b, alice); // takes 5% of 3000 = 150 (from an empty balance: debt)
    await publish(b, alice);
    const last = (await events(alice.userId)).slice(-2);
    expect(last.map((e) => [e.kind, e.amountMicros])).toEqual([
      ["earn", 9000],
      ["debt_repaid", 150],
    ]);
    expect(await balance(alice.userId)).toBe(8850);
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 0 });
  });

  it("repays debt before creating a lot", async () => {
    await makeDebt(alice, "traces-code:a"); // 6000 debt
    expect(await usage(alice.userId)).toMatchObject({ balanceUsd: 0, debtUsd: 0.006 });
    await serve(alice.userId, "traces-code:b", 500, 0); // 5000: all of it repays
    await upload(alice.userId, "traces-code:b", { input: 500, output: 0 }, { publish: true });
    expect((await events(alice.userId)).slice(-2)).toMatchObject([
      { kind: "earn", amountMicros: 5000, lotId: null, tokens: 500 },
      { kind: "debt_repaid", amountMicros: 5000 },
    ]);
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 1000 });
    expect(await balance(alice.userId)).toBe(0);
    await serve(alice.userId, "traces-code:c", 300, 0); // 3000: 1000 repays, 2000 lot
    await upload(alice.userId, "traces-code:c", { input: 300, output: 0 }, { publish: true });
    expect((await events(alice.userId)).slice(-2)).toMatchObject([
      { kind: "earn", amountMicros: 3000 },
      { kind: "debt_repaid", amountMicros: 1000 },
    ]);
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 0 });
    expect(await balance(alice.userId)).toBe(2000);
  });

  it("grants once when the same revision is published concurrently", async () => {
    await serve(alice.userId, "traces-code:s", 1000, 200);
    const id = await upload(alice.userId, "traces-code:s", { input: 1000, output: 200 });
    const results = await Promise.allSettled([publish(id, alice), publish(id, alice)]);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    // Two transactions racing the earn hook directly also grant once.
    await Promise.all([
      t.db.transaction((tx) => earnForTrace(tx, id, t.clock.now())),
      t.db.transaction((tx) => earnForTrace(tx, id, t.clock.now())),
    ]);
    expect(await kinds(alice.userId)).toEqual(["earn"]);
    expect(await balance(alice.userId)).toBe(12_000);
  });
});

// ------------------------------------------------------------------ spending

describe("spending", () => {
  beforeEach(() => enableCredit());

  async function grant(usd: number, days: number) {
    return (await t.services.creditAdmin.grant(admin, alice.userId, { usd, expiresInDays: days }))
      .lotId;
  }

  it("spends credit before the windows, soonest-expiring lots first, across lots", async () => {
    const later = await grant(0.005, 20); // 5000
    const sooner = await grant(0.003, 10); // 3000
    const r1 = await serve(alice.userId, "traces-code:s", 10, 10, { cost: 2000 });
    expect(r1).toEqual({ creditMicros: 2000, duplicate: false });
    let ls = await lots(alice.userId);
    expect(Object.fromEntries(ls.map((l) => [l.id, l.remainingMicros]))).toEqual({
      [later]: 5000,
      [sooner]: 1000,
    });
    expect(await windows(alice.userId)).toEqual([]); // fully paid from credit: no window opens

    await serve(alice.userId, "traces-code:s", 10, 10, { cost: 4000 }); // 1000 + 3000
    ls = await lots(alice.userId);
    expect(Object.fromEntries(ls.map((l) => [l.id, l.remainingMicros]))).toEqual({
      [later]: 2000,
      [sooner]: 0,
    });

    // Partial: 2000 from credit, 1500 to both windows.
    const r3 = await serve(alice.userId, "traces-code:s", 10, 10, { cost: 3500 });
    expect(r3).toEqual({ creditMicros: 2000, duplicate: false });
    expect((await windows(alice.userId)).map((w) => [w.kind, w.spentMicros]).sort()).toEqual([
      ["5h", 1500],
      ["week", 1500],
    ]);
    const rows = await t.db
      .select()
      .from(schema.inferenceUsage)
      .where(eq(schema.inferenceUsage.userId, alice.userId))
      .orderBy(schema.inferenceUsage.id);
    expect(rows.map((r) => [r.costMicros, r.creditMicros])).toEqual([
      [2000, 2000],
      [4000, 4000],
      [3500, 2000],
    ]);
    expect(await balance(alice.userId)).toBe(0);
    // Credit used up: back on the windows only.
    await serve(alice.userId, "traces-code:s", 10, 10, { cost: 100 });
    expect((await windows(alice.userId)).map((w) => w.spentMicros)).toEqual([1600, 1600]);
    const recent = await t.services.inference.recentUsageByModel(alice.userId);
    expect(recent[0]).toMatchObject({ costMicros: 9600, creditMicros: 8000 });
  });

  it("never spends expired or revoked lots", async () => {
    await grant(0.001, 1);
    const revoked = await grant(0.002, 30);
    await t.services.creditAdmin.revoke(admin, alice.userId, { lotId: revoked });
    t.clock.advanceDays(1); // the 1-day lot is expired now (cleanup hasn't run)
    expect(await balance(alice.userId)).toBe(0);
    expect((await serve(alice.userId, "x", 1, 1, { cost: 500 })).creditMicros).toBe(0);
    expect((await windows(alice.userId)).map((w) => w.spentMicros)).toEqual([500, 500]);
  });

  it("accumulates verified session totals from ok and aborted requests", async () => {
    const t0 = t.clock.now();
    await serve(alice.userId, "traces-code:s", 100, 10);
    t.clock.advanceHours(1);
    await serve(alice.userId, "traces-code:s", 200, 20, { status: "aborted" });
    await serve(alice.userId, "traces-code:s", 999, 999, { status: "error" });
    await serve(bob.userId, "traces-code:s", 7, 7);
    const rows = await t.db
      .select()
      .from(schema.inferenceSessionTotals)
      .orderBy(schema.inferenceSessionTotals.userId);
    const mine = rows.find((r) => r.userId === alice.userId)!;
    expect(mine).toMatchObject({
      inputTokens: 300,
      outputTokens: 30,
      requestCount: 2,
      firstAt: t0,
      lastAt: t.clock.now(),
    });
    expect(rows.find((r) => r.userId === bob.userId)).toMatchObject({ inputTokens: 7 });
  });

  it("reports spendable credit in the user state and the usage response", async () => {
    const now = t.clock.now();
    await grant(0.002, 10);
    await grant(0.003, 5);
    expect(await balance(alice.userId)).toBe(5000);
    expect(await usage(alice.userId)).toEqual({
      balanceUsd: 0.005,
      debtUsd: 0,
      nextExpiry: { usd: 0.003, at: new Date(now.getTime() + 5 * DAY).toISOString() },
    });
  });
});

// ------------------------------------------------------------------ clawbacks

describe("clawbacks", () => {
  beforeEach(() => enableCredit());

  it("takes 5% on every owner unpublish; republishing never restores it", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await unpublish(id, alice);
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "clawback_unpublish",
      traceId: id,
      amountMicros: 600,
      fromCreditMicros: 600,
      toDebtMicros: 0,
    });
    await publish(id, alice);
    await unpublish(id, alice);
    expect(await balance(alice.userId)).toBe(10_800);
    expect(await kinds(alice.userId)).toEqual(["earn", "clawback_unpublish", "clawback_unpublish"]);
  });

  it("never takes back more than the session earned in total", async () => {
    const first = await earnSession(alice, "traces-code:s");
    await t.services.traces.delete(first, alice); // 6000
    const id = await upload(
      alice.userId,
      "traces-code:s",
      { input: 1000, output: 200 },
      {
        publish: true,
      },
    );
    for (let i = 0; i < 10; i++) {
      await unpublish(id, alice);
      await publish(id, alice);
    }
    await unpublish(id, alice); // ceiling reached: recorded with 0
    const claws = (await events(alice.userId)).filter((e) => e.kind.startsWith("clawback"));
    expect(claws.map((e) => e.amountMicros)).toEqual([6000, ...Array(10).fill(600), 0]);
    expect(claws.reduce((s, e) => s + e.amountMicros, 0)).toBe(12_000);
    expect(await balance(alice.userId)).toBe(0);
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 0 });
    // Moderator removal now has nothing left to take.
    await t.services.moderation.remove(id, admin, "spam");
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "clawback_moderation",
      amountMicros: 0,
    });
  });

  it("takes nothing when an admin unpublishes or deletes someone else's trace", async () => {
    const a = await earnSession(alice, "traces-code:a");
    const b = await earnSession(alice, "traces-code:b");
    await unpublish(a, admin);
    await t.services.traces.delete(b, admin);
    expect(await kinds(alice.userId)).toEqual(["earn", "earn"]);
    expect(await flags(alice.userId)).toEqual([]);
    expect(await balance(alice.userId)).toBe(24_000);
  });

  it("takes 50% on the owner's delete and flags it", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await t.services.traces.delete(id, alice);
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "clawback_delete",
      traceId: id,
      amountMicros: 6000,
      fromCreditMicros: 6000,
    });
    expect(await balance(alice.userId)).toBe(6000);
    // The lot and the history outlive the trace.
    expect((await lots(alice.userId))[0]).toMatchObject({ traceId: id, remainingMicros: 6000 });
  });

  it("takes everything not yet taken back on moderator removal", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await unpublish(id, alice); // 600
    await publish(id, alice);
    await t.services.moderation.remove(id, admin, "malicious", "note");
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "clawback_moderation",
      amountMicros: 11_400,
      fromCreditMicros: 11_400,
      actorId: null,
    });
    expect(await balance(alice.userId)).toBe(0);
    // Removing again is a no-op.
    await t.services.moderation.remove(id, admin, "malicious");
    expect(await kinds(alice.userId)).toEqual([
      "earn",
      "clawback_unpublish",
      "clawback_moderation",
    ]);
    // The owner deleting the removed trace: the ceiling leaves 0, but the delete is recorded.
    await t.services.traces.delete(id, alice);
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "clawback_delete",
      amountMicros: 0,
    });
    expect((await flags(alice.userId)).map((f) => f.kind)).toEqual(["delete_after_credit"]);
    // Deleting again does nothing (content already purged).
    await t.services.traces.delete(id, alice);
    expect(await kinds(alice.userId)).toHaveLength(4);
  });

  it("removal of a quarantined trace claws back; quarantine itself doesn't", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await t.services.moderation.quarantine(id, admin, "check");
    expect(await kinds(alice.userId)).toEqual(["earn"]);
    await t.services.moderation.remove(id, admin, "pii");
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "clawback_moderation",
      amountMicros: 12_000,
    });
  });

  it("takes from the soonest-expiring lots first, then adds the rest to debt", async () => {
    const id = await earnSession(alice, "traces-code:s"); // 12 000, expires in 30 days
    t.clock.advanceDays(1);
    const adminLot = (
      await t.services.creditAdmin.grant(admin, alice.userId, { usd: 0.001, expiresInDays: 2 })
    ).lotId;
    await serve(alice.userId, "spend", 0, 0, { cost: 9000, session: null }); // admin lot first
    expect(
      Object.fromEntries((await lots(alice.userId)).map((l) => [l.source, l.remainingMicros])),
    ).toEqual({ admin: 0, earned: 4000 });
    expect(adminLot).toBeTruthy();
    await t.services.traces.delete(id, alice); // 6000: 4000 from credit, 2000 to debt
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "clawback_delete",
      amountMicros: 6000,
      fromCreditMicros: 4000,
      toDebtMicros: 2000,
    });
    expect(await debtRow(alice.userId)).toMatchObject({
      debtMicros: 2000,
      changedAt: t.clock.now(),
    });
    // Debt never touches the windows (the spend above was paid from credit: none opened).
    expect(await windows(alice.userId)).toEqual([]);
  });

  it("records nothing and takes no lock for traces that never earned", async () => {
    const id = await upload(
      alice.userId,
      "traces-code:s",
      { input: 1, output: 1 },
      {
        publish: true,
      },
    );
    await unpublish(id, alice);
    await t.services.traces.delete(id, alice);
    expect(await events(alice.userId)).toEqual([]);
    expect(await flags(alice.userId)).toEqual([]);
    expect(await debtRow(alice.userId)).toBeNull();
  });
});

// ------------------------------------------------------------------ debt

describe("debt", () => {
  beforeEach(() => enableCredit());

  it("reads as 0 once unchanged for 15 days; cleanup then records the forgiveness", async () => {
    await makeDebt(alice, "traces-code:a");
    const created = t.clock.now();
    t.clock.set(created.getTime() + 15 * DAY - 1);
    expect((await usage(alice.userId)).debtUsd).toBe(0.006);
    let report = await t.services.cleanup.run();
    expect(report.creditDebtsForgiven).toBe(0);

    t.clock.set(created.getTime() + 15 * DAY);
    expect((await usage(alice.userId)).debtUsd).toBe(0); // before cleanup runs
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 6000 });
    report = await t.services.cleanup.run();
    expect(report.creditDebtsForgiven).toBe(1);
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 0, changedAt: t.clock.now() });
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "debt_forgiven",
      amountMicros: 6000,
      actorId: null,
    });
    expect((await t.services.cleanup.run()).creditDebtsForgiven).toBe(0);
  });

  it("restarts the clock on any change (a new clawback, a partial repayment)", async () => {
    await makeDebt(alice, "traces-code:a"); // 6000 at day 0
    t.clock.advanceDays(10);
    // Partial repayment at day 10.
    await serve(alice.userId, "traces-code:b", 100, 0);
    await upload(alice.userId, "traces-code:b", { input: 100, output: 0 }, { publish: true });
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 5000 });
    t.clock.advanceDays(10); // day 20: 10 days unchanged
    expect((await usage(alice.userId)).debtUsd).toBe(0.005);
    await t.services.cleanup.run();
    expect(await kinds(alice.userId)).not.toContain("debt_forgiven");
    // More debt at day 20 (b's delete takes 500 from an empty balance).
    const [b] = (await events(alice.userId)).filter((e) => e.kind === "earn").slice(-1);
    await t.services.traces.delete(b!.traceId!, alice);
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 5500 });
    t.clock.advanceDays(14);
    await t.services.cleanup.run();
    expect((await usage(alice.userId)).debtUsd).toBe(0.0055);
    t.clock.advanceDays(1); // day 35 = 15 days after the last change
    await t.services.cleanup.run();
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "debt_forgiven",
      amountMicros: 5500,
    });
  });

  it("forgives stale debt before earning, so the grant becomes a lot", async () => {
    await makeDebt(alice, "traces-code:a");
    t.clock.advanceDays(16);
    await serve(alice.userId, "traces-code:b", 100, 0);
    await upload(alice.userId, "traces-code:b", { input: 100, output: 0 }, { publish: true });
    expect((await kinds(alice.userId)).slice(-2)).toEqual(["debt_forgiven", "earn"]);
    expect(await balance(alice.userId)).toBe(1000);
    expect((await flags(alice.userId)).map((f) => f.kind)).toContain("debt_forgiven");
  });
});

// ------------------------------------------------------------------ flags

describe("flags", () => {
  beforeEach(() => enableCredit());

  const ofKind = async (userId: string, kind: string) =>
    (await flags(userId)).filter((f) => f.kind === kind);

  it("delete_after_credit: raised when the owner deletes a credited session", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await t.services.traces.delete(id, alice);
    const [f] = await ofKind(alice.userId, "delete_after_credit");
    const ev = (await events(alice.userId)).at(-1)!;
    expect(f).toMatchObject({
      severity: "warn",
      traceId: id,
      amountMicros: 12_000,
      count: 1,
      status: "open",
      firstSeenAt: t.clock.now(),
      lastSeenAt: t.clock.now(),
      details: { earnedMicros: 12_000, clawbackMicros: 6000, eventIds: [ev.id] },
    });
    // Not raised for sessions that never earned.
    const other = await upload(
      bob.userId,
      "traces-code:b",
      { input: 1, output: 1 },
      {
        publish: true,
      },
    );
    await t.services.traces.delete(other, bob);
    expect(await flags(bob.userId)).toEqual([]);
  });

  it("spent_then_clawed: raised only when a clawback creates or grows debt, deduped per trace", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await unpublish(id, alice); // covered by the balance
    expect(await ofKind(alice.userId, "spent_then_clawed")).toEqual([]);
    await publish(id, alice);
    await serve(alice.userId, "spend", 0, 0, { cost: 11_400, session: null });
    await unpublish(id, alice); // 600 to debt
    await publish(id, alice);
    t.clock.advanceHours(1);
    await unpublish(id, alice); // 600 more
    const [f] = await ofKind(alice.userId, "spent_then_clawed");
    const evs = (await events(alice.userId)).filter((e) => e.kind === "clawback_unpublish");
    expect(f).toMatchObject({
      severity: "warn",
      traceId: id,
      amountMicros: 1200,
      count: 2,
      details: {
        clawbackMicros: 600,
        toDebtMicros: 600,
        debtMicros: 1200,
        eventIds: [evs[1]!.id, evs[2]!.id],
      },
    });
    expect(f!.lastSeenAt.getTime() - f!.firstSeenAt.getTime()).toBe(3_600_000);
  });

  it("debt_forgiven and repeat_debt_forgiven (second within 90 days)", async () => {
    await makeDebt(alice, "traces-code:a");
    t.clock.advanceDays(15);
    await t.services.cleanup.run();
    let fs = await flags(alice.userId);
    expect(fs.find((f) => f.kind === "debt_forgiven")).toMatchObject({
      severity: "high",
      traceId: null,
      amountMicros: 6000,
      details: { forgivenMicros: 6000, unchangedDays: 15 },
    });
    expect(fs.some((f) => f.kind === "repeat_debt_forgiven")).toBe(false);

    // A second debt, forgiven within 90 days of the first.
    await makeDebt(alice, "traces-code:b");
    t.clock.advanceDays(15);
    await t.services.cleanup.run();
    fs = await flags(alice.userId);
    expect(fs.find((f) => f.kind === "debt_forgiven")).toMatchObject({
      count: 2,
      amountMicros: 12_000,
    });
    expect(fs.find((f) => f.kind === "repeat_debt_forgiven")).toMatchObject({
      severity: "high",
      traceId: null,
      count: 1,
      amountMicros: 6000,
      details: { forgivenCount: 2, windowDays: 90 },
    });
  });

  it("repeat_debt_forgiven isn't raised when the forgivenesses are more than 90 days apart", async () => {
    await makeDebt(alice, "traces-code:a");
    t.clock.advanceDays(15);
    await t.services.cleanup.run();
    t.clock.advanceDays(80);
    await makeDebt(alice, "traces-code:b");
    t.clock.advanceDays(15); // 95 days after the first forgiveness
    await t.services.cleanup.run();
    expect(await ofKind(alice.userId, "repeat_debt_forgiven")).toEqual([]);
    expect((await ofKind(alice.userId, "debt_forgiven"))[0]!.count).toBe(2);
  });

  it("repeat_unpublish: the same credited trace unpublished twice", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await unpublish(id, alice);
    expect(await ofKind(alice.userId, "repeat_unpublish")).toEqual([]);
    await publish(id, alice);
    await unpublish(id, alice);
    let [f] = await ofKind(alice.userId, "repeat_unpublish");
    expect(f).toMatchObject({
      severity: "warn",
      traceId: id,
      count: 1,
      details: { reason: "same_trace", unpublishes: 2, earnedMicros: 12_000 },
    });
    await publish(id, alice);
    await unpublish(id, alice);
    const all = await ofKind(alice.userId, "repeat_unpublish");
    f = all.find((x) => x.traceId === id);
    expect(f).toMatchObject({ count: 2, details: { unpublishes: 3 } });
    expect(f!.amountMicros).toBe(1200);
    // The third unpublish within 30 days also raises the user-level flag.
    expect(all.find((x) => x.traceId === null)).toMatchObject({
      count: 1,
      details: { reason: "many_unpublishes", unpublishes: 3 },
    });
  });

  it("repeat_unpublish: the same session counts across delete and re-upload", async () => {
    const first = await earnSession(alice, "traces-code:s");
    await unpublish(first, alice);
    await t.services.traces.delete(first, alice);
    const second = await upload(
      alice.userId,
      "traces-code:s",
      { input: 1000, output: 200 },
      {
        publish: true,
      },
    );
    await unpublish(second, alice);
    const [f] = await ofKind(alice.userId, "repeat_unpublish");
    expect(f).toMatchObject({ traceId: second, details: { unpublishes: 2 } });
  });

  it("repeat_unpublish: three credited traces unpublished within 30 days", async () => {
    const ids = [];
    for (const k of ["a", "b", "c", "d"]) ids.push(await earnSession(alice, `traces-code:${k}`));
    await unpublish(ids[0]!, alice);
    t.clock.advanceDays(10);
    await unpublish(ids[1]!, alice);
    expect(await ofKind(alice.userId, "repeat_unpublish")).toEqual([]);
    t.clock.advanceDays(10);
    await unpublish(ids[2]!, alice);
    let [f] = await ofKind(alice.userId, "repeat_unpublish");
    expect(f).toMatchObject({
      traceId: null,
      count: 1,
      details: { reason: "many_unpublishes", unpublishes: 3, windowDays: 30 },
    });
    await unpublish(ids[3]!, alice);
    [f] = await ofKind(alice.userId, "repeat_unpublish");
    expect(f).toMatchObject({ count: 2, details: { unpublishes: 4 } });
  });

  it("repeat_unpublish: unpublishes spread over more than 30 days don't count together", async () => {
    const ids = [];
    for (const k of ["a", "b", "c"]) ids.push(await earnSession(alice, `traces-code:${k}`));
    await unpublish(ids[0]!, alice);
    t.clock.advanceDays(16);
    await unpublish(ids[1]!, alice);
    t.clock.advanceDays(15); // 31 days after the first
    await unpublish(ids[2]!, alice);
    expect(await ofKind(alice.userId, "repeat_unpublish")).toEqual([]);
    // Uncredited traces never count.
    const plain = await upload(
      alice.userId,
      "traces-code:z",
      { input: 1, output: 1 },
      {
        publish: true,
      },
    );
    await unpublish(plain, alice);
    await publish(plain, alice);
    await unpublish(plain, alice);
    expect(await ofKind(alice.userId, "repeat_unpublish")).toEqual([]);
  });

  it("opens a fresh flag after the open one was reviewed", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await t.services.traces.delete(id, alice);
    const [f] = await flags(alice.userId);
    await t.services.creditAdmin.reviewFlag(admin, f!.id, { status: "reviewed", note: "ok" });
    const again = await upload(
      alice.userId,
      "traces-code:s",
      { input: 1000, output: 200 },
      {
        publish: true,
      },
    );
    expect(again).not.toBe(id);
    t.clock.advanceHours(1);
    const b = await earnSession(alice, "traces-code:b");
    await t.services.traces.delete(b, alice);
    t.clock.advanceHours(1);
    await t.services.traces.delete(again, alice);
    const all = await ofKind(alice.userId, "delete_after_credit");
    expect(all.map((x) => [x.traceId, x.status, x.count])).toEqual([
      [id, "reviewed", 1],
      [b, "open", 1],
      [again, "open", 1],
    ]);
  });

  it("keeps only numbers and ids in details", async () => {
    await serve(alice.userId, "traces-code:s", 1000, 200);
    const id = await uploadTrace(
      t,
      alice.userId,
      makeTrace({ agent: "traces-code", title: "SECRET TITLE", prompt: "SECRET PROMPT" }),
      { agent: "traces-code", key: "traces-code:s", publish: true },
    ).then((r) => r.traceId);
    await serve(alice.userId, "spend", 0, 0, { cost: 12_000, session: null });
    await unpublish(id, alice);
    await publish(id, alice);
    await unpublish(id, alice);
    await t.services.traces.delete(id, alice);
    t.clock.advanceDays(15);
    await t.services.cleanup.run();
    const fs = await flags(alice.userId);
    expect(new Set(fs.map((f) => f.kind))).toEqual(
      new Set(["spent_then_clawed", "repeat_unpublish", "delete_after_credit", "debt_forgiven"]),
    );
    for (const f of fs) {
      expect(JSON.stringify(f.details)).not.toContain("SECRET");
      for (const [k, v] of Object.entries(f.details)) {
        if (k === "reason") expect(typeof v).toBe("string");
        else if (k === "eventIds") expect((v as unknown[]).every((x) => typeof x === "number"));
        else expect(typeof v).toBe("number");
      }
    }
  });

  it("lists, filters, counts and reviews flags (audited, admin only)", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await t.services.traces.delete(id, alice);
    await makeDebt(bob, "traces-code:b");
    const ca = t.services.creditAdmin;
    expect(await ca.openFlagCount(admin)).toBe(3); // alice delete, bob delete + spent_then_clawed
    let page = await ca.listFlags(admin, { status: "open" });
    expect(page.items).toHaveLength(3);
    expect(page.items.every((i) => i.username === "alice" || i.username === "bob")).toBe(true);
    page = await ca.listFlags(admin, { kind: "spent_then_clawed" });
    expect(page.items.map((i) => i.username)).toEqual(["bob"]);
    page = await ca.listFlags(admin, { severity: "high" });
    expect(page.items).toEqual([]);
    page = await ca.listFlags(admin, { userId: alice.userId });
    expect(page.items.map((i) => i.flag.kind)).toEqual(["delete_after_credit"]);
    page = await ca.listFlags(admin, { limit: 2 });
    expect(page.nextOffset).toBe(2);
    expect((await ca.listFlags(admin, { limit: 2, offset: 2 })).items).toHaveLength(1);

    const target = (await ca.listFlags(admin, { userId: alice.userId })).items[0]!.flag;
    const reviewed = await ca.reviewFlag(admin, target.id, { status: "dismissed", note: " fine " });
    expect(reviewed).toMatchObject({
      status: "dismissed",
      reviewedBy: admin.userId,
      reviewedAt: t.clock.now(),
      reviewNote: "fine",
    });
    expect(await ca.openFlagCount(admin)).toBe(2);
    const item = (await ca.listFlags(admin, { status: "dismissed" })).items[0]!;
    expect(item.reviewerUsername).toBe("root");
    await expect(ca.reviewFlag(admin, target.id, { status: "reviewed" })).rejects.toThrow(
      /already reviewed/,
    );
    await expect(ca.reviewFlag(admin, "cf_nope", { status: "reviewed" })).rejects.toThrow(
      /not found/,
    );
    await expect(ca.reviewFlag(admin, target.id, { status: "open" as "reviewed" })).rejects.toThrow(
      /reviewed or dismissed/,
    );
    const bobFlag = (await ca.listFlags(admin, { userId: bob.userId })).items[0]!.flag;
    await ca.reviewFlag(admin, bobFlag.id, { status: "reviewed" });

    const audit = await t.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetType, "user"));
    const reviews = audit.filter((a) => a.action.startsWith("inference.credit_flag."));
    expect(reviews.map((a) => [a.action, a.targetId, a.actorId])).toEqual([
      ["inference.credit_flag.dismiss", alice.userId, admin.userId],
      ["inference.credit_flag.review", bob.userId, admin.userId],
    ]);
    expect(reviews[0]!.details).toMatchObject({
      flagId: target.id,
      kind: "delete_after_credit",
      traceId: id,
      note: "fine",
    });

    await expect(ca.listFlags(alice)).rejects.toThrow(/Admin only/);
    await expect(ca.openFlagCount(alice)).rejects.toThrow(/Admin only/);
    await expect(ca.reviewFlag(alice, bobFlag.id, { status: "reviewed" })).rejects.toThrow(
      /Admin only/,
    );
  });
});

// ------------------------------------------------------------------ admin

describe("admin credit tools", () => {
  beforeEach(() => enableCredit());

  const audits = async (action: string) =>
    (await t.db.select().from(schema.auditLog)).filter((a) => a.action === action);

  it("saves credit settings (audited and validated)", async () => {
    const s = await t.services.inferenceAdmin.updateSettings(admin, {
      creditInputUsdPerMtok: 2.5,
      creditOutputUsdPerMtok: 12.5,
      creditMaxPerTraceUsd: 1,
      creditMaxPerWeekUsd: 5,
      creditMaxBalanceUsd: 20,
    });
    expect(s).toMatchObject({
      creditInputMicrosPerMtok: 2_500_000,
      creditOutputMicrosPerMtok: 12_500_000,
      creditMaxPerTraceMicros: 1_000_000,
      creditMaxPerWeekMicros: 5_000_000,
      creditMaxBalanceMicros: 20_000_000,
    });
    const [a] = (await audits("inference.settings.update")).slice(-1);
    expect(a!.details).toMatchObject({
      creditInputUsdPerMtok: 2.5,
      creditOutputUsdPerMtok: 12.5,
      creditMaxBalanceUsd: 20,
    });
    await expect(
      t.services.inferenceAdmin.updateSettings(admin, { creditInputUsdPerMtok: -1 }),
    ).rejects.toThrow(/Input credit rate/);
    await expect(
      t.services.inferenceAdmin.updateSettings(admin, { creditOutputUsdPerMtok: -1 }),
    ).rejects.toThrow(/Output credit rate/);
    // Changing one rate leaves the other alone.
    await t.services.inferenceAdmin.updateSettings(admin, { creditOutputUsdPerMtok: null });
    expect(await t.services.inference.loadSettings()).toMatchObject({
      creditInputMicrosPerMtok: 2_500_000,
      creditOutputMicrosPerMtok: null,
    });
    await t.services.inferenceAdmin.updateSettings(admin, { creditMaxBalanceUsd: null });
    expect((await t.services.inference.loadSettings()).creditMaxBalanceMicros).toBeNull();
  });

  it("grants admin lots (no debt repayment), audited", async () => {
    await makeDebt(alice, "traces-code:a");
    const now = t.clock.now();
    const g = await t.services.creditAdmin.grant(admin, alice.userId, {
      usd: 1.25,
      expiresInDays: 7,
      note: "  thanks  ",
    });
    expect(g.amountMicros).toBe(1_250_000);
    const lot = (await lots(alice.userId)).find((l) => l.id === g.lotId);
    expect(lot).toMatchObject({
      source: "admin",
      traceId: null,
      sourceKeyHash: null,
      amountMicros: 1_250_000,
      expiresAt: new Date(now.getTime() + 7 * DAY),
    });
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "admin_grant",
      lotId: g.lotId,
      amountMicros: 1_250_000,
      actorId: admin.userId,
      note: "thanks",
    });
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 6000 });
    const [a] = await audits("inference.credit.grant");
    expect(a).toMatchObject({ actorId: admin.userId, targetType: "user", targetId: alice.userId });
    expect(a!.details).toMatchObject({ amountMicros: 1_250_000, expiresInDays: 7, note: "thanks" });

    const ca = t.services.creditAdmin;
    await expect(ca.grant(admin, alice.userId, { usd: 0 })).rejects.toThrow(/Amount/);
    await expect(ca.grant(admin, alice.userId, { usd: 20_000 })).rejects.toThrow(/Amount/);
    await expect(ca.grant(admin, alice.userId, { usd: 1, expiresInDays: 0 })).rejects.toThrow(
      /Expiry/,
    );
    await expect(ca.grant(admin, alice.userId, { usd: 1, expiresInDays: 1.5 })).rejects.toThrow(
      /Expiry/,
    );
    await expect(ca.grant(admin, "u_missing00000", { usd: 1 })).rejects.toThrow(/User not found/);
    await expect(ca.grant(alice, alice.userId, { usd: 1 })).rejects.toThrow(/Admin only/);
  });

  it("revokes one lot or every spendable lot, audited", async () => {
    const ca = t.services.creditAdmin;
    const a = (await ca.grant(admin, alice.userId, { usd: 0.001, expiresInDays: 10 })).lotId;
    const b = (await ca.grant(admin, alice.userId, { usd: 0.002, expiresInDays: 20 })).lotId;
    const c = (await ca.grant(admin, alice.userId, { usd: 0.003, expiresInDays: 30 })).lotId;
    await serve(alice.userId, "x", 0, 0, { cost: 500, session: null });
    const one = await ca.revoke(admin, alice.userId, { lotId: b, note: "abuse" });
    expect(one).toEqual({ lots: 1, amountMicros: 2000 });
    await expect(ca.revoke(admin, alice.userId, { lotId: b })).rejects.toThrow(/no spendable/);
    await expect(ca.revoke(admin, bob.userId, { lotId: a })).rejects.toThrow(/not found/);
    const all = await ca.revoke(admin, alice.userId, {});
    expect(all).toEqual({ lots: 2, amountMicros: 500 + 3000 });
    expect(await balance(alice.userId)).toBe(0);
    await expect(ca.revoke(admin, alice.userId)).rejects.toThrow(/no spendable credit/);
    const revokes = (await events(alice.userId)).filter((e) => e.kind === "admin_revoke");
    expect(revokes.map((e) => [e.lotId, e.amountMicros, e.fromCreditMicros, e.note])).toEqual([
      [b, 2000, 2000, "abuse"],
      [a, 500, 500, null],
      [c, 3000, 3000, null],
    ]);
    expect((await lots(alice.userId)).every((l) => l.revokedAt && l.remainingMicros === 0)).toBe(
      true,
    );
    expect((await audits("inference.credit.revoke")).map((x) => x.details)).toEqual([
      { lotIds: [b], amountMicros: 2000, note: "abuse" },
      { lotIds: [a, c], amountMicros: 3500, note: null },
    ]);
  });

  it("clears debt, audited; refuses when there is none", async () => {
    const ca = t.services.creditAdmin;
    await expect(ca.clearDebt(admin, alice.userId)).rejects.toThrow(/no debt/);
    await makeDebt(alice, "traces-code:a");
    expect(await ca.clearDebt(admin, alice.userId, { note: "goodwill" })).toEqual({
      amountMicros: 6000,
    });
    expect(await debtRow(alice.userId)).toMatchObject({ debtMicros: 0 });
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "admin_debt_cleared",
      amountMicros: 6000,
      actorId: admin.userId,
      note: "goodwill",
    });
    expect((await audits("inference.credit.clear_debt"))[0]!.details).toEqual({
      amountMicros: 6000,
      note: "goodwill",
    });
    // Debt the 15-day rule already cleared can't be cleared again.
    await makeDebt(alice, "traces-code:b");
    t.clock.advanceDays(15);
    await expect(ca.clearDebt(admin, alice.userId)).rejects.toThrow(/no debt/);
    await expect(ca.clearDebt(alice, alice.userId)).rejects.toThrow(/Admin only/);
  });

  it("shows a user's credit panel by username", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await serve(alice.userId, "x", 0, 0, { cost: 12_000, session: null });
    await t.services.traces.delete(id, alice);
    t.clock.advanceHours(1);
    await t.services.creditAdmin.grant(admin, alice.userId, { usd: 0.001, note: "n" });
    const p = await t.services.creditAdmin.userCredit(admin, "@ALICE");
    expect(p.user.username).toBe("alice");
    expect(p).toMatchObject({
      balanceMicros: 1000,
      debtMicros: 6000,
      storedDebtMicros: 6000,
      debtChangedAt: new Date(t.clock.now().getTime() - 3_600_000),
    });
    expect(p.lots.map((l) => [l.source, l.status])).toEqual([
      ["admin", "active"],
      ["earned", "spent"],
    ]);
    expect(p.events.map((e) => [e.kind, e.actorUsername])).toEqual([
      ["admin_grant", "root"],
      ["clawback_delete", null],
      ["earn", null],
    ]);
    expect(p.flags.map((f) => f.kind).sort()).toEqual(["delete_after_credit", "spent_then_clawed"]);
    t.clock.advanceDays(15);
    const later = await t.services.creditAdmin.userCredit(admin, "alice");
    expect(later).toMatchObject({ debtMicros: 0, storedDebtMicros: 6000 });
    await expect(t.services.creditAdmin.userCredit(admin, "nobody")).rejects.toThrow(/not found/);
    await expect(t.services.creditAdmin.userCredit(alice, "alice")).rejects.toThrow(/Admin only/);
  });
});

// ------------------------------------------------------------------ owner views and estimates

describe("owner views", () => {
  beforeEach(() => enableCredit());

  it("summarizes balance, debt, lots and history for the owner", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await unpublish(id, alice);
    const s = await t.services.credit.summary(alice);
    expect(s).toMatchObject({ balanceMicros: 11_400, debtMicros: 0 });
    expect(s.nextExpiry).toEqual({
      micros: 11_400,
      at: new Date(t.clock.now().getTime() + 30 * DAY),
    });
    expect(s.lots).toEqual([
      expect.objectContaining({ source: "earned", remainingMicros: 11_400, status: "active" }),
    ]);
    expect(s.events.map((e) => e.kind)).toEqual(["clawback_unpublish", "earn"]);
    expect(Object.keys(s.events[0]!)).not.toContain("note"); // owners don't see admin notes
    t.clock.advanceDays(30);
    expect((await t.services.credit.summary(alice)).lots[0]!.status).toBe("expired");
    await expect(t.services.credit.summary(null)).rejects.toThrow(/Sign in/);
  });

  it("estimates what publishing earns and what unpublishing or deleting takes back", async () => {
    await serve(alice.userId, "traces-code:s", 1000, 200);
    const id = await upload(alice.userId, "traces-code:s", { input: 1000, output: 200 });
    expect(await t.services.credit.estimatePublish(id, alice)).toEqual({
      micros: 12_000,
      repayMicros: 0,
    });
    expect(await t.services.credit.estimateClawback(id, alice, "unpublish")).toBe(0);
    await publish(id, alice);
    expect((await t.services.credit.estimatePublish(id, alice)).micros).toBe(0);
    expect(await t.services.credit.estimateClawback(id, alice, "unpublish")).toBe(600);
    expect(await t.services.credit.estimateClawback(id, alice, "delete")).toBe(6000);
    // A pending revision's own token counts can be passed in.
    await serve(alice.userId, "traces-code:s", 100, 0);
    expect(
      await t.services.credit.estimatePublish(id, alice, { inputTokens: 1100, outputTokens: 200 }),
    ).toEqual({ micros: 1000, repayMicros: 0 });
    await expect(t.services.credit.estimatePublish(id, bob)).rejects.toThrow(/owner/);
    await expect(t.services.credit.estimateClawback("t_nope", alice, "delete")).rejects.toThrow(
      /not found/,
    );
  });

  it("estimates include the part that repays debt", async () => {
    await makeDebt(alice, "traces-code:a"); // 6000
    await serve(alice.userId, "traces-code:b", 1000, 0);
    const id = await upload(alice.userId, "traces-code:b", { input: 1000, output: 0 });
    expect(await t.services.credit.estimatePublish(id, alice)).toEqual({
      micros: 10_000,
      repayMicros: 6000,
    });
    await publish(id, alice);
    expect(await balance(alice.userId)).toBe(4000);
  });
});

describe("public earn terms", () => {
  it("returns the rates and caps, null until an admin sets them", async () => {
    expect(await t.services.credit.earnTerms()).toEqual({
      inputMicrosPerMtok: null,
      outputMicrosPerMtok: null,
      maxPerTraceMicros: null,
      maxPerWeekMicros: null,
      maxBalanceMicros: null,
      newAccount: null,
    });
    await enableCredit({
      creditInputUsdPerMtok: 3,
      creditOutputUsdPerMtok: 15,
      creditMaxPerTraceUsd: 5,
      creditMaxPerWeekUsd: 20,
      creditMaxBalanceUsd: 50,
    });
    expect(await t.services.credit.earnTerms()).toEqual({
      inputMicrosPerMtok: 3_000_000,
      outputMicrosPerMtok: 15_000_000,
      maxPerTraceMicros: 5_000_000,
      maxPerWeekMicros: 20_000_000,
      maxBalanceMicros: 50_000_000,
      newAccount: null,
    });
    await t.services.inferenceAdmin.updateSettings(admin, {
      creditInputUsdPerMtok: null,
      creditMaxPerWeekUsd: null,
    });
    expect(await t.services.credit.earnTerms()).toMatchObject({
      inputMicrosPerMtok: null,
      outputMicrosPerMtok: 15_000_000,
      maxPerWeekMicros: null,
    });
  });

  it("shows the new-account earning share only while it restricts earning", async () => {
    await enableCredit({ newAccountMinGithubAgeDays: 30 });
    expect((await t.services.credit.earnTerms()).newAccount).toBeNull();
    await t.services.inferenceAdmin.updateSettings(admin, { newAccountCreditEarnPercent: 40 });
    expect((await t.services.credit.earnTerms()).newAccount).toEqual({
      minGithubAgeDays: 30,
      earnPercent: 40,
    });
    await t.services.inferenceAdmin.updateSettings(admin, { newAccountMinGithubAgeDays: null });
    expect((await t.services.credit.earnTerms()).newAccount).toBeNull();
  });
});

// ------------------------------------------------------------------ cleanup and deletion

describe("cleanup", () => {
  beforeEach(() => enableCredit());

  it("records expiries once, for lots with credit left", async () => {
    const ca = t.services.creditAdmin;
    const full = (await ca.grant(admin, alice.userId, { usd: 0.003, expiresInDays: 1 })).lotId;
    const spent = (await ca.grant(admin, alice.userId, { usd: 0.001, expiresInDays: 1 })).lotId;
    const later = (await ca.grant(admin, alice.userId, { usd: 0.005, expiresInDays: 2 })).lotId;
    await serve(alice.userId, "x", 0, 0, { cost: 2000, session: null }); // full 3000 → 1000 left
    // Lots expiring at the same time are spent by id; make the outcome independent of ids.
    const remaining = Object.fromEntries(
      (await lots(alice.userId)).map((l) => [l.id, l.remainingMicros]),
    );
    const leftAtExpiry = remaining[full]! + remaining[spent]!;
    t.clock.advanceDays(1);
    const report = await t.services.cleanup.run();
    const expires = (await events(alice.userId)).filter((e) => e.kind === "expire");
    expect(report.creditLotsExpired).toBe(expires.length);
    expect(expires.reduce((s, e) => s + e.amountMicros, 0)).toBe(leftAtExpiry);
    expect(expires.every((e) => e.fromCreditMicros === e.amountMicros && e.amountMicros > 0)).toBe(
      true,
    );
    expect(expires.map((e) => e.lotId)).not.toContain(later);
    const ls = await lots(alice.userId);
    expect(ls.find((l) => l.id === full)!.remainingMicros).toBe(0);
    expect(ls.find((l) => l.id === later)!.remainingMicros).toBe(5000);
    expect((await t.services.cleanup.run()).creditLotsExpired).toBe(0);
  });

  it("records the earned lot's trace and session on its expiry", async () => {
    const id = await earnSession(alice, "traces-code:s");
    t.clock.advanceDays(30);
    await t.services.cleanup.run();
    expect((await events(alice.userId)).at(-1)).toMatchObject({
      kind: "expire",
      traceId: id,
      sourceKeyHash: sourceKey("traces-code:s"),
      amountMicros: 12_000,
    });
    expect(await usage(alice.userId)).toEqual({ balanceUsd: 0, debtUsd: 0, nextExpiry: null });
  });

  it("prunes session totals 180 days after the session's last request", async () => {
    await serve(alice.userId, "traces-code:a", 1, 1);
    t.clock.advanceDays(100);
    await serve(alice.userId, "traces-code:b", 1, 1);
    t.clock.advanceDays(80);
    let report = await t.services.cleanup.run();
    expect(report.inferenceSessionTotalsRows).toBe(1);
    const left = await t.db.select().from(schema.inferenceSessionTotals);
    expect(left.map((r) => r.sessionKey)).toEqual([sourceKey("traces-code:b")]);
    t.clock.advanceDays(100);
    report = await t.services.cleanup.run();
    expect(report.inferenceSessionTotalsRows).toBe(1);
  });

  it("cascades everything when the account is deleted", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await serve(alice.userId, "x", 0, 0, { cost: 12_000, session: null });
    await t.services.traces.delete(id, alice);
    expect((await flags(alice.userId)).length).toBeGreaterThan(0);
    await t.services.users.deleteUser(alice.userId);
    for (const table of [
      schema.inferenceCreditLots,
      schema.inferenceCreditEvents,
      schema.inferenceCreditDebts,
      schema.inferenceCreditFlags,
      schema.inferenceSessionTotals,
    ]) {
      const rows = await t.db.select().from(table);
      expect(rows.filter((r) => r.userId === alice.userId)).toEqual([]);
    }
  });

  it("keeps a reviewer's flag decisions when the reviewer is deleted", async () => {
    const id = await earnSession(alice, "traces-code:s");
    await t.services.traces.delete(id, alice);
    const [f] = await flags(alice.userId);
    const other = await createUser(t, "mod", { admin: true });
    await t.services.creditAdmin.reviewFlag({ userId: other.id, role: "admin" }, f!.id, {
      status: "reviewed",
    });
    await t.services.users.deleteUser(other.id);
    const [after] = await t.db
      .select()
      .from(schema.inferenceCreditFlags)
      .where(and(eq(schema.inferenceCreditFlags.id, f!.id)));
    expect(after).toMatchObject({ status: "reviewed", reviewedBy: null });
  });
});

// ------------------------------------------------------------------ migration

describe("0009_credit_split_rates migration", () => {
  /** Migrates a fresh database up to (and including) `lastTag`, using a trimmed copy of the journal. */
  async function migrateUpTo(pg: PGlite, lastTag: string) {
    const dir = await mkdtemp(join(tmpdir(), "credit-migration-"));
    try {
      await cp(MIGRATIONS_FOLDER, dir, { recursive: true });
      const journalPath = join(dir, "meta", "_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
        entries: { tag: string }[];
      };
      const end = journal.entries.findIndex((e) => e.tag === lastTag);
      expect(end).toBeGreaterThanOrEqual(0);
      journal.entries = journal.entries.slice(0, end + 1);
      await writeFile(journalPath, JSON.stringify(journal));
      await migrate(drizzle(pg), { migrationsFolder: dir });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("copies the single earn rate into both the input and the output rate", async () => {
    const pg = await PGlite.create({ extensions: { pg_trgm, unaccent } });
    try {
      await migrateUpTo(pg, "0008_credit");
      // The singleton row is seeded by an earlier migration.
      await pg.query(
        "update inference_settings set credit_micros_per_mtok = 7500000, credit_max_per_trace_micros = 42 where id = 1",
      );
      await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS_FOLDER });
      const { rows } = await pg.query<Record<string, unknown>>(
        "select * from inference_settings where id = 1",
      );
      expect(rows[0]).toMatchObject({
        credit_input_micros_per_mtok: 7_500_000,
        credit_output_micros_per_mtok: 7_500_000,
        credit_max_per_trace_micros: 42,
      });
      expect(rows[0]).not.toHaveProperty("credit_micros_per_mtok");
      await expect(
        pg.query("update inference_settings set credit_output_micros_per_mtok = -1"),
      ).rejects.toThrow(/inference_settings_credit_ck/);
    } finally {
      await pg.close();
    }
  });
});
