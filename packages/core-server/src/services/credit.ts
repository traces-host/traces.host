/**
 * Credit for published Traces Code traces (docs/plans/AGENT_PLAN.md §9) and credit flags (§10).
 *
 * - Earning: whenever a revision of a Traces Code trace becomes live while the trace is
 *   published, the session earns
 *   `floor((inputRate × countedInput + outputRate × countedOutput) / 1e6)` (capped), minus what it
 *   already earned, where each counted figure is `min(claimed, verified)` for that token type. New
 *   credit repays debt first; the rest becomes a lot that expires after 30 days.
 * - Spending: the gateway's `recordUsage` spends unexpired lots, soonest-expiring first, before
 *   charging the 5-hour and weekly windows.
 * - Clawbacks: owner unpublish (5%, every time), owner delete (50%) and moderator removal
 *   (everything not yet taken back), never more than the session earned. What the balance can't
 *   cover becomes debt, which is cleared once it stays unchanged for 15 days.
 * - Flags record abuse patterns for admins; they never act on their own.
 *
 * Money is integer micro-USD. Grants round down; clawbacks round half up (so 5% of 30 micros is
 * 2, of 10 micros 1). Every mutation runs inside the caller's transaction and first locks the
 * user's `inference_credit_debts` row, so concurrent publishes, clawbacks and admin actions for
 * one user are serialized. Spending only locks lot rows (same order as clawbacks: soonest expiry,
 * then id), so it never waits on that per-user lock.
 *
 * Flag `details` hold numbers and ids only, never trace content.
 */
import { and, asc, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Database, Executor } from "../db/client.js";
import {
  type CreditEventKind,
  type CreditFlagKind,
  type CreditFlagRow,
  type CreditFlagSeverity,
  type CreditFlagStatus,
  type CreditLotRow,
  inferenceCreditDebts,
  inferenceCreditEvents,
  inferenceCreditFlags,
  inferenceCreditLots,
  inferenceSessionTotals,
  inferenceSettings,
  traces,
  users,
} from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { isNewAccount } from "./new-account.js";
import { requireAdmin, requireViewer, type Viewer, writeAudit } from "./shared.js";

const DAY_MS = 86_400_000;

/** Only traces of this agent earn credit. */
export const CREDIT_AGENT = "traces-code";

/** Fixed credit rules (admin-tunable values live in `inference_settings`). */
export const CREDIT_RULES = {
  /** Each lot expires this long after it is granted. */
  expiryDays: 30,
  /** Debt unchanged this long is cleared to 0. */
  debtForgivenessDays: 15,
  /** `inference_session_totals` rows older than this (by last request) no longer count. */
  sessionTotalsRetentionDays: 180,
  /** The rolling window of `credit_max_per_week_micros`. */
  weekDays: 7,
  /** Clawbacks in basis points of the session's earned total (moderation takes the rest). */
  clawbackBps: { unpublish: 500, delete: 5_000, moderation: 10_000 },
  flags: {
    /** `repeat_unpublish`: the same session unpublished after earning this many times… */
    repeatUnpublishSameTrace: 2,
    /** …or this many unpublishes of credited traces by one user… */
    repeatUnpublishUser: 3,
    /** …within this many days. */
    repeatUnpublishWindowDays: 30,
    /** `repeat_debt_forgiven`: this many `debt_forgiven` events… */
    repeatDebtForgiven: 2,
    /** …within this many days. */
    repeatDebtForgivenWindowDays: 90,
    /** Event ids kept in a flag's `details.eventIds` (the most recent ones). */
    maxEventIds: 20,
  },
  /** Admin grants: default and maximum expiry. */
  adminGrantMaxDays: 365,
  /** Largest single admin grant, USD. */
  adminGrantMaxUsd: 10_000,
} as const;

export const CREDIT_FLAG_SEVERITY: Record<CreditFlagKind, CreditFlagSeverity> = {
  delete_after_credit: "warn",
  spent_then_clawed: "warn",
  debt_forgiven: "high",
  repeat_unpublish: "warn",
  repeat_debt_forgiven: "high",
};

export const CREDIT_FLAG_KINDS = Object.keys(CREDIT_FLAG_SEVERITY) as CreditFlagKind[];
export const CREDIT_FLAG_STATUSES: readonly CreditFlagStatus[] = ["open", "reviewed", "dismissed"];

export type ClawbackKind = keyof typeof CREDIT_RULES.clawbackBps;

const CLAWBACK_EVENT: Record<ClawbackKind, CreditEventKind> = {
  unpublish: "clawback_unpublish",
  delete: "clawback_delete",
  moderation: "clawback_moderation",
};
const CLAWBACK_EVENTS = Object.values(CLAWBACK_EVENT);

// ------------------------------------------------------------------ pure helpers

/** Counted tokens of one trace, per token type. */
export interface CountedTokens {
  input: number;
  output: number;
}

/** Earn rates in micro-USD per 1M tokens (null = that token type earns nothing). */
export interface CreditRates {
  inputMicrosPerMtok: number | null;
  outputMicrosPerMtok: number | null;
}

/** The earn rates and caps (micro-USD; a null cap = no cap), as the public Traces Code page shows them. */
export interface CreditEarnTerms extends CreditRates {
  /** Most one session can earn in total. */
  maxPerTraceMicros: number | null;
  /** Most one user can earn in a rolling 7 days. */
  maxPerWeekMicros: number | null;
  /** Most spendable credit earning can bring a user to. */
  maxBalanceMicros: number | null;
  /**
   * Set only while new accounts earn less than everyone else (docs/plans/BETA_READINESS_PLAN.md
   * G3): accounts whose GitHub account is younger than `minGithubAgeDays` (or of unknown age)
   * earn `earnPercent`% of the normal amount.
   */
  newAccount: { minGithubAgeDays: number; earnPercent: number } | null;
}

/** The new-account earning restriction, or null when new accounts earn like everyone else. */
function newAccountEarning(
  s: Pick<CreditSettings, "newAccountMinGithubAgeDays" | "newAccountCreditEarnPercent">,
): { minGithubAgeDays: number; earnPercent: number } | null {
  if (s.newAccountMinGithubAgeDays === null || s.newAccountCreditEarnPercent >= 100) return null;
  return {
    minGithubAgeDays: s.newAccountMinGithubAgeDays,
    earnPercent: Math.max(0, s.newAccountCreditEarnPercent),
  };
}

/**
 * `min(claimed, verified)` per token type: tokens the trace claims, bounded by what the gateway
 * served. Each type is bounded on its own, so claimed tokens can't move to the better-paid type.
 */
export function countedTokens(
  claimed: { inputTokens: number | null; outputTokens: number | null },
  verified: { inputTokens: number; outputTokens: number } | null,
): CountedTokens {
  if (!verified) return { input: 0, output: 0 };
  return {
    input: Math.min(nonNegInt(claimed.inputTokens), nonNegInt(verified.inputTokens)),
    output: Math.min(nonNegInt(claimed.outputTokens), nonNegInt(verified.outputTokens)),
  };
}

/** Whether either rate earns anything (both null or 0 = earning off). */
export function creditEarningOn(rates: CreditRates): boolean {
  return nonNegInt(rates.inputMicrosPerMtok) > 0 || nonNegInt(rates.outputMicrosPerMtok) > 0;
}

/**
 * `floor((inputRate × input + outputRate × output) / 1e6)` in micro-USD: the two amounts are
 * added before rounding down once. Exact for any realistic size (BigInt math).
 */
export function grossCredit(rates: CreditRates, counted: CountedTokens): number {
  const sum =
    BigInt(nonNegInt(rates.inputMicrosPerMtok)) * BigInt(nonNegInt(counted.input)) +
    BigInt(nonNegInt(rates.outputMicrosPerMtok)) * BigInt(nonNegInt(counted.output));
  return Number(sum / 1_000_000n);
}

/** `amount × bps / 10000`, rounded half up (clawbacks). */
export function bpsOf(amount: number, bps: number): number {
  if (amount <= 0 || bps <= 0) return 0;
  return Number((BigInt(nonNegInt(amount)) * BigInt(bps) * 2n + 10_000n) / 20_000n);
}

export interface EarnInput {
  /** `grossCredit(rates, counted)`. */
  gross: number;
  maxPerTrace: number | null;
  /** What the session already earned (Σ `earn` events). */
  earnedSoFar: number;
  maxPerWeek: number | null;
  /** Σ `earn` events of the user in the rolling week. */
  earnedThisWeek: number;
  /** Current (effective) debt. */
  debt: number;
  /** Current spendable balance. */
  balance: number;
  maxBalance: number | null;
}

export interface EarnPlan {
  /** New credit the session is owed before the weekly and balance caps. */
  owed: number;
  /** Repays debt. */
  repay: number;
  /** Becomes a new lot. */
  lot: number;
  /** `repay + lot`: what counts as earned. */
  granted: number;
}

/**
 * The earning math (§9): cap per trace, subtract what the session earned, cap by the rolling
 * week, repay debt first, then cap the new lot so the balance stays within the balance cap.
 */
export function planEarn(i: EarnInput): EarnPlan {
  const capped = i.maxPerTrace === null ? i.gross : Math.min(i.gross, i.maxPerTrace);
  const owed = Math.max(0, capped - Math.max(0, i.earnedSoFar));
  const weekRoom =
    i.maxPerWeek === null ? owed : Math.max(0, i.maxPerWeek - Math.max(0, i.earnedThisWeek));
  const grant = Math.min(owed, weekRoom);
  const repay = Math.min(grant, Math.max(0, i.debt));
  const rest = grant - repay;
  const balanceRoom =
    i.maxBalance === null ? rest : Math.max(0, i.maxBalance - Math.max(0, i.balance));
  const lot = Math.min(rest, balanceRoom);
  return { owed, repay, lot, granted: repay + lot };
}

/**
 * How much a clawback takes: a share of the session's earned total (moderation: all of it),
 * never more than what is left after earlier clawbacks.
 */
export function clawbackAmount(kind: ClawbackKind, earned: number, clawedSoFar: number): number {
  const left = Math.max(0, earned - Math.max(0, clawedSoFar));
  const want = kind === "moderation" ? left : bpsOf(earned, CREDIT_RULES.clawbackBps[kind]);
  return Math.min(want, left);
}

/** Splits `amount` across lots in the given order; returns the per-lot takes and the total. */
export function takeFromLots<T extends { id: string; remainingMicros: number }>(
  lots: readonly T[],
  amount: number,
): { takes: { lot: T; take: number }[]; taken: number } {
  const takes: { lot: T; take: number }[] = [];
  let left = Math.max(0, amount);
  for (const lot of lots) {
    if (left <= 0) break;
    const take = Math.min(left, Math.max(0, lot.remainingMicros));
    if (take <= 0) continue;
    takes.push({ lot, take });
    left -= take;
  }
  return { takes, taken: Math.max(0, amount) - left };
}

/** Debt as reads see it: 0 once it stayed unchanged for `debtForgivenessDays`. */
export function effectiveDebt(
  row: { debtMicros: number; changedAt: Date } | null | undefined,
  now: Date,
): number {
  if (!row || row.debtMicros <= 0) return 0;
  return isDebtStale(row, now) ? 0 : row.debtMicros;
}

function isDebtStale(row: { changedAt: Date }, now: Date): boolean {
  return row.changedAt.getTime() + CREDIT_RULES.debtForgivenessDays * DAY_MS <= now.getTime();
}

function nonNegInt(n: number | null | undefined): number {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

// ------------------------------------------------------------------ reads (any executor)

interface CreditSettings {
  creditInputMicrosPerMtok: number | null;
  creditOutputMicrosPerMtok: number | null;
  creditMaxPerTraceMicros: number | null;
  creditMaxPerWeekMicros: number | null;
  creditMaxBalanceMicros: number | null;
  newAccountMinGithubAgeDays: number | null;
  newAccountCreditEarnPercent: number;
}

async function loadCreditSettings(db: Executor): Promise<CreditSettings> {
  const [row] = await db
    .select({
      creditInputMicrosPerMtok: inferenceSettings.creditInputMicrosPerMtok,
      creditOutputMicrosPerMtok: inferenceSettings.creditOutputMicrosPerMtok,
      creditMaxPerTraceMicros: inferenceSettings.creditMaxPerTraceMicros,
      creditMaxPerWeekMicros: inferenceSettings.creditMaxPerWeekMicros,
      creditMaxBalanceMicros: inferenceSettings.creditMaxBalanceMicros,
      newAccountMinGithubAgeDays: inferenceSettings.newAccountMinGithubAgeDays,
      newAccountCreditEarnPercent: inferenceSettings.newAccountCreditEarnPercent,
    })
    .from(inferenceSettings)
    .where(eq(inferenceSettings.id, 1));
  return (
    row ?? {
      creditInputMicrosPerMtok: null,
      creditOutputMicrosPerMtok: null,
      creditMaxPerTraceMicros: null,
      creditMaxPerWeekMicros: null,
      creditMaxBalanceMicros: null,
      newAccountMinGithubAgeDays: null,
      newAccountCreditEarnPercent: 100,
    }
  );
}

/** Spendable lots condition: unexpired, not revoked, something left. */
function spendable(userId: string, now: Date) {
  return and(
    eq(inferenceCreditLots.userId, userId),
    gt(inferenceCreditLots.expiresAt, now),
    isNull(inferenceCreditLots.revokedAt),
    gt(inferenceCreditLots.remainingMicros, 0),
  );
}

/** Spendable balance (unexpired, unrevoked lots). */
export async function creditBalance(db: Executor, userId: string, now: Date): Promise<number> {
  const [r] = await db
    .select({ n: sql<string>`coalesce(sum(${inferenceCreditLots.remainingMicros}), 0)::bigint` })
    .from(inferenceCreditLots)
    .where(spendable(userId, now));
  return num(r?.n);
}

export interface CreditState {
  balanceMicros: number;
  /** Effective debt (0 once unchanged for 15 days, even before cleanup records it). */
  debtMicros: number;
  /** The soonest-expiring lot's remaining credit. */
  nextExpiry: { micros: number; at: Date } | null;
}

/** Balance, effective debt and the next expiry, for usage responses and settings pages. */
export async function creditState(db: Executor, userId: string, now: Date): Promise<CreditState> {
  const [lots, debts] = await Promise.all([
    db
      .select({
        remainingMicros: inferenceCreditLots.remainingMicros,
        expiresAt: inferenceCreditLots.expiresAt,
      })
      .from(inferenceCreditLots)
      .where(spendable(userId, now))
      .orderBy(asc(inferenceCreditLots.expiresAt), asc(inferenceCreditLots.id)),
    db.select().from(inferenceCreditDebts).where(eq(inferenceCreditDebts.userId, userId)),
  ]);
  const first = lots[0];
  return {
    balanceMicros: lots.reduce((s, l) => s + l.remainingMicros, 0),
    debtMicros: effectiveDebt(debts[0], now),
    nextExpiry: first ? { micros: first.remainingMicros, at: first.expiresAt } : null,
  };
}

/** Earned and clawed-back totals of one session (user + source key), from the event history. */
export async function sessionCredit(
  db: Executor,
  userId: string,
  sourceKeyHash: string,
): Promise<{ earned: number; clawed: number; unpublishes: number }> {
  const rows = await db
    .select({
      kind: inferenceCreditEvents.kind,
      amount: sql<string>`coalesce(sum(${inferenceCreditEvents.amountMicros}), 0)::bigint`,
      n: sql<number>`count(*)::int`,
    })
    .from(inferenceCreditEvents)
    .where(
      and(
        eq(inferenceCreditEvents.userId, userId),
        eq(inferenceCreditEvents.sourceKeyHash, sourceKeyHash),
        inArray(inferenceCreditEvents.kind, ["earn", ...CLAWBACK_EVENTS]),
      ),
    )
    .groupBy(inferenceCreditEvents.kind);
  let earned = 0;
  let clawed = 0;
  let unpublishes = 0;
  for (const r of rows) {
    if (r.kind === "earn") earned += num(r.amount);
    else clawed += num(r.amount);
    if (r.kind === "clawback_unpublish") unpublishes += num(r.n);
  }
  return { earned, clawed, unpublishes };
}

async function earnedSince(db: Executor, userId: string, since: Date): Promise<number> {
  const [r] = await db
    .select({ n: sql<string>`coalesce(sum(${inferenceCreditEvents.amountMicros}), 0)::bigint` })
    .from(inferenceCreditEvents)
    .where(
      and(
        eq(inferenceCreditEvents.userId, userId),
        eq(inferenceCreditEvents.kind, "earn"),
        gt(inferenceCreditEvents.createdAt, since),
      ),
    );
  return num(r?.n);
}

async function countEvents(
  db: Executor,
  userId: string,
  kind: CreditEventKind,
  since: Date,
): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(inferenceCreditEvents)
    .where(
      and(
        eq(inferenceCreditEvents.userId, userId),
        eq(inferenceCreditEvents.kind, kind),
        gt(inferenceCreditEvents.createdAt, since),
      ),
    );
  return num(r?.n);
}

/** The gateway's verified totals for a session, or null when there are none (or too old). */
async function verifiedTotals(db: Executor, userId: string, sessionKey: string, now: Date) {
  const cutoff = new Date(now.getTime() - CREDIT_RULES.sessionTotalsRetentionDays * DAY_MS);
  const [row] = await db
    .select({
      inputTokens: inferenceSessionTotals.inputTokens,
      outputTokens: inferenceSessionTotals.outputTokens,
    })
    .from(inferenceSessionTotals)
    .where(
      and(
        eq(inferenceSessionTotals.userId, userId),
        eq(inferenceSessionTotals.sessionKey, sessionKey),
        gt(inferenceSessionTotals.lastAt, cutoff),
      ),
    );
  return row ? { inputTokens: num(row.inputTokens), outputTokens: num(row.outputTokens) } : null;
}

/** The trace fields earning reads. */
export interface EarnSubject {
  userId: string;
  agent: string;
  sourceKeyHash: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface EarnComputation extends EarnPlan {
  counted: CountedTokens;
  gross: number;
}

/**
 * What publishing (the live revision of) `subject` would grant right now. Pure reads: callers
 * that act on it must hold the user's credit lock (`earnForTrace` does).
 */
export async function computeEarn(
  db: Executor,
  subject: EarnSubject,
  now: Date,
  opts: { debt?: number } = {},
): Promise<EarnComputation | null> {
  if (subject.agent !== CREDIT_AGENT) return null;
  const settings = await loadCreditSettings(db);
  const rates: CreditRates = {
    inputMicrosPerMtok: settings.creditInputMicrosPerMtok,
    outputMicrosPerMtok: settings.creditOutputMicrosPerMtok,
  };
  if (!creditEarningOn(rates)) return null;
  const verified = await verifiedTotals(db, subject.userId, subject.sourceKeyHash, now);
  const counted = countedTokens(subject, verified);
  let gross = grossCredit(rates, counted);
  // New accounts may earn a share of the normal amount (G3); the session still publishes.
  const restriction = newAccountEarning(settings);
  if (gross > 0 && restriction) {
    const [u] = await db
      .select({ githubCreatedAt: users.githubCreatedAt })
      .from(users)
      .where(eq(users.id, subject.userId));
    if (isNewAccount(settings, u?.githubCreatedAt ?? null, now)) {
      gross = Math.floor((gross * restriction.earnPercent) / 100);
    }
  }
  if (gross <= 0) return null;
  const [session, week, balance, debt] = await Promise.all([
    sessionCredit(db, subject.userId, subject.sourceKeyHash),
    earnedSince(db, subject.userId, new Date(now.getTime() - CREDIT_RULES.weekDays * DAY_MS)),
    creditBalance(db, subject.userId, now),
    opts.debt !== undefined
      ? Promise.resolve(opts.debt)
      : db
          .select()
          .from(inferenceCreditDebts)
          .where(eq(inferenceCreditDebts.userId, subject.userId))
          .then((r) => effectiveDebt(r[0], now)),
  ]);
  const plan = planEarn({
    gross,
    maxPerTrace: settings.creditMaxPerTraceMicros,
    earnedSoFar: session.earned,
    maxPerWeek: settings.creditMaxPerWeekMicros,
    earnedThisWeek: week,
    debt,
    balance,
    maxBalance: settings.creditMaxBalanceMicros,
  });
  return { ...plan, counted, gross };
}

/** What a clawback of this kind would take from the session right now (0 if it never earned). */
export async function computeClawback(
  db: Executor,
  userId: string,
  sourceKeyHash: string,
  kind: ClawbackKind,
): Promise<{ amount: number; earned: number; clawed: number }> {
  const s = await sessionCredit(db, userId, sourceKeyHash);
  return { amount: clawbackAmount(kind, s.earned, s.clawed), earned: s.earned, clawed: s.clawed };
}

// ------------------------------------------------------------------ mutations (inside a transaction)

/**
 * Locks the user's credit row (created on first use) and settles stale debt: debt unchanged for
 * 15 days is cleared here with its `debt_forgiven` event and flags, so whatever follows sees the
 * same 0 that reads already showed. Returns the current debt.
 */
export async function lockCredit(tx: Executor, userId: string, now: Date): Promise<number> {
  return (await lockCreditRow(tx, userId, now)).debt;
}

async function lockCreditRow(
  tx: Executor,
  userId: string,
  now: Date,
): Promise<{ debt: number; forgiven: number }> {
  await tx
    .insert(inferenceCreditDebts)
    .values({ userId, debtMicros: 0, changedAt: now })
    .onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(inferenceCreditDebts)
    .where(eq(inferenceCreditDebts.userId, userId))
    .for("update");
  if (!row || row.debtMicros <= 0) return { debt: 0, forgiven: 0 };
  if (!isDebtStale(row, now)) return { debt: row.debtMicros, forgiven: 0 };
  await forgiveDebt(tx, userId, row.debtMicros, row.changedAt, now);
  return { debt: 0, forgiven: row.debtMicros };
}

async function setDebt(tx: Executor, userId: string, debtMicros: number, now: Date) {
  await tx
    .update(inferenceCreditDebts)
    .set({ debtMicros: Math.max(0, debtMicros), changedAt: now })
    .where(eq(inferenceCreditDebts.userId, userId));
}

/** Clears stale debt, records `debt_forgiven`, and raises the forgiveness flags. Lock held. */
async function forgiveDebt(
  tx: Executor,
  userId: string,
  debtMicros: number,
  changedAt: Date,
  now: Date,
): Promise<void> {
  await setDebt(tx, userId, 0, now);
  const [event] = await tx
    .insert(inferenceCreditEvents)
    .values({
      userId,
      kind: "debt_forgiven",
      amountMicros: debtMicros,
      createdAt: now,
    })
    .returning({ id: inferenceCreditEvents.id });
  const unchangedDays = Math.floor((now.getTime() - changedAt.getTime()) / DAY_MS);
  await raiseFlag(tx, {
    userId,
    kind: "debt_forgiven",
    traceId: null,
    amountMicros: debtMicros,
    details: { forgivenMicros: debtMicros, unchangedDays },
    eventId: event!.id,
    now,
  });
  const F = CREDIT_RULES.flags;
  const recent = await countEvents(
    tx,
    userId,
    "debt_forgiven",
    new Date(now.getTime() - F.repeatDebtForgivenWindowDays * DAY_MS),
  );
  if (recent >= F.repeatDebtForgiven) {
    await raiseFlag(tx, {
      userId,
      kind: "repeat_debt_forgiven",
      traceId: null,
      amountMicros: debtMicros,
      details: {
        forgivenMicros: debtMicros,
        forgivenCount: recent,
        windowDays: F.repeatDebtForgivenWindowDays,
      },
      eventId: event!.id,
      now,
    });
  }
}

/** Spendable lots, locked, soonest-expiring first (the order every spend and clawback uses). */
async function lockSpendableLots(tx: Executor, userId: string, now: Date) {
  return tx
    .select({ id: inferenceCreditLots.id, remainingMicros: inferenceCreditLots.remainingMicros })
    .from(inferenceCreditLots)
    .where(spendable(userId, now))
    .orderBy(asc(inferenceCreditLots.expiresAt), asc(inferenceCreditLots.id))
    .for("update");
}

async function drainLots(
  tx: Executor,
  takes: { lot: { id: string; remainingMicros: number }; take: number }[],
): Promise<void> {
  for (const { lot, take } of takes) {
    await tx
      .update(inferenceCreditLots)
      .set({ remainingMicros: lot.remainingMicros - take })
      .where(eq(inferenceCreditLots.id, lot.id));
  }
}

/**
 * Spends up to `costMicros` of the user's credit, soonest-expiring lots first. Returns the amount
 * paid from credit; the caller charges the rest to the windows.
 */
export async function spendCredit(
  tx: Executor,
  userId: string,
  costMicros: number,
  now: Date,
): Promise<number> {
  if (costMicros <= 0) return 0;
  const lots = await lockSpendableLots(tx, userId, now);
  if (lots.length === 0) return 0;
  const { takes, taken } = takeFromLots(lots, costMicros);
  await drainLots(tx, takes);
  return taken;
}

export interface EarnResult extends EarnComputation {
  lotId: string | null;
  eventId: number;
}

/**
 * Earn hook: call in the same transaction that made a revision of `traceId` live while the trace
 * is published, after the trace row was updated (and while it is locked). Grants nothing unless
 * the trace is a published Traces Code trace with verified gateway totals for its owner.
 */
export async function earnForTrace(
  tx: Executor,
  traceId: string,
  now: Date,
): Promise<EarnResult | null> {
  const [t] = await tx
    .select({
      userId: traces.userId,
      status: traces.status,
      agent: traces.agent,
      sourceKeyHash: traces.sourceKeyHash,
      inputTokens: traces.inputTokens,
      outputTokens: traces.outputTokens,
    })
    .from(traces)
    .where(eq(traces.id, traceId));
  if (t?.status !== "published" || t.agent !== CREDIT_AGENT) return null;
  // Cheap exit before taking the lock: nothing to earn at all.
  const preview = await computeEarn(tx, t, now);
  if (!preview || preview.owed <= 0) return null;

  const debt = await lockCredit(tx, t.userId, now);
  const plan = await computeEarn(tx, t, now, { debt });
  if (!plan || plan.granted <= 0) return null;

  let lotId: string | null = null;
  if (plan.lot > 0) {
    lotId = newId("creditLot");
    await tx.insert(inferenceCreditLots).values({
      id: lotId,
      userId: t.userId,
      source: "earned",
      traceId,
      sourceKeyHash: t.sourceKeyHash,
      amountMicros: plan.lot,
      remainingMicros: plan.lot,
      createdAt: now,
      expiresAt: new Date(now.getTime() + CREDIT_RULES.expiryDays * DAY_MS),
    });
  }
  const [event] = await tx
    .insert(inferenceCreditEvents)
    .values({
      userId: t.userId,
      kind: "earn",
      traceId,
      sourceKeyHash: t.sourceKeyHash,
      lotId,
      tokens: plan.counted.input + plan.counted.output,
      inputTokens: plan.counted.input,
      outputTokens: plan.counted.output,
      amountMicros: plan.granted,
      createdAt: now,
    })
    .returning({ id: inferenceCreditEvents.id });
  if (plan.repay > 0) {
    await setDebt(tx, t.userId, debt - plan.repay, now);
    await tx.insert(inferenceCreditEvents).values({
      userId: t.userId,
      kind: "debt_repaid",
      traceId,
      sourceKeyHash: t.sourceKeyHash,
      amountMicros: plan.repay,
      createdAt: now,
    });
  }
  return { ...plan, lotId, eventId: event!.id };
}

export interface ClawbackResult {
  amount: number;
  fromCredit: number;
  toDebt: number;
  earned: number;
  eventId: number;
}

/**
 * Clawback hook: call in the same transaction as the owner's unpublish or delete, or a
 * moderator's removal. Does nothing when the session never earned; otherwise records the event
 * (also when the ceiling leaves nothing to take, so repeat counts stay right) and raises flags.
 */
export async function clawbackForTrace(
  tx: Executor,
  input: { traceId: string; userId: string; sourceKeyHash: string; kind: ClawbackKind },
  now: Date,
): Promise<ClawbackResult | null> {
  const { traceId, userId, sourceKeyHash, kind } = input;
  // Cheap exit before taking the lock: most traces never earned anything.
  if ((await sessionCredit(tx, userId, sourceKeyHash)).earned <= 0) return null;

  const debt = await lockCredit(tx, userId, now);
  const { amount, earned } = await computeClawback(tx, userId, sourceKeyHash, kind);
  if (earned <= 0) return null;

  let fromCredit = 0;
  if (amount > 0) {
    const lots = await lockSpendableLots(tx, userId, now);
    const { takes, taken } = takeFromLots(lots, amount);
    await drainLots(tx, takes);
    fromCredit = taken;
  }
  const toDebt = amount - fromCredit;
  if (toDebt > 0) await setDebt(tx, userId, debt + toDebt, now);
  const [event] = await tx
    .insert(inferenceCreditEvents)
    .values({
      userId,
      kind: CLAWBACK_EVENT[kind],
      traceId,
      sourceKeyHash,
      amountMicros: amount,
      fromCreditMicros: fromCredit,
      toDebtMicros: toDebt,
      createdAt: now,
    })
    .returning({ id: inferenceCreditEvents.id });
  const eventId = event!.id;

  if (toDebt > 0) {
    await raiseFlag(tx, {
      userId,
      kind: "spent_then_clawed",
      traceId,
      amountMicros: toDebt,
      details: { clawbackMicros: amount, toDebtMicros: toDebt, debtMicros: debt + toDebt },
      eventId,
      now,
    });
  }
  if (kind === "delete") {
    await raiseFlag(tx, {
      userId,
      kind: "delete_after_credit",
      traceId,
      amountMicros: earned,
      details: { earnedMicros: earned, clawbackMicros: amount },
      eventId,
      now,
    });
  }
  if (kind === "unpublish") {
    const F = CREDIT_RULES.flags;
    const session = await sessionCredit(tx, userId, sourceKeyHash);
    if (session.unpublishes >= F.repeatUnpublishSameTrace) {
      await raiseFlag(tx, {
        userId,
        kind: "repeat_unpublish",
        traceId,
        amountMicros: amount,
        details: { reason: "same_trace", unpublishes: session.unpublishes, earnedMicros: earned },
        eventId,
        now,
      });
    }
    const recent = await countEvents(
      tx,
      userId,
      "clawback_unpublish",
      new Date(now.getTime() - F.repeatUnpublishWindowDays * DAY_MS),
    );
    if (recent >= F.repeatUnpublishUser) {
      await raiseFlag(tx, {
        userId,
        kind: "repeat_unpublish",
        traceId: null,
        amountMicros: amount,
        details: {
          reason: "many_unpublishes",
          unpublishes: recent,
          windowDays: F.repeatUnpublishWindowDays,
        },
        eventId,
        now,
      });
    }
  }
  return { amount, fromCredit, toDebt, earned, eventId };
}

/**
 * Raises a flag, or bumps the open one for the same (user, kind, trace): `count` + 1,
 * `last_seen_at`, the amount added up, `details` replaced by the latest occurrence's and the
 * event id appended to `details.eventIds` (most recent `maxEventIds`). Lock held by the caller.
 */
export async function raiseFlag(
  tx: Executor,
  f: {
    userId: string;
    kind: CreditFlagKind;
    traceId: string | null;
    amountMicros: number | null;
    details: Record<string, number | string>;
    eventId: number | null;
    now: Date;
  },
): Promise<void> {
  const traceCond =
    f.traceId === null
      ? isNull(inferenceCreditFlags.traceId)
      : eq(inferenceCreditFlags.traceId, f.traceId);
  const [open] = await tx
    .select()
    .from(inferenceCreditFlags)
    .where(
      and(
        eq(inferenceCreditFlags.userId, f.userId),
        eq(inferenceCreditFlags.kind, f.kind),
        eq(inferenceCreditFlags.status, "open"),
        traceCond,
      ),
    )
    .for("update");
  const ids = (prior: unknown): number[] => {
    const list = Array.isArray(prior)
      ? prior.filter((x): x is number => typeof x === "number")
      : [];
    if (f.eventId !== null) list.push(f.eventId);
    return list.slice(-CREDIT_RULES.flags.maxEventIds);
  };
  if (open) {
    await tx
      .update(inferenceCreditFlags)
      .set({
        count: open.count + 1,
        lastSeenAt: f.now,
        amountMicros:
          f.amountMicros === null ? open.amountMicros : (open.amountMicros ?? 0) + f.amountMicros,
        details: { ...f.details, eventIds: ids(open.details.eventIds) },
      })
      .where(eq(inferenceCreditFlags.id, open.id));
    return;
  }
  await tx.insert(inferenceCreditFlags).values({
    id: newId("creditFlag"),
    userId: f.userId,
    kind: f.kind,
    severity: CREDIT_FLAG_SEVERITY[f.kind],
    traceId: f.traceId,
    amountMicros: f.amountMicros,
    details: { ...f.details, eventIds: ids([]) },
    count: 1,
    firstSeenAt: f.now,
    lastSeenAt: f.now,
    status: "open",
  });
}

// ------------------------------------------------------------------ cleanup

export interface CreditCleanupReport {
  expiredLots: number;
  forgivenDebts: number;
  sessionTotals: number;
}

/**
 * Hourly: records `expire` for lots that expired with credit left, records `debt_forgiven` (and
 * its flags) for debt unchanged for 15 days, and prunes session totals idle for 180 days.
 */
export async function runCreditCleanup(
  db: Database,
  now: Date,
  batch = 500,
): Promise<CreditCleanupReport> {
  const report: CreditCleanupReport = { expiredLots: 0, forgivenDebts: 0, sessionTotals: 0 };

  const expired = await db
    .select({ id: inferenceCreditLots.id, userId: inferenceCreditLots.userId })
    .from(inferenceCreditLots)
    .where(
      and(
        lte(inferenceCreditLots.expiresAt, now),
        isNull(inferenceCreditLots.revokedAt),
        gt(inferenceCreditLots.remainingMicros, 0),
      ),
    )
    .orderBy(asc(inferenceCreditLots.expiresAt))
    .limit(batch);
  const byUser = new Map<string, string[]>();
  for (const l of expired) byUser.set(l.userId, [...(byUser.get(l.userId) ?? []), l.id]);
  for (const [userId, lotIds] of byUser) {
    report.expiredLots += await db.transaction(async (tx) => {
      await lockCredit(tx, userId, now);
      const lots = await tx
        .select()
        .from(inferenceCreditLots)
        .where(
          and(
            inArray(inferenceCreditLots.id, lotIds),
            lte(inferenceCreditLots.expiresAt, now),
            isNull(inferenceCreditLots.revokedAt),
            gt(inferenceCreditLots.remainingMicros, 0),
          ),
        )
        .for("update");
      for (const lot of lots) {
        await tx
          .update(inferenceCreditLots)
          .set({ remainingMicros: 0 })
          .where(eq(inferenceCreditLots.id, lot.id));
        await tx.insert(inferenceCreditEvents).values({
          userId,
          kind: "expire",
          traceId: lot.traceId,
          sourceKeyHash: lot.sourceKeyHash,
          lotId: lot.id,
          amountMicros: lot.remainingMicros,
          fromCreditMicros: lot.remainingMicros,
          createdAt: now,
        });
      }
      return lots.length;
    });
  }

  const staleBefore = new Date(now.getTime() - CREDIT_RULES.debtForgivenessDays * DAY_MS);
  const stale = await db
    .select({ userId: inferenceCreditDebts.userId })
    .from(inferenceCreditDebts)
    .where(
      and(gt(inferenceCreditDebts.debtMicros, 0), lte(inferenceCreditDebts.changedAt, staleBefore)),
    )
    .limit(batch);
  for (const { userId } of stale) {
    const { forgiven } = await db.transaction((tx) => lockCreditRow(tx, userId, now));
    if (forgiven > 0) report.forgivenDebts++;
  }

  const totals = await db
    .delete(inferenceSessionTotals)
    .where(
      lte(
        inferenceSessionTotals.lastAt,
        new Date(now.getTime() - CREDIT_RULES.sessionTotalsRetentionDays * DAY_MS),
      ),
    )
    .returning({ userId: inferenceSessionTotals.userId });
  report.sessionTotals = totals.length;
  return report;
}

// ------------------------------------------------------------------ owner-facing service

export type CreditLotStatus = "active" | "spent" | "expired" | "revoked";

export function lotStatus(
  lot: Pick<CreditLotRow, "remainingMicros" | "expiresAt" | "revokedAt">,
  now: Date,
): CreditLotStatus {
  if (lot.revokedAt) return "revoked";
  if (lot.expiresAt.getTime() <= now.getTime()) return "expired";
  return lot.remainingMicros > 0 ? "active" : "spent";
}

export type CreditService = ReturnType<typeof createCreditService>;

/** What owners see about their credit, and the estimates the publish/unpublish/delete dialogs show. */
export function createCreditService(ctx: Pick<ServiceContext, "db" | "clock">) {
  const { db, clock } = ctx;

  /** Balance, debt, lots (newest first) and history for `/settings/usage`. */
  async function summary(viewer: Viewer, opts: { lots?: number; events?: number } = {}) {
    const v = requireViewer(viewer);
    const now = clock.now();
    const [state, lots, events] = await Promise.all([
      creditState(db, v.userId, now),
      db
        .select()
        .from(inferenceCreditLots)
        .where(eq(inferenceCreditLots.userId, v.userId))
        .orderBy(desc(inferenceCreditLots.createdAt), desc(inferenceCreditLots.id))
        .limit(Math.min(opts.lots ?? 50, 200)),
      db
        .select({
          id: inferenceCreditEvents.id,
          kind: inferenceCreditEvents.kind,
          traceId: inferenceCreditEvents.traceId,
          tokens: inferenceCreditEvents.tokens,
          inputTokens: inferenceCreditEvents.inputTokens,
          outputTokens: inferenceCreditEvents.outputTokens,
          amountMicros: inferenceCreditEvents.amountMicros,
          fromCreditMicros: inferenceCreditEvents.fromCreditMicros,
          toDebtMicros: inferenceCreditEvents.toDebtMicros,
          createdAt: inferenceCreditEvents.createdAt,
        })
        .from(inferenceCreditEvents)
        .where(eq(inferenceCreditEvents.userId, v.userId))
        .orderBy(desc(inferenceCreditEvents.id))
        .limit(Math.min(opts.events ?? 100, 500)),
    ]);
    return {
      ...state,
      lots: lots.map((l) => ({
        id: l.id,
        source: l.source,
        traceId: l.traceId,
        amountMicros: l.amountMicros,
        remainingMicros: l.remainingMicros,
        createdAt: l.createdAt,
        expiresAt: l.expiresAt,
        status: lotStatus(l, now),
      })),
      events,
    };
  }

  async function loadOwnTrace(traceId: string, viewer: Viewer) {
    const v = requireViewer(viewer);
    const [t] = await db
      .select({
        id: traces.id,
        userId: traces.userId,
        status: traces.status,
        agent: traces.agent,
        sourceKeyHash: traces.sourceKeyHash,
        inputTokens: traces.inputTokens,
        outputTokens: traces.outputTokens,
      })
      .from(traces)
      .where(eq(traces.id, traceId));
    if (!t || t.status === "removed") throw notFound("Trace");
    if (t.userId !== v.userId) throw forbidden("Only the owner can do this");
    return t;
  }

  /**
   * About how much credit publishing would earn now (micro-USD), from the same math as the earn
   * hook. `claimed` overrides the live revision's tokens (e.g. a pending revision's).
   */
  async function estimatePublish(
    traceId: string,
    viewer: Viewer,
    claimed?: { inputTokens: number | null; outputTokens: number | null },
  ): Promise<{ micros: number; repayMicros: number }> {
    const t = await loadOwnTrace(traceId, viewer);
    const r = await computeEarn(db, { ...t, ...(claimed ?? {}) }, clock.now());
    return { micros: r?.granted ?? 0, repayMicros: r?.repay ?? 0 };
  }

  /** What unpublishing or deleting would take back now (micro-USD; 0 when nothing). */
  async function estimateClawback(
    traceId: string,
    viewer: Viewer,
    kind: Exclude<ClawbackKind, "moderation">,
  ): Promise<number> {
    const t = await loadOwnTrace(traceId, viewer);
    return (await computeClawback(db, t.userId, t.sourceKeyHash, kind)).amount;
  }

  /**
   * The current earn rates and caps, for the public Traces Code page. Public on purpose: these
   * are the credit settings people earn under, and nothing else from `inference_settings`.
   */
  async function earnTerms(): Promise<CreditEarnTerms> {
    const s = await loadCreditSettings(db);
    return {
      inputMicrosPerMtok: s.creditInputMicrosPerMtok,
      outputMicrosPerMtok: s.creditOutputMicrosPerMtok,
      maxPerTraceMicros: s.creditMaxPerTraceMicros,
      maxPerWeekMicros: s.creditMaxPerWeekMicros,
      maxBalanceMicros: s.creditMaxBalanceMicros,
      newAccount: newAccountEarning(s),
    };
  }

  return { summary, estimatePublish, estimateClawback, earnTerms };
}

// ------------------------------------------------------------------ admin service

export interface CreditFlagFilter {
  status?: CreditFlagStatus;
  kind?: CreditFlagKind;
  severity?: CreditFlagSeverity;
  userId?: string;
  limit?: number;
  offset?: number;
}

export interface CreditFlagListItem {
  flag: CreditFlagRow;
  username: string | null;
  reviewerUsername: string | null;
}

const MAX_NOTE = 500;

function noteOf(note: string | null | undefined): string | null {
  const s = note?.trim() ?? "";
  return s ? s.slice(0, MAX_NOTE) : null;
}

export type CreditAdminService = ReturnType<typeof createCreditAdminService>;

/**
 * Admin credit tools: per-user balance/debt/lots/events/flags, grant and revoke credit, clear
 * debt, and the flags queue. Every mutation writes `audit_log` in its transaction.
 */
export function createCreditAdminService(ctx: Pick<ServiceContext, "db" | "clock">) {
  const { db, clock } = ctx;

  function audit(
    tx: Executor,
    actorId: string,
    action: string,
    targetType: string,
    targetId: string,
    details: Record<string, unknown> = {},
  ) {
    return writeAudit(tx, { actorId, action, targetType, targetId, details }, clock.now());
  }

  async function findUser(username: string) {
    const [u] = await db
      .select({ id: users.id, username: users.username, bannedAt: users.bannedAt })
      .from(users)
      .where(sql`lower(${users.username}) = lower(${username.trim().replace(/^@/, "")})`);
    if (!u) throw notFound("User");
    return u;
  }

  async function requireUser(tx: Executor, userId: string) {
    const [u] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (!u) throw notFound("User");
  }

  /** Everything the per-user credit panel shows, looked up by username. */
  async function userCredit(viewer: Viewer, username: string) {
    requireAdmin(viewer);
    const user = await findUser(username);
    const now = clock.now();
    const [state, debtRow, lots, events, flags] = await Promise.all([
      creditState(db, user.id, now),
      db.select().from(inferenceCreditDebts).where(eq(inferenceCreditDebts.userId, user.id)),
      db
        .select()
        .from(inferenceCreditLots)
        .where(eq(inferenceCreditLots.userId, user.id))
        .orderBy(desc(inferenceCreditLots.createdAt), desc(inferenceCreditLots.id))
        .limit(100),
      db
        .select({ event: inferenceCreditEvents, actorUsername: users.username })
        .from(inferenceCreditEvents)
        .leftJoin(users, eq(users.id, inferenceCreditEvents.actorId))
        .where(eq(inferenceCreditEvents.userId, user.id))
        .orderBy(desc(inferenceCreditEvents.id))
        .limit(200),
      db
        .select()
        .from(inferenceCreditFlags)
        .where(eq(inferenceCreditFlags.userId, user.id))
        .orderBy(desc(inferenceCreditFlags.lastSeenAt))
        .limit(100),
    ]);
    const raw = debtRow[0];
    return {
      user,
      ...state,
      /** Stored debt before the 15-day rule (admins see both). */
      storedDebtMicros: raw?.debtMicros ?? 0,
      debtChangedAt: raw && raw.debtMicros > 0 ? raw.changedAt : null,
      lots: lots.map((l) => ({ ...l, status: lotStatus(l, now) })),
      events: events.map((e) => ({ ...e.event, actorUsername: e.actorUsername })),
      flags,
    };
  }

  /** Grants an admin lot (does not repay debt; clear debt separately). */
  async function grant(
    viewer: Viewer,
    userId: string,
    input: { usd: number; expiresInDays?: number; note?: string | null },
  ) {
    const admin = requireAdmin(viewer);
    if (
      !Number.isFinite(input.usd) ||
      input.usd <= 0 ||
      input.usd > CREDIT_RULES.adminGrantMaxUsd
    ) {
      throw badRequest(
        `Amount must be more than 0 and at most ${CREDIT_RULES.adminGrantMaxUsd} USD`,
      );
    }
    const micros = Math.round(input.usd * 1_000_000);
    if (micros <= 0) throw badRequest("Amount must be at least 0.000001 USD");
    const days = input.expiresInDays ?? CREDIT_RULES.expiryDays;
    if (!Number.isInteger(days) || days < 1 || days > CREDIT_RULES.adminGrantMaxDays) {
      throw badRequest(`Expiry must be 1 to ${CREDIT_RULES.adminGrantMaxDays} days`);
    }
    const note = noteOf(input.note);
    const now = clock.now();
    return db.transaction(async (tx) => {
      await requireUser(tx, userId);
      await lockCredit(tx, userId, now);
      const lotId = newId("creditLot");
      await tx.insert(inferenceCreditLots).values({
        id: lotId,
        userId,
        source: "admin",
        amountMicros: micros,
        remainingMicros: micros,
        createdAt: now,
        expiresAt: new Date(now.getTime() + days * DAY_MS),
      });
      await tx.insert(inferenceCreditEvents).values({
        userId,
        kind: "admin_grant",
        lotId,
        amountMicros: micros,
        actorId: admin.userId,
        note,
        createdAt: now,
      });
      await audit(tx, admin.userId, "inference.credit.grant", "user", userId, {
        lotId,
        amountMicros: micros,
        expiresInDays: days,
        note,
      });
      return { lotId, amountMicros: micros };
    });
  }

  /** Revokes one lot, or every spendable lot when `lotId` is omitted. */
  async function revoke(
    viewer: Viewer,
    userId: string,
    input: { lotId?: string | null; note?: string | null } = {},
  ) {
    const admin = requireAdmin(viewer);
    const note = noteOf(input.note);
    const now = clock.now();
    return db.transaction(async (tx) => {
      await requireUser(tx, userId);
      await lockCredit(tx, userId, now);
      let lots: CreditLotRow[];
      if (input.lotId) {
        lots = await tx
          .select()
          .from(inferenceCreditLots)
          .where(
            and(eq(inferenceCreditLots.id, input.lotId), eq(inferenceCreditLots.userId, userId)),
          )
          .for("update");
        if (lots.length === 0) throw notFound("Credit lot");
        if (lotStatus(lots[0]!, now) !== "active")
          throw conflict("This lot has no spendable credit left");
      } else {
        lots = await tx
          .select()
          .from(inferenceCreditLots)
          .where(spendable(userId, now))
          .orderBy(asc(inferenceCreditLots.expiresAt), asc(inferenceCreditLots.id))
          .for("update");
        if (lots.length === 0) throw conflict("This user has no spendable credit");
      }
      let total = 0;
      for (const lot of lots) {
        await tx
          .update(inferenceCreditLots)
          .set({ remainingMicros: 0, revokedAt: now })
          .where(eq(inferenceCreditLots.id, lot.id));
        await tx.insert(inferenceCreditEvents).values({
          userId,
          kind: "admin_revoke",
          traceId: lot.traceId,
          sourceKeyHash: lot.sourceKeyHash,
          lotId: lot.id,
          amountMicros: lot.remainingMicros,
          fromCreditMicros: lot.remainingMicros,
          actorId: admin.userId,
          note,
          createdAt: now,
        });
        total += lot.remainingMicros;
      }
      await audit(tx, admin.userId, "inference.credit.revoke", "user", userId, {
        lotIds: lots.map((l) => l.id),
        amountMicros: total,
        note,
      });
      return { lots: lots.length, amountMicros: total };
    });
  }

  /** Clears the user's debt (stale debt is recorded as forgiven first, as everywhere). */
  async function clearDebt(viewer: Viewer, userId: string, input: { note?: string | null } = {}) {
    const admin = requireAdmin(viewer);
    const note = noteOf(input.note);
    const now = clock.now();
    return db.transaction(async (tx) => {
      await requireUser(tx, userId);
      const debt = await lockCredit(tx, userId, now);
      if (debt <= 0) throw conflict("This user has no debt");
      await setDebt(tx, userId, 0, now);
      await tx.insert(inferenceCreditEvents).values({
        userId,
        kind: "admin_debt_cleared",
        amountMicros: debt,
        actorId: admin.userId,
        note,
        createdAt: now,
      });
      await audit(tx, admin.userId, "inference.credit.clear_debt", "user", userId, {
        amountMicros: debt,
        note,
      });
      return { amountMicros: debt };
    });
  }

  /** The flags queue (newest activity first), with usernames. */
  async function listFlags(viewer: Viewer, filter: CreditFlagFilter = {}) {
    requireAdmin(viewer);
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const offset = Math.max(filter.offset ?? 0, 0);
    const conds = [];
    if (filter.status) conds.push(eq(inferenceCreditFlags.status, filter.status));
    if (filter.kind) conds.push(eq(inferenceCreditFlags.kind, filter.kind));
    if (filter.severity) conds.push(eq(inferenceCreditFlags.severity, filter.severity));
    if (filter.userId) conds.push(eq(inferenceCreditFlags.userId, filter.userId));
    const rows = await db
      .select({ flag: inferenceCreditFlags, username: users.username })
      .from(inferenceCreditFlags)
      .leftJoin(users, eq(users.id, inferenceCreditFlags.userId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(inferenceCreditFlags.lastSeenAt), desc(inferenceCreditFlags.id))
      .limit(limit + 1)
      .offset(offset);
    const page = rows.slice(0, limit);
    const reviewerIds = [
      ...new Set(page.map((r) => r.flag.reviewedBy).filter((x): x is string => Boolean(x))),
    ];
    const reviewers = reviewerIds.length
      ? await db
          .select({ id: users.id, username: users.username })
          .from(users)
          .where(inArray(users.id, reviewerIds))
      : [];
    const names = new Map(reviewers.map((r) => [r.id, r.username]));
    return {
      items: page.map(
        (r): CreditFlagListItem => ({
          flag: r.flag,
          username: r.username,
          reviewerUsername: r.flag.reviewedBy ? (names.get(r.flag.reviewedBy) ?? null) : null,
        }),
      ),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }

  async function openFlagCount(viewer: Viewer): Promise<number> {
    requireAdmin(viewer);
    const [r] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(inferenceCreditFlags)
      .where(eq(inferenceCreditFlags.status, "open"));
    return num(r?.n);
  }

  /** Marks an open flag reviewed or dismissed, with an optional note. */
  async function reviewFlag(
    viewer: Viewer,
    flagId: string,
    input: { status: Exclude<CreditFlagStatus, "open">; note?: string | null },
  ) {
    const admin = requireAdmin(viewer);
    if (input.status !== "reviewed" && input.status !== "dismissed")
      throw badRequest("Status must be reviewed or dismissed");
    const note = noteOf(input.note);
    const now = clock.now();
    return db.transaction(async (tx) => {
      const [row] = await tx
        .update(inferenceCreditFlags)
        .set({ status: input.status, reviewedAt: now, reviewedBy: admin.userId, reviewNote: note })
        .where(and(eq(inferenceCreditFlags.id, flagId), eq(inferenceCreditFlags.status, "open")))
        .returning();
      if (!row) {
        const [exists] = await tx
          .select({ id: inferenceCreditFlags.id })
          .from(inferenceCreditFlags)
          .where(eq(inferenceCreditFlags.id, flagId));
        if (!exists) throw notFound("Flag");
        throw conflict("This flag was already reviewed");
      }
      await audit(
        tx,
        admin.userId,
        input.status === "reviewed"
          ? "inference.credit_flag.review"
          : "inference.credit_flag.dismiss",
        "user",
        row.userId,
        { flagId, kind: row.kind, traceId: row.traceId, note },
      );
      return row;
    });
  }

  return {
    userCredit,
    grant,
    revoke,
    clearDebt,
    listFlags,
    openFlagCount,
    reviewFlag,
  };
}
