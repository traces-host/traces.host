/**
 * Inference configuration, limits, routing state and usage (docs/plans/AGENT_PLAN.md §2, §4).
 *
 * Two facades over the same tables:
 * - `createInferenceAdminService`: admin CRUD (every mutation is audited) and usage reports.
 * - `createInferenceRuntimeService`: what the gateway (and web's usage pages) need per request:
 *   a config snapshot, a user's limit state, sticky routes, round-robin cursors, usage recording.
 *
 * Money is integer micro-USD everywhere; prices are USD per 1M tokens. No prompt or response
 * content is ever stored here. Credit (docs/plans/AGENT_PLAN.md §9) is spent before the windows; its
 * rules live in `credit.ts`.
 */
import {
  type Catalog,
  type UsageResponse,
  type UsageWindowKind,
  WINDOW_DURATION_MS,
} from "@traces-host/agent-protocol";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import {
  DEFAULT_ANTHROPIC_BETA_ALLOWLIST,
  type InferenceFormat,
  type InferenceModelRouteRow,
  type InferenceModelRow,
  type InferenceProviderKeyRow,
  type InferenceProviderRow,
  type InferenceSettingsRow,
  type InferenceUsageStatus,
  inferenceModelRoutes,
  inferenceModels,
  inferenceProviderKeys,
  inferenceProviders,
  inferenceSessionAffinity,
  inferenceSessionTotals,
  inferenceSettings,
  inferenceUsage,
  inferenceUsageWindows,
  inferenceUserLimits,
  users,
} from "../db/schema.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import { newId } from "../ids.js";
import type { SecretBox } from "../util/secret-box.js";
import { creditBalance, creditState, spendCredit } from "./credit.js";
import { DAY_MS, isNewAccount } from "./new-account.js";
import { requireAdmin, sqlNow, type Viewer, writeAudit } from "./shared.js";

export const WINDOW_KINDS: readonly UsageWindowKind[] = ["5h", "week"];
const MAX_USD = 1_000_000;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// ------------------------------------------------------------------ pure helpers

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ModelPrices {
  priceInput: number;
  priceOutput: number;
  priceCacheRead: number;
  priceCacheWrite: number;
}

/** Cost in micro-USD: tokens × USD-per-1M-tokens works out to micro-USD directly. */
export function costMicros(t: TokenCounts, p: ModelPrices): number {
  const raw =
    t.inputTokens * p.priceInput +
    t.outputTokens * p.priceOutput +
    t.cacheReadTokens * p.priceCacheRead +
    t.cacheWriteTokens * p.priceCacheWrite;
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
}

export { isNewAccount };

/**
 * A model can be served only with non-zero input, output and cache-read prices: tokens priced at
 * 0 cost $0, so no window, credit balance or global cap ever sees them
 * (docs/plans/PRODUCTION_READINESS_PLAN.md G16). Both upstream formats report cache reads, so a
 * free cache read would let a long cached prompt run uncapped. Cache writes happen only on
 * Anthropic-format routes (`routeIsPriced`).
 */
export function isPriced(
  p: Pick<ModelPrices, "priceInput" | "priceOutput" | "priceCacheRead">,
): boolean {
  return p.priceInput > 0 && p.priceOutput > 0 && p.priceCacheRead > 0;
}

/**
 * Whether a route to `provider` can serve a priced model (G16): an Anthropic-format upstream
 * writes the prompt cache (the agent's `cache_control` passes through), so the model also needs a
 * cache-write price there. OpenAI-compatible upstreams report no cache writes.
 */
export function routeIsPriced(
  model: Pick<ModelPrices, "priceCacheWrite">,
  provider: Pick<InferenceProviderRow, "format">,
): boolean {
  return provider.format !== "anthropic" || model.priceCacheWrite > 0;
}

/**
 * Why the settings don't allow serving inference, or null when they do: switched off, or switched
 * on without both default limits and a global cap (G3). `updateSettings` refuses the second case,
 * but a row enabled before that check existed would skip it, so the gateway asks too (G17).
 */
export function inferenceBlocker(
  s: Pick<
    InferenceSettingsRow,
    | "enabled"
    | "defaultLimit5hMicros"
    | "defaultLimitWeekMicros"
    | "globalLimitHourMicros"
    | "globalLimitDayMicros"
  >,
): "disabled" | "missing_default_limits" | "missing_global_cap" | null {
  if (!s.enabled) return "disabled";
  if (s.defaultLimit5hMicros === null || s.defaultLimitWeekMicros === null) {
    return "missing_default_limits";
  }
  if (s.globalLimitHourMicros === null && s.globalLimitDayMicros === null) {
    return "missing_global_cap";
  }
  return null;
}

export interface EffectiveLimits {
  "5h": number | null;
  week: number | null;
}

/**
 * A user's limits: a per-user override wins, then the new-account limits for a new account, then
 * the defaults. Null means unlimited.
 */
export function effectiveLimits(
  settings: Pick<InferenceSettingsRow, "defaultLimit5hMicros" | "defaultLimitWeekMicros"> &
    Partial<Pick<InferenceSettingsRow, "newAccountLimit5hMicros" | "newAccountLimitWeekMicros">>,
  override: { limit5hMicros: number | null; limitWeekMicros: number | null } | null,
  newAccount = false,
): EffectiveLimits {
  const fresh5h = newAccount ? (settings.newAccountLimit5hMicros ?? null) : null;
  const freshWeek = newAccount ? (settings.newAccountLimitWeekMicros ?? null) : null;
  return {
    "5h": override?.limit5hMicros ?? fresh5h ?? settings.defaultLimit5hMicros ?? null,
    week: override?.limitWeekMicros ?? freshWeek ?? settings.defaultLimitWeekMicros ?? null,
  };
}

export interface WindowState {
  kind: UsageWindowKind;
  /** Spend in the active window (0 when none is active). */
  spentMicros: number;
  /** When the active window resets; null when no window is active. */
  resetsAt: Date | null;
}

export function windowState(
  kind: UsageWindowKind,
  row: { startedAt: Date; spentMicros: number } | undefined,
  now: Date,
): WindowState {
  if (!row) return { kind, spentMicros: 0, resetsAt: null };
  const resetsAt = new Date(row.startedAt.getTime() + WINDOW_DURATION_MS[kind]);
  if (resetsAt.getTime() <= now.getTime()) return { kind, spentMicros: 0, resetsAt: null };
  return { kind, spentMicros: row.spentMicros, resetsAt };
}

function usdToMicrosChecked(field: string, usd: number | null | undefined): number | null {
  if (usd === null || usd === undefined) return null;
  if (!Number.isFinite(usd) || usd < 0 || usd > MAX_USD) {
    throw badRequest(`${field} must be between 0 and ${MAX_USD} USD`);
  }
  return Math.round(usd * 1_000_000);
}

function priceChecked(field: string, v: number | undefined): number | undefined {
  if (v === undefined) return undefined;
  if (!Number.isFinite(v) || v < 0 || v > 100_000) {
    throw badRequest(`${field} must be a price in USD per 1M tokens (0 to 100000)`);
  }
  return v;
}

function intChecked(field: string, v: number | undefined, min: number, max: number) {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || v < min || v > max) {
    throw badRequest(`${field} must be an integer between ${min} and ${max}`);
  }
  return v;
}

/** https only, except plain http to localhost (handy for a local fake upstream in dev). */
export function normalizeBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw badRequest("Base URL is not a valid URL");
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw badRequest("Base URL must use https");
  }
  if (u.username || u.password) throw badRequest("Put credentials in a provider key, not the URL");
  if (u.search || u.hash) throw badRequest("Base URL must not have a query string or fragment");
  return u.toString().replace(/\/+$/, "");
}

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "host",
  "content-length",
  "content-type",
  "cookie",
]);

function normalizeHeaders(
  h: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (h === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (!HEADER_NAME_RE.test(k)) throw badRequest(`Invalid header name: ${k}`);
    if (RESERVED_HEADERS.has(k.toLowerCase())) {
      throw badRequest(`Header ${k} is managed by the gateway (put secrets in provider keys)`);
    }
    if (typeof v !== "string" || v.length > 1024 || /[\r\n]/.test(v)) {
      throw badRequest(`Invalid value for header ${k}`);
    }
    out[k] = v;
  }
  if (Object.keys(out).length > 20) throw badRequest("At most 20 extra headers");
  return out;
}

function requireBox(box: SecretBox | null | undefined): SecretBox {
  if (!box) {
    throw new AppError("internal", "SECRETS_ENCRYPTION_KEY is not configured", { status: 503 });
  }
  return box;
}

function last4(secret: string): string {
  return secret.length <= 4 ? "****" : secret.slice(-4);
}

// ------------------------------------------------------------------ snapshot (gateway cache)

export interface KeyMeta {
  id: string;
  providerId: string;
  label: string;
  /** Sealed; the gateway opens it lazily and caches the plaintext in memory only. */
  secret: string;
  enabled: boolean;
  status: InferenceProviderKeyRow["status"];
}

export interface InferenceSnapshot {
  settings: InferenceSettingsRow;
  models: Map<string, InferenceModelRow>;
  /** Routes by model id, sorted by priority then provider id. */
  routes: Map<string, InferenceModelRouteRow[]>;
  providers: Map<string, InferenceProviderRow>;
  /** Keys by provider id, sorted by id (stable order for round-robin). */
  keys: Map<string, KeyMeta[]>;
  loadedAt: Date;
}

const DEFAULT_SETTINGS = (now: Date): InferenceSettingsRow => ({
  id: 1,
  enabled: false,
  defaultLimit5hMicros: null,
  defaultLimitWeekMicros: null,
  maxConcurrentRequests: 4,
  creditInputMicrosPerMtok: null,
  creditOutputMicrosPerMtok: null,
  creditMaxPerTraceMicros: null,
  creditMaxPerWeekMicros: null,
  creditMaxBalanceMicros: null,
  globalLimitHourMicros: null,
  globalLimitDayMicros: null,
  newAccountMinGithubAgeDays: null,
  newAccountLimit5hMicros: null,
  newAccountLimitWeekMicros: null,
  newAccountCreditEarnPercent: 100,
  anthropicBetaAllowlist: [...DEFAULT_ANTHROPIC_BETA_ALLOWLIST],
  updatedAt: now,
  updatedBy: null,
});

/**
 * The public catalog the agent sees: enabled, priced models (G16) that have at least one enabled,
 * priced route to an enabled provider.
 */
export function buildCatalog(snap: InferenceSnapshot): Catalog {
  const models = [...snap.models.values()]
    .filter(
      (m) =>
        m.enabled &&
        isPriced(m) &&
        (snap.routes.get(m.id) ?? []).some((r) => {
          const p = snap.providers.get(r.providerId);
          return r.enabled && p?.enabled === true && routeIsPriced(m, p);
        }),
    )
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const def = models.find((m) => m.isDefault) ?? models[0] ?? null;
  return {
    enabled: snap.settings.enabled,
    defaultModel: def?.id ?? null,
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      description: m.description,
      contextWindow: m.contextWindow,
      maxOutputTokens: m.maxOutputTokens,
      reasoning: m.reasoning,
      vision: m.vision,
      cost: {
        input: m.priceInput,
        output: m.priceOutput,
        cacheRead: m.priceCacheRead,
        cacheWrite: m.priceCacheWrite,
      },
    })),
  };
}

// ------------------------------------------------------------------ runtime service

export interface UserInferenceState {
  userId: string;
  banned: boolean;
  blocked: boolean;
  /** New-account rules apply (`isNewAccount`). */
  newAccount: boolean;
  limits: EffectiveLimits;
  windows: Record<UsageWindowKind, WindowState>;
  /** Spendable credit (micro-USD). While it is above 0, the windows don't gate requests. */
  creditMicros: number;
}

export interface RecordUsageInput extends TokenCounts {
  userId: string;
  modelId: string;
  providerId: string | null;
  keyId: string | null;
  sessionKey: string | null;
  costMicros: number;
  /**
   * The token counts (and so the cost) include an estimate, because the upstream never reported
   * usage in full (docs/plans/BETA_READINESS_PLAN.md G2).
   */
  estimated?: boolean;
  /**
   * What the upstream actually reported, when `estimated`. Credit is earned on served tokens, so
   * the session totals grow by these counts, never by an estimate.
   */
  reported?: { inputTokens: number; outputTokens: number };
  status: InferenceUsageStatus;
  httpStatus: number | null;
  durationMs: number | null;
  /** When the request started; windows opened by this request start here. */
  startedAt: Date;
  /**
   * The gateway's id for the request. A second write with the same id records nothing and
   * returns the first one's result, so a retried write never charges twice
   * (docs/plans/BETA_READINESS_PLAN.md G5).
   */
  requestId?: string;
}

export interface GlobalSpendTotals {
  hourMicros: number;
  dayMicros: number;
}

export type InferenceRuntimeService = ReturnType<typeof createInferenceRuntimeService>;

export function createInferenceRuntimeService(
  ctx: Pick<ServiceContext, "db" | "clock" | "config">,
) {
  const { db, clock } = ctx;

  async function loadSettings(): Promise<InferenceSettingsRow> {
    const [row] = await db.select().from(inferenceSettings).where(eq(inferenceSettings.id, 1));
    return row ?? DEFAULT_SETTINGS(clock.now());
  }

  async function loadSnapshot(): Promise<InferenceSnapshot> {
    const [settings, models, routes, providers, keys] = await Promise.all([
      loadSettings(),
      db.select().from(inferenceModels),
      db
        .select()
        .from(inferenceModelRoutes)
        .orderBy(asc(inferenceModelRoutes.priority), asc(inferenceModelRoutes.providerId)),
      db.select().from(inferenceProviders),
      db
        .select({
          id: inferenceProviderKeys.id,
          providerId: inferenceProviderKeys.providerId,
          label: inferenceProviderKeys.label,
          secret: inferenceProviderKeys.secret,
          enabled: inferenceProviderKeys.enabled,
          status: inferenceProviderKeys.status,
        })
        .from(inferenceProviderKeys)
        .orderBy(asc(inferenceProviderKeys.id)),
    ]);
    const routeMap = new Map<string, InferenceModelRouteRow[]>();
    for (const r of routes) {
      const list = routeMap.get(r.modelId) ?? [];
      list.push(r);
      routeMap.set(r.modelId, list);
    }
    const keyMap = new Map<string, KeyMeta[]>();
    for (const k of keys) {
      const list = keyMap.get(k.providerId) ?? [];
      list.push(k);
      keyMap.set(k.providerId, list);
    }
    return {
      settings,
      models: new Map(models.map((m) => [m.id, m])),
      routes: routeMap,
      providers: new Map(providers.map((p) => [p.id, p])),
      keys: keyMap,
      loadedAt: clock.now(),
    };
  }

  /** Opens a sealed provider key. Throws when SECRETS_ENCRYPTION_KEY is missing or wrong. */
  function openKey(sealed: string): string {
    return requireBox(ctx.config.secretBox).open(sealed);
  }

  async function userState(
    userId: string,
    settings?: InferenceSettingsRow,
  ): Promise<UserInferenceState | null> {
    const [user] = await db
      .select({ id: users.id, bannedAt: users.bannedAt, githubCreatedAt: users.githubCreatedAt })
      .from(users)
      .where(eq(users.id, userId));
    if (!user) return null;
    const now = clock.now();
    const [s, override, windows, credit] = await Promise.all([
      settings ? Promise.resolve(settings) : loadSettings(),
      db
        .select()
        .from(inferenceUserLimits)
        .where(eq(inferenceUserLimits.userId, userId))
        .then((r) => r[0] ?? null),
      db.select().from(inferenceUsageWindows).where(eq(inferenceUsageWindows.userId, userId)),
      creditBalance(db, userId, now),
    ]);
    const byKind = new Map(windows.map((w) => [w.kind, w]));
    const newAccount = isNewAccount(s, user.githubCreatedAt, now);
    return {
      userId,
      banned: user.bannedAt !== null,
      blocked: override?.blocked ?? false,
      newAccount,
      limits: effectiveLimits(s, override, newAccount),
      windows: {
        "5h": windowState("5h", byKind.get("5h"), now),
        week: windowState("week", byKind.get("week"), now),
      },
      creditMicros: credit,
    };
  }

  /**
   * Records one request in one transaction: credit is spent first (unexpired lots,
   * soonest-expiring first), the rest is charged to both spend windows, the ledger row records
   * both parts, and the session's verified token totals grow by the reported counts (`ok` and
   * `aborted` requests; an estimate never counts toward earning). A
   * window that has elapsed (or never started) restarts at `startedAt` with the charged amount;
   * requests fully paid from credit (or free) never open a window.
   */
  async function recordUsage(
    input: RecordUsageInput,
  ): Promise<{ creditMicros: number; duplicate: boolean }> {
    const cost = Math.max(0, Math.round(input.costMicros));
    const requestId = input.requestId || null;
    return db.transaction(async (tx) => {
      if (requestId) {
        // A retry of a write that did commit (the connection failed after COMMIT). Two writes
        // racing past this check both insert; the unique index fails one, which rolls back.
        const [seen] = await tx
          .select({ creditMicros: inferenceUsage.creditMicros })
          .from(inferenceUsage)
          .where(eq(inferenceUsage.requestId, requestId));
        if (seen) return { creditMicros: Number(seen.creditMicros), duplicate: true };
      }
      const now = clock.now();
      const credit = await spendCredit(tx, input.userId, cost, now);
      const charged = cost - credit;
      await tx.insert(inferenceUsage).values({
        userId: input.userId,
        modelId: input.modelId,
        providerId: input.providerId,
        keyId: input.keyId,
        sessionKey: input.sessionKey,
        inputTokens: clampInt(input.inputTokens),
        outputTokens: clampInt(input.outputTokens),
        cacheReadTokens: clampInt(input.cacheReadTokens),
        cacheWriteTokens: clampInt(input.cacheWriteTokens),
        costMicros: cost,
        creditMicros: credit,
        estimated: input.estimated === true,
        requestId,
        status: input.status,
        httpStatus: input.httpStatus,
        durationMs: input.durationMs === null ? null : clampInt(input.durationMs),
        createdAt: now,
      });
      if (input.sessionKey && (input.status === "ok" || input.status === "aborted")) {
        const served = input.estimated && input.reported ? input.reported : input;
        const inputTokens = clampInt(served.inputTokens);
        const outputTokens = clampInt(served.outputTokens);
        await tx
          .insert(inferenceSessionTotals)
          .values({
            userId: input.userId,
            sessionKey: input.sessionKey,
            inputTokens,
            outputTokens,
            requestCount: 1,
            firstAt: now,
            lastAt: now,
          })
          .onConflictDoUpdate({
            target: [inferenceSessionTotals.userId, inferenceSessionTotals.sessionKey],
            set: {
              inputTokens: sql`${inferenceSessionTotals.inputTokens} + ${inputTokens}`,
              outputTokens: sql`${inferenceSessionTotals.outputTokens} + ${outputTokens}`,
              requestCount: sql`${inferenceSessionTotals.requestCount} + 1`,
              lastAt: now,
            },
          });
      }
      if (charged > 0) {
        for (const kind of WINDOW_KINDS) {
          // Dates inside sql`` have no column to encode them, and drizzle's postgres-js driver
          // passes them through raw (which fails), so they go in as timestamptz literals.
          const cutoff = sqlNow(new Date(input.startedAt.getTime() - WINDOW_DURATION_MS[kind]));
          const restart = sqlNow(input.startedAt);
          await tx
            .insert(inferenceUsageWindows)
            .values({
              userId: input.userId,
              kind,
              startedAt: input.startedAt,
              spentMicros: charged,
            })
            .onConflictDoUpdate({
              target: [inferenceUsageWindows.userId, inferenceUsageWindows.kind],
              set: {
                startedAt: sql`case when ${inferenceUsageWindows.startedAt} <= ${cutoff} then ${restart} else ${inferenceUsageWindows.startedAt} end`,
                spentMicros: sql`case when ${inferenceUsageWindows.startedAt} <= ${cutoff} then ${charged} else ${inferenceUsageWindows.spentMicros} + ${charged} end`,
              },
            });
        }
      }
      return { creditMicros: credit, duplicate: false };
    });
  }

  /**
   * Spend recorded over the last hour and day, credit-funded spend included, for the global caps
   * (BETA_READINESS_PLAN.md G3). One indexed scan of a day of usage rows.
   */
  async function globalSpend(at: Date = clock.now()): Promise<GlobalSpendTotals> {
    const hourAgo = sqlNow(new Date(at.getTime() - 3_600_000));
    const [row] = await db
      .select({
        hourMicros: sql<number>`coalesce(sum(${inferenceUsage.costMicros}) filter (where ${inferenceUsage.createdAt} > ${hourAgo}), 0)::bigint`,
        dayMicros: sql<number>`coalesce(sum(${inferenceUsage.costMicros}), 0)::bigint`,
      })
      .from(inferenceUsage)
      .where(gte(inferenceUsage.createdAt, new Date(at.getTime() - DAY_MS)));
    return { hourMicros: Number(row?.hourMicros ?? 0), dayMicros: Number(row?.dayMicros ?? 0) };
  }

  async function getAffinity(sessionKey: string, modelId: string) {
    const [row] = await db
      .select()
      .from(inferenceSessionAffinity)
      .where(
        and(
          eq(inferenceSessionAffinity.sessionKey, sessionKey),
          eq(inferenceSessionAffinity.modelId, modelId),
        ),
      );
    return row ?? null;
  }

  async function setAffinity(input: {
    sessionKey: string;
    modelId: string;
    userId: string;
    providerId: string;
    keyId: string;
  }): Promise<void> {
    const now = clock.now();
    await db
      .insert(inferenceSessionAffinity)
      .values({ ...input, updatedAt: now })
      .onConflictDoUpdate({
        target: [inferenceSessionAffinity.sessionKey, inferenceSessionAffinity.modelId],
        set: {
          providerId: input.providerId,
          keyId: input.keyId,
          userId: input.userId,
          updatedAt: now,
        },
      });
  }

  async function touchAffinity(sessionKey: string, modelId: string): Promise<void> {
    await db
      .update(inferenceSessionAffinity)
      .set({ updatedAt: clock.now() })
      .where(
        and(
          eq(inferenceSessionAffinity.sessionKey, sessionKey),
          eq(inferenceSessionAffinity.modelId, modelId),
        ),
      );
  }

  /** Atomically advances the provider's round-robin cursor; returns the value before the bump. */
  async function nextRoundRobin(providerId: string): Promise<number> {
    const [row] = await db
      .update(inferenceProviders)
      .set({ rrCursor: sql`${inferenceProviders.rrCursor} + 1` })
      .where(eq(inferenceProviders.id, providerId))
      .returning({ cursor: inferenceProviders.rrCursor });
    return row ? row.cursor - 1 : 0;
  }

  /** Upstream said the key is unauthorized: take it out of rotation until an admin re-activates it. */
  async function markKeyInvalid(keyId: string, message: string): Promise<void> {
    const now = clock.now();
    await db.transaction(async (tx) => {
      const updated = await tx
        .update(inferenceProviderKeys)
        .set({ status: "invalid", lastError: message.slice(0, 500) })
        .where(and(eq(inferenceProviderKeys.id, keyId), eq(inferenceProviderKeys.status, "active")))
        .returning({ id: inferenceProviderKeys.id, providerId: inferenceProviderKeys.providerId });
      if (updated.length === 0) return;
      await writeAudit(
        tx,
        {
          actorId: null,
          action: "inference.key.invalidated",
          targetType: "inference_key",
          targetId: keyId,
          details: { providerId: updated[0]!.providerId, error: message.slice(0, 200) },
        },
        now,
      );
    });
  }

  /** Batched `last_used_at` stamp (the gateway flushes this every minute, not per request). */
  async function touchKeys(keyIds: string[], at: Date): Promise<void> {
    if (keyIds.length === 0) return;
    await db
      .update(inferenceProviderKeys)
      .set({ lastUsedAt: at })
      .where(inArray(inferenceProviderKeys.id, keyIds));
  }

  async function usageFor(userId: string): Promise<UsageResponse | null> {
    const settings = await loadSettings();
    const st = await userState(userId, settings);
    if (!st) return null;
    const credit = await creditState(db, userId, clock.now());
    return {
      enabled: settings.enabled,
      blocked: st.blocked || st.banned,
      windows: WINDOW_KINDS.map((kind) => ({
        kind,
        limitUsd: st.limits[kind] === null ? null : st.limits[kind]! / 1_000_000,
        spentUsd: st.windows[kind].spentMicros / 1_000_000,
        resetsAt: st.windows[kind].resetsAt?.toISOString() ?? null,
      })),
      credit: {
        balanceUsd: credit.balanceMicros / 1_000_000,
        debtUsd: credit.debtMicros / 1_000_000,
        nextExpiry: credit.nextExpiry
          ? { usd: credit.nextExpiry.micros / 1_000_000, at: credit.nextExpiry.at.toISOString() }
          : null,
      },
    };
  }

  /** Per-model totals for one user over the last `days` days (for /settings/usage). */
  async function recentUsageByModel(userId: string, days = 7) {
    const since = new Date(clock.now().getTime() - days * 86_400_000);
    return db
      .select({
        modelId: inferenceUsage.modelId,
        requests: sql<number>`count(*)::int`,
        inputTokens: sql<number>`coalesce(sum(${inferenceUsage.inputTokens}), 0)::bigint`,
        outputTokens: sql<number>`coalesce(sum(${inferenceUsage.outputTokens}), 0)::bigint`,
        cacheReadTokens: sql<number>`coalesce(sum(${inferenceUsage.cacheReadTokens}), 0)::bigint`,
        cacheWriteTokens: sql<number>`coalesce(sum(${inferenceUsage.cacheWriteTokens}), 0)::bigint`,
        costMicros: sql<number>`coalesce(sum(${inferenceUsage.costMicros}), 0)::bigint`,
        creditMicros: sql<number>`coalesce(sum(${inferenceUsage.creditMicros}), 0)::bigint`,
      })
      .from(inferenceUsage)
      .where(and(eq(inferenceUsage.userId, userId), gte(inferenceUsage.createdAt, since)))
      .groupBy(inferenceUsage.modelId)
      .orderBy(desc(sql`sum(${inferenceUsage.costMicros})`))
      .then((rows) => rows.map(numberify));
  }

  /** Retention: usage rows older than `before` and affinity rows idle since `before`. */
  async function prune(opts: { usageBefore: Date; affinityBefore: Date }) {
    const usage = await db
      .delete(inferenceUsage)
      .where(lte(inferenceUsage.createdAt, opts.usageBefore))
      .returning({ id: inferenceUsage.id });
    const affinity = await db
      .delete(inferenceSessionAffinity)
      .where(lte(inferenceSessionAffinity.updatedAt, opts.affinityBefore))
      .returning({ key: inferenceSessionAffinity.sessionKey });
    return { usage: usage.length, affinity: affinity.length };
  }

  return {
    loadSettings,
    loadSnapshot,
    openKey,
    userState,
    recordUsage,
    globalSpend,
    getAffinity,
    setAffinity,
    touchAffinity,
    nextRoundRobin,
    markKeyInvalid,
    touchKeys,
    usageFor,
    recentUsageByModel,
    prune,
  };
}

function clampInt(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.round(n), 2_147_483_647);
}

/** Postgres bigint aggregates come back as strings from some drivers. */
function numberify<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row))
    out[k] = typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : v;
  return out as T;
}

// ------------------------------------------------------------------ admin service

export interface SettingsPatch {
  enabled?: boolean;
  defaultLimit5hUsd?: number | null;
  defaultLimitWeekUsd?: number | null;
  maxConcurrentRequests?: number;
  /**
   * Credit earned per 1M counted input / output tokens, USD. The two amounts add up; null counts
   * as 0, and earning is off when both are null or 0.
   */
  creditInputUsdPerMtok?: number | null;
  creditOutputUsdPerMtok?: number | null;
  /** Caps in USD (null = no cap). */
  creditMaxPerTraceUsd?: number | null;
  creditMaxPerWeekUsd?: number | null;
  creditMaxBalanceUsd?: number | null;
  /** Global spend caps in USD over the last hour / day (null = no cap; G3). */
  globalLimitHourUsd?: number | null;
  globalLimitDayUsd?: number | null;
  /** GitHub account age under which new-account rules apply (null = no new-account rules). */
  newAccountMinGithubAgeDays?: number | null;
  /** Default limits for new accounts in USD (null = the default limits apply). */
  newAccountLimit5hUsd?: number | null;
  newAccountLimitWeekUsd?: number | null;
  /** Share of the normal credit a new account earns, 0-100. */
  newAccountCreditEarnPercent?: number;
  /** `anthropic-beta` values the gateway forwards. */
  anthropicBetaAllowlist?: string[];
}

const BETA_RE = /^[a-z0-9][a-z0-9.-]{0,99}$/;
const MAX_BETAS = 50;

function betaAllowlistChecked(list: string[] | undefined): string[] | undefined {
  if (list === undefined) return undefined;
  const out = [...new Set(list.map((v) => v.trim()).filter(Boolean))];
  if (out.length > MAX_BETAS) throw badRequest(`At most ${MAX_BETAS} anthropic-beta values`);
  const bad = out.find((v) => !BETA_RE.test(v));
  if (bad !== undefined) {
    throw badRequest(
      `Invalid anthropic-beta value: ${bad.slice(0, 100)} (lowercase letters, digits, '.', '-')`,
    );
  }
  return out;
}

/**
 * Inference can only be switched on with both default limits and at least one global cap set
 * (BETA_READINESS_PLAN.md G3), so "unset" can't silently mean "unlimited" in production.
 */
function assertEnableable(
  s: Pick<
    InferenceSettingsRow,
    | "enabled"
    | "defaultLimit5hMicros"
    | "defaultLimitWeekMicros"
    | "globalLimitHourMicros"
    | "globalLimitDayMicros"
  >,
): void {
  const blocker = inferenceBlocker(s);
  if (blocker === "missing_default_limits") {
    throw badRequest("Set the default 5-hour and weekly limits before enabling inference");
  }
  if (blocker === "missing_global_cap") {
    throw badRequest("Set an hourly or daily global spend cap before enabling inference");
  }
}

/** Refuses an enabled model without input, output and cache-read prices (G16). */
function assertPricedIfEnabled(
  m: Pick<InferenceModelRow, "enabled" | "priceInput" | "priceOutput" | "priceCacheRead">,
): void {
  if (m.enabled && !isPriced(m)) {
    throw badRequest(
      "Set a non-zero input, output and cache read price before enabling this model",
    );
  }
}

export interface ProviderInput {
  name: string;
  format: InferenceFormat;
  baseUrl: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface ModelInput {
  id: string;
  name: string;
  description?: string | null;
  enabled?: boolean;
  isDefault?: boolean;
  sortOrder?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  vision?: boolean;
  priceInput?: number;
  priceOutput?: number;
  priceCacheRead?: number;
  priceCacheWrite?: number;
}

export interface RouteInput {
  modelId: string;
  providerId: string;
  upstreamModel: string;
  priority?: number;
  weight?: number;
  enabled?: boolean;
}

export interface UserLimitsInput {
  limit5hUsd: number | null;
  limitWeekUsd: number | null;
  blocked: boolean;
  note?: string | null;
}

export type InferenceAdminService = ReturnType<typeof createInferenceAdminService>;

export function createInferenceAdminService(ctx: Pick<ServiceContext, "db" | "clock" | "config">) {
  const { db, clock } = ctx;
  const runtime = createInferenceRuntimeService(ctx);

  function audit(
    tx: Parameters<typeof writeAudit>[0],
    actorId: string,
    action: string,
    targetType: string,
    targetId: string,
    details: Record<string, unknown> = {},
  ) {
    return writeAudit(tx, { actorId, action, targetType, targetId, details }, clock.now());
  }

  // ---- settings
  async function getSettings(viewer: Viewer) {
    requireAdmin(viewer);
    return runtime.loadSettings();
  }

  async function updateSettings(viewer: Viewer, patch: SettingsPatch) {
    const admin = requireAdmin(viewer);
    const set: Partial<InferenceSettingsRow> = { updatedAt: clock.now(), updatedBy: admin.userId };
    if (patch.enabled !== undefined) set.enabled = patch.enabled;
    if (patch.defaultLimit5hUsd !== undefined)
      set.defaultLimit5hMicros = usdToMicrosChecked("5-hour limit", patch.defaultLimit5hUsd);
    if (patch.defaultLimitWeekUsd !== undefined)
      set.defaultLimitWeekMicros = usdToMicrosChecked("Weekly limit", patch.defaultLimitWeekUsd);
    if (patch.maxConcurrentRequests !== undefined)
      set.maxConcurrentRequests = intChecked(
        "Max concurrent requests",
        patch.maxConcurrentRequests,
        1,
        64,
      );
    if (patch.creditInputUsdPerMtok !== undefined)
      set.creditInputMicrosPerMtok = usdToMicrosChecked(
        "Input credit rate",
        patch.creditInputUsdPerMtok,
      );
    if (patch.creditOutputUsdPerMtok !== undefined)
      set.creditOutputMicrosPerMtok = usdToMicrosChecked(
        "Output credit rate",
        patch.creditOutputUsdPerMtok,
      );
    if (patch.creditMaxPerTraceUsd !== undefined)
      set.creditMaxPerTraceMicros = usdToMicrosChecked(
        "Credit cap per trace",
        patch.creditMaxPerTraceUsd,
      );
    if (patch.creditMaxPerWeekUsd !== undefined)
      set.creditMaxPerWeekMicros = usdToMicrosChecked(
        "Credit cap per week",
        patch.creditMaxPerWeekUsd,
      );
    if (patch.creditMaxBalanceUsd !== undefined)
      set.creditMaxBalanceMicros = usdToMicrosChecked(
        "Credit balance cap",
        patch.creditMaxBalanceUsd,
      );
    if (patch.globalLimitHourUsd !== undefined)
      set.globalLimitHourMicros = usdToMicrosChecked("Hourly spend cap", patch.globalLimitHourUsd);
    if (patch.globalLimitDayUsd !== undefined)
      set.globalLimitDayMicros = usdToMicrosChecked("Daily spend cap", patch.globalLimitDayUsd);
    if (patch.newAccountMinGithubAgeDays !== undefined)
      set.newAccountMinGithubAgeDays =
        patch.newAccountMinGithubAgeDays === null
          ? null
          : intChecked("New-account age", patch.newAccountMinGithubAgeDays, 0, 3650)!;
    if (patch.newAccountLimit5hUsd !== undefined)
      set.newAccountLimit5hMicros = usdToMicrosChecked(
        "New-account 5-hour limit",
        patch.newAccountLimit5hUsd,
      );
    if (patch.newAccountLimitWeekUsd !== undefined)
      set.newAccountLimitWeekMicros = usdToMicrosChecked(
        "New-account weekly limit",
        patch.newAccountLimitWeekUsd,
      );
    if (patch.newAccountCreditEarnPercent !== undefined)
      set.newAccountCreditEarnPercent = intChecked(
        "New-account credit share",
        patch.newAccountCreditEarnPercent,
        0,
        100,
      );
    if (patch.anthropicBetaAllowlist !== undefined)
      set.anthropicBetaAllowlist = betaAllowlistChecked(patch.anthropicBetaAllowlist);
    return db.transaction(async (tx) => {
      // The row is locked so the enable check sees what this update writes over.
      const [current] = await tx
        .select()
        .from(inferenceSettings)
        .where(eq(inferenceSettings.id, 1))
        .for("update");
      assertEnableable({ ...(current ?? DEFAULT_SETTINGS(clock.now())), ...set });
      const [row] = await tx
        .insert(inferenceSettings)
        .values({ id: 1, ...set })
        .onConflictDoUpdate({ target: inferenceSettings.id, set })
        .returning();
      await audit(tx, admin.userId, "inference.settings.update", "inference_settings", "1", {
        ...patch,
      });
      return row!;
    });
  }

  // ---- providers & keys
  async function listProviders(viewer: Viewer) {
    requireAdmin(viewer);
    const [providers, keys, routeCounts] = await Promise.all([
      db.select().from(inferenceProviders).orderBy(asc(inferenceProviders.name)),
      db
        .select({
          id: inferenceProviderKeys.id,
          providerId: inferenceProviderKeys.providerId,
          label: inferenceProviderKeys.label,
          last4: inferenceProviderKeys.last4,
          enabled: inferenceProviderKeys.enabled,
          status: inferenceProviderKeys.status,
          lastError: inferenceProviderKeys.lastError,
          lastUsedAt: inferenceProviderKeys.lastUsedAt,
          createdAt: inferenceProviderKeys.createdAt,
        })
        .from(inferenceProviderKeys)
        .orderBy(asc(inferenceProviderKeys.createdAt)),
      db
        .select({ providerId: inferenceModelRoutes.providerId, n: sql<number>`count(*)::int` })
        .from(inferenceModelRoutes)
        .groupBy(inferenceModelRoutes.providerId),
    ]);
    const counts = new Map(routeCounts.map((r) => [r.providerId, Number(r.n)]));
    return providers.map((p) => ({
      ...p,
      routeCount: counts.get(p.id) ?? 0,
      keys: keys.filter((k) => k.providerId === p.id),
    }));
  }

  async function createProvider(viewer: Viewer, input: ProviderInput) {
    const admin = requireAdmin(viewer);
    const name = input.name.trim();
    if (!name || name.length > 80) throw badRequest("Provider name must be 1-80 characters");
    if (input.format !== "anthropic" && input.format !== "openai")
      throw badRequest("Format must be anthropic or openai");
    const now = clock.now();
    const row = {
      id: newId("inferenceProvider"),
      name,
      format: input.format,
      baseUrl: normalizeBaseUrl(input.baseUrl),
      headers: normalizeHeaders(input.headers) ?? {},
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    };
    return db.transaction(async (tx) => {
      const [created] = await tx.insert(inferenceProviders).values(row).returning();
      await audit(tx, admin.userId, "inference.provider.create", "inference_provider", row.id, {
        name,
        format: row.format,
        baseUrl: row.baseUrl,
      });
      return created!;
    });
  }

  async function updateProvider(viewer: Viewer, id: string, patch: Partial<ProviderInput>) {
    const admin = requireAdmin(viewer);
    const set: Partial<InferenceProviderRow> = { updatedAt: clock.now() };
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name || name.length > 80) throw badRequest("Provider name must be 1-80 characters");
      set.name = name;
    }
    if (patch.format !== undefined) {
      if (patch.format !== "anthropic" && patch.format !== "openai")
        throw badRequest("Format must be anthropic or openai");
      set.format = patch.format;
    }
    if (patch.baseUrl !== undefined) set.baseUrl = normalizeBaseUrl(patch.baseUrl);
    if (patch.headers !== undefined) set.headers = normalizeHeaders(patch.headers)!;
    if (patch.enabled !== undefined) set.enabled = patch.enabled;
    return db.transaction(async (tx) => {
      const [row] = await tx
        .update(inferenceProviders)
        .set(set)
        .where(eq(inferenceProviders.id, id))
        .returning();
      if (!row) throw notFound("Provider");
      await audit(tx, admin.userId, "inference.provider.update", "inference_provider", id, {
        ...patch,
        headers: patch.headers ? Object.keys(patch.headers) : undefined,
      });
      return row;
    });
  }

  async function deleteProvider(viewer: Viewer, id: string) {
    const admin = requireAdmin(viewer);
    await db.transaction(async (tx) => {
      const [row] = await tx
        .delete(inferenceProviders)
        .where(eq(inferenceProviders.id, id))
        .returning({ name: inferenceProviders.name });
      if (!row) throw notFound("Provider");
      await audit(tx, admin.userId, "inference.provider.delete", "inference_provider", id, {
        name: row.name,
      });
    });
  }

  async function addProviderKey(
    viewer: Viewer,
    providerId: string,
    input: { label?: string; apiKey: string },
  ) {
    const admin = requireAdmin(viewer);
    const box = requireBox(ctx.config.secretBox);
    const apiKey = input.apiKey.trim();
    if (apiKey.length < 8 || apiKey.length > 4096 || /\s/.test(apiKey)) {
      throw badRequest("API key looks invalid (8-4096 characters, no spaces)");
    }
    const label = (input.label ?? "").trim().slice(0, 80);
    return db.transaction(async (tx) => {
      const [provider] = await tx
        .select({ id: inferenceProviders.id })
        .from(inferenceProviders)
        .where(eq(inferenceProviders.id, providerId));
      if (!provider) throw notFound("Provider");
      const id = newId("inferenceKey");
      const [row] = await tx
        .insert(inferenceProviderKeys)
        .values({
          id,
          providerId,
          label,
          secret: box.seal(apiKey),
          last4: last4(apiKey),
          createdAt: clock.now(),
        })
        .returning({
          id: inferenceProviderKeys.id,
          label: inferenceProviderKeys.label,
          last4: inferenceProviderKeys.last4,
        });
      await audit(tx, admin.userId, "inference.key.add", "inference_key", id, {
        providerId,
        label,
        last4: row!.last4,
      });
      return row!;
    });
  }

  async function updateProviderKey(
    viewer: Viewer,
    keyId: string,
    patch: { label?: string; enabled?: boolean; reactivate?: boolean },
  ) {
    const admin = requireAdmin(viewer);
    const set: Partial<InferenceProviderKeyRow> = {};
    if (patch.label !== undefined) set.label = patch.label.trim().slice(0, 80);
    if (patch.enabled !== undefined) set.enabled = patch.enabled;
    if (patch.reactivate) {
      set.status = "active";
      set.lastError = null;
    }
    if (Object.keys(set).length === 0) throw badRequest("Nothing to change");
    await db.transaction(async (tx) => {
      const [row] = await tx
        .update(inferenceProviderKeys)
        .set(set)
        .where(eq(inferenceProviderKeys.id, keyId))
        .returning({ id: inferenceProviderKeys.id });
      if (!row) throw notFound("Key");
      await audit(tx, admin.userId, "inference.key.update", "inference_key", keyId, { ...patch });
    });
  }

  async function deleteProviderKey(viewer: Viewer, keyId: string) {
    const admin = requireAdmin(viewer);
    await db.transaction(async (tx) => {
      const [row] = await tx
        .delete(inferenceProviderKeys)
        .where(eq(inferenceProviderKeys.id, keyId))
        .returning({
          providerId: inferenceProviderKeys.providerId,
          last4: inferenceProviderKeys.last4,
        });
      if (!row) throw notFound("Key");
      await audit(tx, admin.userId, "inference.key.delete", "inference_key", keyId, row);
    });
  }

  // ---- models & routes
  async function listModels(viewer: Viewer) {
    requireAdmin(viewer);
    const [models, routes, providers] = await Promise.all([
      db
        .select()
        .from(inferenceModels)
        .orderBy(asc(inferenceModels.sortOrder), asc(inferenceModels.name)),
      db
        .select()
        .from(inferenceModelRoutes)
        .orderBy(asc(inferenceModelRoutes.priority), asc(inferenceModelRoutes.providerId)),
      db
        .select({
          id: inferenceProviders.id,
          name: inferenceProviders.name,
          format: inferenceProviders.format,
        })
        .from(inferenceProviders),
    ]);
    const byId = new Map(providers.map((p) => [p.id, p]));
    return models.map((m) => ({
      ...m,
      routes: routes
        .filter((r) => r.modelId === m.id)
        .map((r) => ({
          ...r,
          providerName: byId.get(r.providerId)?.name ?? r.providerId,
          providerFormat: byId.get(r.providerId)?.format ?? null,
        })),
    }));
  }

  function modelValues(input: Partial<ModelInput>): Partial<InferenceModelRow> {
    const v: Partial<InferenceModelRow> = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name || name.length > 80) throw badRequest("Model name must be 1-80 characters");
      v.name = name;
    }
    if (input.description !== undefined) {
      const d = input.description?.trim() ?? "";
      if (d.length > 500) throw badRequest("Description must be at most 500 characters");
      v.description = d || null;
    }
    if (input.enabled !== undefined) v.enabled = input.enabled;
    if (input.isDefault !== undefined) v.isDefault = input.isDefault;
    if (input.reasoning !== undefined) v.reasoning = input.reasoning;
    if (input.vision !== undefined) v.vision = input.vision;
    const sortOrder = intChecked("Sort order", input.sortOrder, -10_000, 10_000);
    if (sortOrder !== undefined) v.sortOrder = sortOrder;
    const ctxWin = intChecked("Context window", input.contextWindow, 1_000, 10_000_000);
    if (ctxWin !== undefined) v.contextWindow = ctxWin;
    const maxOut = intChecked("Max output tokens", input.maxOutputTokens, 256, 1_000_000);
    if (maxOut !== undefined) v.maxOutputTokens = maxOut;
    const prices = {
      priceInput: priceChecked("Input price", input.priceInput),
      priceOutput: priceChecked("Output price", input.priceOutput),
      priceCacheRead: priceChecked("Cache read price", input.priceCacheRead),
      priceCacheWrite: priceChecked("Cache write price", input.priceCacheWrite),
    };
    for (const [k, p] of Object.entries(prices))
      if (p !== undefined) (v as Record<string, unknown>)[k] = p;
    return v;
  }

  async function createModel(viewer: Viewer, input: ModelInput) {
    const admin = requireAdmin(viewer);
    if (!MODEL_ID_RE.test(input.id))
      throw badRequest("Model id must be lowercase letters, digits, '.', '_' or '-' (max 64)");
    const values = modelValues(input);
    assertPricedIfEnabled({
      enabled: values.enabled ?? false,
      priceInput: values.priceInput ?? 0,
      priceOutput: values.priceOutput ?? 0,
      priceCacheRead: values.priceCacheRead ?? 0,
    });
    const now = clock.now();
    return db.transaction(async (tx) => {
      const [exists] = await tx
        .select({ id: inferenceModels.id })
        .from(inferenceModels)
        .where(eq(inferenceModels.id, input.id));
      if (exists) throw conflict("A model with this id already exists");
      if (values.isDefault)
        await tx
          .update(inferenceModels)
          .set({ isDefault: false })
          .where(eq(inferenceModels.isDefault, true));
      const [row] = await tx
        .insert(inferenceModels)
        .values({ ...values, id: input.id, name: values.name!, createdAt: now, updatedAt: now })
        .returning();
      await audit(tx, admin.userId, "inference.model.create", "inference_model", input.id, {
        ...values,
      });
      return row!;
    });
  }

  async function updateModel(viewer: Viewer, id: string, patch: Partial<Omit<ModelInput, "id">>) {
    const admin = requireAdmin(viewer);
    const values = modelValues(patch);
    return db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          enabled: inferenceModels.enabled,
          priceInput: inferenceModels.priceInput,
          priceOutput: inferenceModels.priceOutput,
          priceCacheRead: inferenceModels.priceCacheRead,
        })
        .from(inferenceModels)
        .where(eq(inferenceModels.id, id));
      if (!current) throw notFound("Model");
      assertPricedIfEnabled({ ...current, ...values });
      if (values.isDefault)
        await tx
          .update(inferenceModels)
          .set({ isDefault: false })
          .where(eq(inferenceModels.isDefault, true));
      const [row] = await tx
        .update(inferenceModels)
        .set({ ...values, updatedAt: clock.now() })
        .where(eq(inferenceModels.id, id))
        .returning();
      if (!row) throw notFound("Model");
      await audit(tx, admin.userId, "inference.model.update", "inference_model", id, { ...values });
      return row;
    });
  }

  async function deleteModel(viewer: Viewer, id: string) {
    const admin = requireAdmin(viewer);
    await db.transaction(async (tx) => {
      const [row] = await tx
        .delete(inferenceModels)
        .where(eq(inferenceModels.id, id))
        .returning({ id: inferenceModels.id });
      if (!row) throw notFound("Model");
      await audit(tx, admin.userId, "inference.model.delete", "inference_model", id);
    });
  }

  async function upsertRoute(viewer: Viewer, input: RouteInput) {
    const admin = requireAdmin(viewer);
    const upstreamModel = input.upstreamModel.trim();
    if (!upstreamModel || upstreamModel.length > 200)
      throw badRequest("Upstream model name must be 1-200 characters");
    const priority = intChecked("Priority", input.priority ?? 0, -1000, 1000)!;
    const weight = intChecked("Weight", input.weight ?? 1, 1, 1000)!;
    const values = {
      modelId: input.modelId,
      providerId: input.providerId,
      upstreamModel,
      priority,
      weight,
      enabled: input.enabled ?? true,
    };
    return db.transaction(async (tx) => {
      const [m] = await tx
        .select({
          id: inferenceModels.id,
          priceInput: inferenceModels.priceInput,
          priceOutput: inferenceModels.priceOutput,
          priceCacheRead: inferenceModels.priceCacheRead,
          priceCacheWrite: inferenceModels.priceCacheWrite,
        })
        .from(inferenceModels)
        .where(eq(inferenceModels.id, input.modelId));
      if (!m) throw notFound("Model");
      if (values.enabled && !isPriced(m)) {
        throw badRequest(
          "Set the model's input, output and cache read prices before enabling a route to it",
        );
      }
      const [p] = await tx
        .select({ id: inferenceProviders.id, format: inferenceProviders.format })
        .from(inferenceProviders)
        .where(eq(inferenceProviders.id, input.providerId));
      if (!p) throw notFound("Provider");
      if (values.enabled && !routeIsPriced(m, p)) {
        throw badRequest(
          "Set the model's cache write price before enabling a route to an Anthropic-format provider",
        );
      }
      const [row] = await tx
        .insert(inferenceModelRoutes)
        .values(values)
        .onConflictDoUpdate({
          target: [inferenceModelRoutes.modelId, inferenceModelRoutes.providerId],
          set: { upstreamModel, priority, weight, enabled: values.enabled },
        })
        .returning();
      await audit(
        tx,
        admin.userId,
        "inference.route.upsert",
        "inference_model",
        input.modelId,
        values,
      );
      return row!;
    });
  }

  async function deleteRoute(viewer: Viewer, modelId: string, providerId: string) {
    const admin = requireAdmin(viewer);
    await db.transaction(async (tx) => {
      const rows = await tx
        .delete(inferenceModelRoutes)
        .where(
          and(
            eq(inferenceModelRoutes.modelId, modelId),
            eq(inferenceModelRoutes.providerId, providerId),
          ),
        )
        .returning({ modelId: inferenceModelRoutes.modelId });
      if (rows.length === 0) throw notFound("Route");
      await audit(tx, admin.userId, "inference.route.delete", "inference_model", modelId, {
        providerId,
      });
    });
  }

  // ---- per-user limits
  async function listUserLimits(viewer: Viewer) {
    requireAdmin(viewer);
    return db
      .select({
        userId: inferenceUserLimits.userId,
        username: users.username,
        limit5hMicros: inferenceUserLimits.limit5hMicros,
        limitWeekMicros: inferenceUserLimits.limitWeekMicros,
        blocked: inferenceUserLimits.blocked,
        note: inferenceUserLimits.note,
        updatedAt: inferenceUserLimits.updatedAt,
      })
      .from(inferenceUserLimits)
      .innerJoin(users, eq(users.id, inferenceUserLimits.userId))
      .orderBy(desc(inferenceUserLimits.updatedAt))
      .limit(500);
  }

  async function findUserId(username: string): Promise<string> {
    const [u] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.username}) = lower(${username.trim().replace(/^@/, "")})`);
    if (!u) throw notFound("User");
    return u.id;
  }

  async function setUserLimits(viewer: Viewer, username: string, input: UserLimitsInput) {
    const admin = requireAdmin(viewer);
    const userId = await findUserId(username);
    const values = {
      userId,
      limit5hMicros: usdToMicrosChecked("5-hour limit", input.limit5hUsd),
      limitWeekMicros: usdToMicrosChecked("Weekly limit", input.limitWeekUsd),
      blocked: input.blocked,
      note: input.note?.trim().slice(0, 500) || null,
      updatedAt: clock.now(),
      updatedBy: admin.userId,
    };
    await db.transaction(async (tx) => {
      await tx
        .insert(inferenceUserLimits)
        .values(values)
        .onConflictDoUpdate({ target: inferenceUserLimits.userId, set: values });
      await audit(tx, admin.userId, "inference.limits.set", "user", userId, {
        limit5hMicros: values.limit5hMicros,
        limitWeekMicros: values.limitWeekMicros,
        blocked: values.blocked,
      });
    });
    return { userId };
  }

  async function clearUserLimits(viewer: Viewer, userId: string) {
    const admin = requireAdmin(viewer);
    await db.transaction(async (tx) => {
      await tx.delete(inferenceUserLimits).where(eq(inferenceUserLimits.userId, userId));
      await audit(tx, admin.userId, "inference.limits.clear", "user", userId);
    });
  }

  /** Starts the user's windows afresh (e.g. after a pricing mistake). The ledger is untouched. */
  async function resetUserWindows(viewer: Viewer, userId: string) {
    const admin = requireAdmin(viewer);
    await db.transaction(async (tx) => {
      await tx.delete(inferenceUsageWindows).where(eq(inferenceUsageWindows.userId, userId));
      await audit(tx, admin.userId, "inference.limits.reset", "user", userId);
    });
  }

  // ---- usage report
  async function usageSummary(viewer: Viewer, opts: { hours: number }) {
    requireAdmin(viewer);
    const hours = intChecked("Hours", opts.hours, 1, 24 * 90)!;
    const since = new Date(clock.now().getTime() - hours * 3_600_000);
    const where = gte(inferenceUsage.createdAt, since);
    const sums = {
      requests: sql<number>`count(*)::int`,
      errors: sql<number>`count(*) filter (where ${inferenceUsage.status} <> 'ok')::int`,
      inputTokens: sql<number>`coalesce(sum(${inferenceUsage.inputTokens}), 0)::bigint`,
      outputTokens: sql<number>`coalesce(sum(${inferenceUsage.outputTokens}), 0)::bigint`,
      cacheReadTokens: sql<number>`coalesce(sum(${inferenceUsage.cacheReadTokens}), 0)::bigint`,
      cacheWriteTokens: sql<number>`coalesce(sum(${inferenceUsage.cacheWriteTokens}), 0)::bigint`,
      costMicros: sql<number>`coalesce(sum(${inferenceUsage.costMicros}), 0)::bigint`,
      creditMicros: sql<number>`coalesce(sum(${inferenceUsage.creditMicros}), 0)::bigint`,
      /** Requests billed from an estimate (G2): many on one provider means its streams break. */
      estimated: sql<number>`count(*) filter (where ${inferenceUsage.estimated})::int`,
    };
    const order = desc(sql`sum(${inferenceUsage.costMicros})`);
    const [totals, byModel, byProvider, topUsers] = await Promise.all([
      db.select(sums).from(inferenceUsage).where(where),
      db
        .select({ modelId: inferenceUsage.modelId, ...sums })
        .from(inferenceUsage)
        .where(where)
        .groupBy(inferenceUsage.modelId)
        .orderBy(order),
      db
        .select({ providerId: inferenceUsage.providerId, ...sums })
        .from(inferenceUsage)
        .where(where)
        .groupBy(inferenceUsage.providerId)
        .orderBy(order),
      db
        .select({ userId: inferenceUsage.userId, username: users.username, ...sums })
        .from(inferenceUsage)
        .innerJoin(users, eq(users.id, inferenceUsage.userId))
        .where(where)
        .groupBy(inferenceUsage.userId, users.username)
        .orderBy(order)
        .limit(20),
    ]);
    return {
      since,
      totals: numberify(totals[0] ?? { ...zeroSums() }),
      byModel: byModel.map(numberify),
      byProvider: byProvider.map(numberify),
      topUsers: topUsers.map(numberify),
    };
  }

  return {
    getSettings,
    updateSettings,
    listProviders,
    createProvider,
    updateProvider,
    deleteProvider,
    addProviderKey,
    updateProviderKey,
    deleteProviderKey,
    listModels,
    createModel,
    updateModel,
    deleteModel,
    upsertRoute,
    deleteRoute,
    listUserLimits,
    setUserLimits,
    clearUserLimits,
    resetUserWindows,
    usageSummary,
  };
}

function zeroSums() {
  return {
    requests: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMicros: 0,
    creditMicros: 0,
    estimated: 0,
  };
}
