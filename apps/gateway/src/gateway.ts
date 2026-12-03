/**
 * The agent-only inference gateway as a WHATWG handler: `(Request, ctx) => Promise<Response>`.
 * Every dependency (runtime service, clock, upstream fetch, config, logger) is injected, so
 * tests drive it directly with PGlite and a fake fetch; `node.ts` adapts it to `node:http`.
 *
 * Privacy: request and response bodies, prompts and decrypted keys are never logged or stored.
 * Logs carry ids, model, provider, key id, status, durations and token counts only.
 */
import { randomUUID } from "node:crypto";
import { GATEWAY_PATHS, type UsageResponse } from "@traces-host/agent-protocol";
import {
  buildCatalog,
  type Clock,
  costMicros,
  type InferenceRuntimeService,
  type InferenceSnapshot,
  inferenceBlocker,
  isPriced,
  type Logger,
  type RecordUsageInput,
  schema,
  type TokenCounts,
  WINDOW_KINDS,
} from "@traces-host/core-server";
import { type AuthHeaders, type AuthOk, authHeaders, verifyBody } from "./auth.js";
import {
  AffinityStore,
  Cooldowns,
  GlobalSpend,
  isPermanentWriteError,
  KeyCache,
  KeyTouches,
  RequestRateLimiter,
  Reservations,
  SnapshotCache,
  TtlCache,
  UsageSpool,
  UserStateCache,
} from "./caches.js";
import type { GatewayConfig } from "./config.js";
import { errorResponse, json, notFound, sse } from "./http.js";
import {
  chatTransform,
  passthroughTransform,
  relay,
  type StreamTransform,
  type UsageStatus,
} from "./relay.js";
import { createAttemptPlanner, routeCooldownKey, type Target } from "./routing.js";
import { SseParser } from "./sse.js";
import { MessageAssembler } from "./translate/assemble.js";
import { estimateInputTokens, settleUsage } from "./translate/estimate.js";
import { sanitizeAnthropicRequest } from "./translate/request.js";
import { ZERO_TOKENS } from "./translate/response.js";
import type { AnthropicRequest } from "./translate/types.js";
import {
  buildUpstreamRequest,
  callUpstream,
  discard,
  filterAnthropicBeta,
  isAuthError,
  isUnknownModel,
  readUpstreamError,
  retryAfterMs,
  sanitizeUpstreamMessage,
  upstreamErrorMessage,
} from "./upstream.js";

/** The runtime functions the gateway uses (`createInferenceRuntimeService` provides them). */
export type GatewayRuntime = Pick<
  InferenceRuntimeService,
  | "loadSnapshot"
  | "openKey"
  | "userState"
  | "recordUsage"
  | "globalSpend"
  | "getAffinity"
  | "setAffinity"
  | "touchAffinity"
  | "nextRoundRobin"
  | "markKeyInvalid"
  | "touchKeys"
  | "usageFor"
>;

export interface GatewayDeps {
  runtime: GatewayRuntime;
  clock: Clock;
  fetch: typeof fetch;
  config: GatewayConfig;
  logger: Logger;
  /** Seeds provider choice for requests without a session (default Math.random). */
  random?: () => number;
  /** Message ids for translated responses (default random). */
  newMessageId?: () => string;
}

export interface RequestContext {
  /** Fires when the client disconnects. Defaults to `request.signal`. */
  signal?: AbortSignal;
}

export interface Gateway {
  handle(request: Request, ctx?: RequestContext): Promise<Response>;
  /** Starts the periodic key-usage flush. */
  start(): void;
  /** Requests admitted and not yet recorded (streams included). */
  activeRequests(): number;
  /** Resolves once background writes (usage, affinity) have settled. */
  idle(): Promise<void>;
  /** Writes the spooled usage rows that are due (also runs on a timer after `start()`). */
  flushUsageSpool(): Promise<void>;
  /**
   * Stops timers, cuts usage-write retries short (rows still failing go to the spool), waits for
   * background writes, makes a last attempt at every spooled row and flushes key stamps. Once
   * `signal` aborts it stops waiting and logs what is left, so shutdown fits Railway's draining
   * window.
   */
  close(opts?: { signal?: AbortSignal }): Promise<void>;
  /** Forces the next request to reload the runtime snapshot. */
  invalidateSnapshot(): void;
}

/** Cooldowns (ms) by failure kind (docs/plans/AGENT_PLAN.md §4.3). */
const COOLDOWN_RATE_LIMIT_MS = 30_000;
const COOLDOWN_FAILURE_MS = 10_000;
const COOLDOWN_UNREADABLE_KEY_MS = 5 * 60_000;
/** A key out of credit (402) or a route whose model the upstream doesn't know (404). */
const COOLDOWN_UNAVAILABLE_MS = 5 * 60_000;
/** Request-level 4xx statuses another key or provider may well serve (G6); no cooldown. */
const FAILOVER_STATUSES = new Set([408, 409, 410]);
const MAX_RETRY_AFTER_MS = 60 * 60_000;
/**
 * A non-streaming response is assembled in memory from the upstream stream (G14); a stream this
 * large is an upstream bug, so the exchange is cut off as an upstream failure.
 */
const MAX_ASSEMBLED_BYTES = 64 * 1024 * 1024;

type Route = "health" | "catalog" | "usage" | "infer";

function matchRoute(method: string, path: string): Route | null {
  if (method === "GET" && path === GATEWAY_PATHS.health) return "health";
  if (method === "GET" && path === GATEWAY_PATHS.catalog) return "catalog";
  if (method === "GET" && path === GATEWAY_PATHS.usage) return "usage";
  if (method === "POST" && path === GATEWAY_PATHS.infer) return "infer";
  return null;
}

export function createGateway(deps: GatewayDeps): Gateway {
  const { runtime, clock, config, logger } = deps;
  const random = deps.random ?? Math.random;
  const newMessageId = deps.newMessageId ?? (() => `msg_tc_${randomUUID().replace(/-/g, "")}`);

  const keys = new KeyCache((sealed) => runtime.openKey(sealed));
  const snapshots = new SnapshotCache(
    async () => {
      const s = await runtime.loadSnapshot();
      keys.retain(s);
      return s;
    },
    clock,
    config.snapshotTtlMs,
    logger,
  );
  const userStates = new UserStateCache(runtime, clock, config.userStateTtlMs);
  const cooldowns = new Cooldowns(clock);
  const touches = new KeyTouches(runtime, clock, logger);
  const affinity = new AffinityStore(
    runtime,
    clock,
    config.affinityCacheSize,
    config.affinityTouchIntervalMs,
  );
  const globalSpend = new GlobalSpend(runtime, clock, config.globalSpendRefreshMs, logger);
  /** Which global caps have been logged as past 80%, so each crossing logs once. */
  const capWarned = { hour: false, day: false };
  /** Misconfigurations already logged for a snapshot, so each logs once per reload. */
  const loggedProblems = new WeakMap<InferenceSnapshot, Set<string>>();
  const inflight = new Map<string, number>();
  const reservations = new Reservations();
  const rateLimiter = new RequestRateLimiter(clock, () => config.userRequestsPerMinute);
  const usageCache = new TtlCache<UsageResponse | null>(clock, config.usageCacheTtlMs);
  const background = new Set<Promise<unknown>>();
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let spoolTimer: ReturnType<typeof setInterval> | null = null;
  const spool = new UsageSpool(
    async (row) => {
      await runtime.recordUsage(row);
      userStates.invalidate(row.userId);
      usageCache.invalidate(row.userId);
    },
    clock,
    logger,
    config.usageSpoolMax,
    config.usageSpoolFlushMs,
  );
  /** Resolves once `close()` starts: pending usage-write retries stop waiting. */
  let markClosing!: () => void;
  const closing = new Promise<void>((resolve) => {
    markClosing = resolve;
  });
  let isClosing = false;
  /** Whether the spool is past its fail-closed size, so each crossing logs once. */
  let spoolWarned = false;

  /** Logs a configuration problem at error level once per snapshot. */
  function logProblemOnce(snap: InferenceSnapshot, key: string, fields: object, msg: string) {
    const seen = loggedProblems.get(snap) ?? new Set<string>();
    loggedProblems.set(snap, seen);
    if (seen.has(key)) return;
    seen.add(key);
    logger.error(fields, msg);
  }

  /** Runs a write without delaying the response; `idle()`/`close()` wait for it. */
  function track(p: Promise<unknown>, what: string): void {
    const q = p.catch((err) => logger.error({ err }, `${what} failed`));
    background.add(q);
    q.finally(() => background.delete(q));
  }

  async function handle(request: Request, ctx: RequestContext = {}): Promise<Response> {
    const url = new URL(request.url);
    const route = matchRoute(request.method.toUpperCase(), url.pathname);
    if (!route) return notFound();
    if (route === "health") return json(200, { ok: true });
    try {
      const headers = await authHeaders(request, config, clock.now());
      if (!headers.ok) return headers.response;
      if (route === "infer")
        return await admit(request, url, headers, ctx.signal ?? request.signal);
      const auth = await verifyBody(request, url, config, headers, () => clock.now());
      if (!auth.ok) return auth.response;
      if (route === "catalog") return json(200, buildCatalog(await snapshots.get()));
      // About six queries per call, so answers are cached briefly; recording usage drops them.
      const usage = await usageCache.get(auth.userId, () => runtime.usageFor(auth.userId));
      if (!usage) return errorResponse("blocked", "Inference is not available for this account");
      return json(200, usage);
    } catch (err) {
      logger.error({ err, route }, "gateway request failed");
      return errorResponse("upstream_error", "Internal gateway error", {}, 500);
    }
  }

  /** A user's place under the concurrency cap (G4). `release` is idempotent. */
  interface Slot {
    release(): void;
    /** Set once a recorded request owns the slot; it is released after its usage write. */
    kept: boolean;
  }

  function takeSlot(userId: string, max: number): Slot | null {
    const n = inflight.get(userId) ?? 0;
    if (n >= max) return null;
    inflight.set(userId, n + 1);
    let held = true;
    return {
      kept: false,
      release() {
        if (!held) return;
        held = false;
        const left = (inflight.get(userId) ?? 1) - 1;
        if (left <= 0) inflight.delete(userId);
        else inflight.set(userId, left);
      },
    };
  }

  /**
   * Admission before the body is read (PRODUCTION_READINESS_PLAN.md G4): the per-user request
   * rate, then a concurrency slot, so a user can't make the gateway read many large bodies at
   * once. The body then has `bodyTimeoutMs` to arrive. The slot is released on any failure
   * before dispatch.
   */
  async function admit(
    request: Request,
    url: URL,
    headers: AuthHeaders,
    signal: AbortSignal,
  ): Promise<Response> {
    const waitMs = rateLimiter.take(headers.userId);
    if (waitMs > 0) {
      const seconds = Math.max(1, Math.ceil(waitMs / 1000));
      const res = errorResponse(
        "too_many_concurrent",
        `Too many requests. Try again in ${seconds} s.`,
      );
      res.headers.set("retry-after", String(seconds));
      return res;
    }
    const snap = await snapshots.get();
    const slot = takeSlot(headers.userId, snap.settings.maxConcurrentRequests);
    if (!slot) {
      return errorResponse(
        "too_many_concurrent",
        `At most ${snap.settings.maxConcurrentRequests} requests can run at once`,
      );
    }
    try {
      const auth = await verifyBody(request, url, config, headers, () => clock.now());
      if (!auth.ok) return auth.response;
      return await infer(request, auth, signal, snap, slot);
    } finally {
      if (!slot.kept) slot.release();
    }
  }

  async function infer(
    request: Request,
    auth: AuthOk,
    signal: AbortSignal,
    snap: InferenceSnapshot,
    slot: Slot,
  ): Promise<Response> {
    const startedAt = clock.now();
    let raw: AnthropicRequest;
    try {
      raw = JSON.parse(new TextDecoder().decode(auth.body));
    } catch {
      return errorResponse("bad_request", "Request body must be JSON");
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.model !== "string" ||
      !Array.isArray(raw.messages)
    ) {
      return errorResponse("bad_request", "Expected an Anthropic Messages body");
    }

    const model = snap.models.get(raw.model);
    // A zero-priced model would make every cap blind (PRODUCTION_READINESS_PLAN.md G16).
    if (model?.enabled && !isPriced(model)) {
      logProblemOnce(
        snap,
        `unpriced:${model.id}`,
        { model: model.id },
        "enabled model has no input, output or cache read price; not serving it",
      );
    }
    if (!model?.enabled || !isPriced(model)) {
      return errorResponse("model_not_found", `Model ${raw.model.slice(0, 64)} is not available`);
    }
    // From here on only the allowlisted body and beta values exist (BETA_READINESS_PLAN.md G1).
    const body = sanitizeAnthropicRequest(raw, model);
    const allowlist = snap.settings.anthropicBetaAllowlist;
    const beta = filterAnthropicBeta(
      request.headers.get("anthropic-beta"),
      Array.isArray(allowlist) ? allowlist : schema.DEFAULT_ANTHROPIC_BETA_ALLOWLIST,
    );
    if (beta.dropped.length > 0) {
      logger.warn(
        { userId: auth.userId, dropped: beta.dropped.slice(0, 10).map((v) => v.slice(0, 64)) },
        "dropped anthropic-beta values outside the allowlist",
      );
    }
    // The settings row is not trusted to have passed `updateSettings`' checks: enabled without
    // both default limits and a global cap counts as switched off (G17).
    const blocker = inferenceBlocker(snap.settings);
    if (blocker) {
      if (blocker !== "disabled") {
        logProblemOnce(
          snap,
          `settings:${blocker}`,
          { reason: blocker },
          "inference is enabled without its required limits; treating it as switched off",
        );
      }
      return errorResponse("inference_disabled", "Free inference is switched off right now");
    }
    // A request's worst case (G7) counts against the global caps and the user's limits.
    const reservation = reservationMicros(body, model);
    const paused = () => errorResponse("inference_disabled", "Free inference is paused right now");
    if (spoolOverflowing()) return paused();
    if (hasGlobalCap(snap.settings)) {
      await globalSpend.get();
      if (overGlobalCap(snap.settings, reservation)) return paused();
    }
    // Re-loaded if one of the user's requests finished during the wait, so its spend is either
    // in this state or still reserved below (never in neither).
    const state = await userStates.getCurrent(auth.userId, snap.settings);
    if (!state || state.banned || state.blocked) {
      return errorResponse("blocked", "Inference is not available for this account");
    }
    // No await from here to `reservations.add`, so two requests can't both pass on the same
    // headroom. The global caps are checked again: other users' requests were admitted while
    // this one waited for its state.
    if (overGlobalCap(snap.settings, reservation)) return paused();
    const nowMs = startedAt.getTime();
    // Limits are reserved, not just checked (BETA_READINESS_PLAN.md G7): the user's other
    // admitted requests count at their worst case until their usage is written, and spooled
    // rows (G5) until they reach the database.
    const pending = reservations.reserved(auth.userId) + spool.pendingMicros(auth.userId);
    // Credit is spent before the windows (docs/plans/AGENT_PLAN.md §9): while it covers this
    // request and everything pending, the windows don't gate it. Recording takes the cost from
    // credit first.
    const creditCovers = state.creditMicros > pending + reservation;
    for (const kind of creditCovers ? [] : WINDOW_KINDS) {
      const limit = state.limits[kind];
      const w = state.windows[kind];
      // The cached state can outlive its window; an elapsed window has nothing spent.
      const live = w.resetsAt !== null && w.resetsAt.getTime() > nowMs;
      // Credit pays first, so only what it can't cover lands on the window. This request counts
      // at its worst case, so it is refused when that doesn't fit in what is left: a nearly
      // spent window can't admit one more maximal request.
      const spent =
        (live ? w.spentMicros : 0) + Math.max(0, pending + reservation - state.creditMicros);
      if (limit !== null && spent > limit) {
        return errorResponse(
          "limit_reached",
          kind === "5h" ? "5-hour usage limit reached" : "Weekly usage limit reached",
          live && w.resetsAt
            ? { window: kind, resetsAt: w.resetsAt.toISOString() }
            : { window: kind },
        );
      }
    }

    const unreserve = reservations.add(auth.userId, reservation);
    slot.kept = true;
    const done = finisher({
      auth,
      model,
      startedAt,
      slot,
      unreserve,
      requestId: randomUUID(),
    });
    try {
      return await dispatch({ auth, body, anthropicBeta: beta.value, model, snap, signal, done });
    } catch (err) {
      done({ status: "error", httpStatus: 500, tokens: ZERO_TOKENS, target: null, attempts: 0 });
      throw err;
    }
  }

  function hasGlobalCap(settings: InferenceSnapshot["settings"]): boolean {
    return settings.globalLimitHourMicros !== null || settings.globalLimitDayMicros !== null;
  }

  /**
   * Whether spend over the last hour or day, counting every in-flight request at its worst case
   * (G7) and then this one (`reservation`), would pass its global cap (G3). Synchronous: the
   * totals come from the last `globalSpend.get()`, which the caller awaits first. Logs an error
   * when a window first passes 80% of its cap; the pause lifts as the window rolls.
   */
  function overGlobalCap(settings: InferenceSnapshot["settings"], reservation: number): boolean {
    const caps = { hour: settings.globalLimitHourMicros, day: settings.globalLimitDayMicros };
    if (caps.hour === null && caps.day === null) return false;
    const spend = globalSpend.peek();
    // No totals yet means the first read failed, and `get()` threw; refuse rather than guess.
    if (!spend) return true;
    const inFlight = reservations.total();
    const spent = { hour: spend.hourMicros + inFlight, day: spend.dayMicros + inFlight };
    let over = false;
    for (const w of ["hour", "day"] as const) {
      const cap = caps[w];
      if (cap === null) continue;
      const high = spent[w] >= cap * 0.8;
      if (high && !capWarned[w]) {
        logger.error(
          { window: w, spentMicros: spent[w], inFlightMicros: inFlight, capMicros: cap },
          "global inference spend passed 80% of its cap",
        );
      }
      capWarned[w] = high;
      if (spent[w] + reservation > cap) over = true;
    }
    return over;
  }

  interface Outcome {
    status: UsageStatus;
    httpStatus: number | null;
    /** What is billed. */
    tokens: TokenCounts;
    /** What the upstream reported, when `tokens` holds an estimate. */
    reported?: TokenCounts;
    /** `tokens` was raised above what the upstream reported (BETA_READINESS_PLAN.md G2). */
    estimated?: boolean;
    target: Target | null;
    attempts: number;
    /** Billed features the upstream reported that the sanitizer should have prevented. */
    anomalies?: readonly string[];
  }

  /** Records one admitted request exactly once, then releases its concurrency slot. */
  function finisher(r: {
    auth: AuthOk;
    model: schema.InferenceModelRow;
    startedAt: Date;
    slot: Slot;
    /** Releases the request's reservation (G7). */
    unreserve: () => void;
    requestId: string;
  }) {
    let finished = false;
    return (o: Outcome) => {
      if (finished) return;
      finished = true;
      const cost = costMicros(o.tokens, r.model);
      const durationMs = Math.max(0, clock.now().getTime() - r.startedAt.getTime());
      logger.info(
        {
          userId: r.auth.userId,
          jti: r.auth.jti,
          model: r.model.id,
          provider: o.target?.provider.id ?? null,
          keyId: o.target?.key.id ?? null,
          status: o.status,
          httpStatus: o.httpStatus,
          attempts: o.attempts,
          durationMs,
          ...o.tokens,
          estimated: o.estimated ?? false,
          costMicros: cost,
        },
        "infer",
      );
      if (o.anomalies && o.anomalies.length > 0) {
        logger.warn(
          {
            userId: r.auth.userId,
            model: r.model.id,
            provider: o.target?.provider.id ?? null,
            anomalies: o.anomalies,
          },
          "upstream reported billed features the gateway does not price",
        );
      }
      const release = () => {
        // The row is in the database (or the spool, which counts it): the reservation can go.
        r.unreserve();
        r.slot.release();
        userStates.invalidate(r.auth.userId);
        usageCache.invalidate(r.auth.userId);
      };
      track(
        writeUsage({
          requestId: r.requestId,
          userId: r.auth.userId,
          modelId: r.model.id,
          providerId: o.target?.provider.id ?? null,
          keyId: o.target?.key.id ?? null,
          sessionKey: r.auth.session || null,
          ...o.tokens,
          costMicros: cost,
          estimated: o.estimated ?? false,
          reported: o.estimated ? o.reported : undefined,
          status: o.status,
          httpStatus: o.httpStatus,
          durationMs,
          startedAt: r.startedAt,
        })
          // Counted locally once the row is written (or spooled), so the global caps see it
          // before the next database read.
          .finally(() => globalSpend.add(cost))
          .finally(release),
        "recording usage",
      );
    };
  }

  /**
   * Writes one usage row, retrying after each of `usageRetryDelaysMs`; the request id makes a
   * retry of a write that did commit a no-op. When every attempt fails the row goes to the spool
   * (BETA_READINESS_PLAN.md G5); once `close()` has started, the first failure does. A row that
   * can never be written (e.g. the user was deleted mid-request) is dropped and logged at error
   * level instead of being retried or spooled. Never throws.
   */
  async function writeUsage(row: RecordUsageInput): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= config.usageRetryDelaysMs.length; attempt++) {
      if (attempt > 0) {
        if (isClosing) break;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          new Promise((r) => {
            timer = setTimeout(r, config.usageRetryDelaysMs[attempt - 1]);
          }),
          closing,
        ]);
        clearTimeout(timer);
        if (isClosing) break;
      }
      try {
        await runtime.recordUsage(row);
        return;
      } catch (err) {
        lastErr = err;
        if (isPermanentWriteError(err)) {
          logger.error(
            {
              err,
              userId: row.userId,
              requestId: row.requestId,
              costMicros: row.costMicros,
            },
            "usage row can never be written; dropped",
          );
          return;
        }
      }
    }
    const kept = spool.add(row);
    logger.error(
      {
        err: lastErr,
        userId: row.userId,
        requestId: row.requestId,
        costMicros: row.costMicros,
        spooled: spool.size,
      },
      kept
        ? "usage write failed; spooled for later"
        : "usage write failed and the spool is full; row lost",
    );
  }

  /**
   * A request's worst-case cost (G7): its estimated input at the input price plus its (already
   * clamped) `max_tokens` at the output price.
   */
  function reservationMicros(body: AnthropicRequest, model: schema.InferenceModelRow): number {
    return costMicros(
      {
        inputTokens: estimateInputTokens(body),
        outputTokens: body.max_tokens ?? model.maxOutputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      model,
    );
  }

  /** Too much unrecorded spend to keep serving: admission can't see it (G5). */
  function spoolOverflowing(): boolean {
    const over = spool.size > config.usageSpoolFailClosedAt;
    if (over && !spoolWarned) {
      logger.error({ spooled: spool.size }, "usage spool is over its limit; pausing inference");
    }
    spoolWarned = over;
    return over;
  }

  async function dispatch(a: {
    auth: AuthOk;
    body: AnthropicRequest;
    anthropicBeta: string | null;
    model: schema.InferenceModelRow;
    snap: InferenceSnapshot;
    signal: AbortSignal;
    done: (o: Outcome) => void;
  }): Promise<Response> {
    const { auth, body, anthropicBeta, model, snap, signal, done } = a;
    // Always stream from the upstream, whatever the client asked for: headers then arrive as
    // soon as generation starts, and an abort or timeout bills what was generated
    // (docs/plans/PRODUCTION_READINESS_PLAN.md G14). `respond` assembles a non-stream reply.
    const streamed: AnthropicRequest = { ...body, stream: true };
    const pin = auth.session ? await affinity.get(auth.session, model.id) : null;
    const planner = createAttemptPlanner({
      snapshot: snap,
      modelId: model.id,
      sessionKey: auth.session,
      pin,
      isCoolingDown: (id) => cooldowns.active(id),
      nextRoundRobin: (id) => runtime.nextRoundRobin(id),
      random,
    });
    let attempts = 0;
    let last: Target | null = null;

    while (attempts < config.maxAttempts) {
      if (signal.aborted) return clientGone(done, last, attempts);
      const target = await planner.next();
      if (!target) break;
      attempts++;
      last = target;
      const log = { model: model.id, provider: target.provider.id, keyId: target.key.id };

      let apiKey: string;
      try {
        apiKey = keys.get(target.key);
      } catch (err) {
        // Wrong SECRETS_ENCRYPTION_KEY or a corrupt row: bench the key, don't invalidate it.
        logger.error({ ...log, err }, "cannot open provider key");
        cooldowns.set(target.key.id, COOLDOWN_UNREADABLE_KEY_MS);
        continue;
      }

      const upstreamReq = buildUpstreamRequest({
        provider: target.provider,
        route: target.route,
        model,
        apiKey,
        body: streamed,
        anthropicBeta,
      });
      const r = await callUpstream(
        deps.fetch,
        upstreamReq,
        signal,
        config.upstreamHeadersTimeoutMs,
      );
      if (r.kind === "aborted") {
        if (!r.dispatched) return clientGone(done, last, attempts);
        return clientGoneAfterDispatch(a.body, done, target, attempts);
      }
      if (r.kind === "timeout" || r.kind === "network") {
        logger.warn(
          { ...log, reason: r.kind, err: r.kind === "network" ? r.error : undefined },
          "upstream failed; failing over",
        );
        cooldowns.set(target.key.id, COOLDOWN_FAILURE_MS);
        continue;
      }

      const res = r.res;
      if (res.ok) {
        touches.add(target.key.id);
        if (auth.session) {
          track(
            affinity.record({
              sessionKey: auth.session,
              modelId: model.id,
              userId: auth.userId,
              providerId: target.provider.id,
              keyId: target.key.id,
            }),
            "saving session affinity",
          );
        }
        return respond({ ...a, target, res, call: r, attempts });
      }

      r.detach();
      const status = res.status;
      if (status === 429 || status === 529) {
        const wait = retryAfterMs(res.headers.get("retry-after"), clock.now().getTime());
        cooldowns.set(target.key.id, Math.min(wait ?? COOLDOWN_RATE_LIMIT_MS, MAX_RETRY_AFTER_MS));
        discard(res);
        logger.warn({ ...log, httpStatus: status }, "upstream rate limited; failing over");
        continue;
      }
      // 403 and 404 can be about the request (moderation, a capability the route lacks), so the
      // body decides; one user's request must not take a key or route away from everyone
      // (PRODUCTION_READINESS_PLAN.md G15).
      const detail = status === 403 || status === 404 ? await readUpstreamError(res) : null;
      if (status === 401 || (status === 403 && isAuthError(detail))) {
        discard(res);
        logger.warn({ ...log, httpStatus: status }, "upstream rejected key; marking invalid");
        // Local copy too, so this replica stops using it before the next snapshot reload.
        target.key.status = "invalid";
        try {
          await runtime.markKeyInvalid(target.key.id, `Upstream returned HTTP ${status}`);
        } catch (err) {
          logger.error({ ...log, err }, "failed to mark key invalid");
        }
        continue;
      }
      if (status >= 500) {
        discard(res);
        cooldowns.set(target.key.id, COOLDOWN_FAILURE_MS);
        logger.warn({ ...log, httpStatus: status }, "upstream error; failing over");
        continue;
      }
      if (status === 402) {
        // Out of credit with that provider: an admin has to top it up.
        discard(res);
        cooldowns.set(target.key.id, COOLDOWN_UNAVAILABLE_MS);
        logger.error({ ...log, httpStatus: status }, "upstream key out of credit; failing over");
        continue;
      }
      if (status === 404 && isUnknownModel(detail)) {
        // The provider doesn't serve this upstream model (retired or misnamed): bench the route.
        discard(res);
        cooldowns.set(routeCooldownKey(model.id, target.provider.id), COOLDOWN_UNAVAILABLE_MS);
        logger.error({ ...log, httpStatus: status }, "upstream model not found; failing over");
        continue;
      }
      if (FAILOVER_STATUSES.has(status)) {
        discard(res);
        logger.warn({ ...log, httpStatus: status }, "upstream refused the request; failing over");
        continue;
      }

      // Any other 4xx is about the request itself (too long, bad parameter, a moderation block):
      // another key or provider would say the same, so the upstream's message goes back to the
      // agent, scrubbed of the upstream model name, hosts and request ids. Not failing over keeps
      // a flagged prompt off the other keys (and their accounts), and no cooldown means one
      // user's requests can't take keys out of service for everyone (G15).
      const message = detail ? detail.message : await upstreamErrorMessage(res);
      done({ status: "error", httpStatus: status, tokens: ZERO_TOKENS, target, attempts });
      return errorResponse(
        "bad_request",
        message
          ? sanitizeUpstreamMessage(message, target.route, target.provider)
          : `Upstream rejected the request (HTTP ${status})`,
        {},
        status,
      );
    }

    const code = attempts === 0 ? "no_capacity" : "upstream_error";
    done({
      status: "error",
      httpStatus: code === "no_capacity" ? 503 : 502,
      tokens: ZERO_TOKENS,
      target: last,
      attempts,
    });
    return code === "no_capacity"
      ? errorResponse("no_capacity", "No capacity for this model right now. Try again shortly.")
      : errorResponse("upstream_error", "The model provider failed. Try again shortly.");
  }

  /**
   * The client left before this attempt was sent: the request never left the gateway, so it
   * isn't billed (BETA_READINESS_PLAN.md decision 2).
   */
  function clientGone(done: (o: Outcome) => void, target: Target | null, attempts: number) {
    done({ status: "aborted", httpStatus: null, tokens: ZERO_TOKENS, target, attempts });
    // Nobody is listening; the status only matters for the node adapter's bookkeeping.
    return new Response(null, { status: 499 });
  }

  /**
   * The client left after the upstream request was sent but before its headers arrived. The
   * prompt was already dispatched and the provider may well bill it, so the estimated input is
   * billed (as for any request that didn't complete, G2); nothing was generated for the client.
   */
  function clientGoneAfterDispatch(
    body: AnthropicRequest,
    done: (o: Outcome) => void,
    target: Target,
    attempts: number,
  ) {
    const { tokens, estimated } = settleUsage({
      reported: ZERO_TOKENS,
      ok: false,
      distrustZeroUsage: true,
      estimateInput: () => estimateInputTokens(body),
      meteredOutput: 0,
    });
    done({
      status: "aborted",
      httpStatus: null,
      tokens,
      reported: ZERO_TOKENS,
      estimated,
      target,
      attempts,
    });
    return new Response(null, { status: 499 });
  }

  async function respond(a: {
    body: AnthropicRequest;
    model: schema.InferenceModelRow;
    signal: AbortSignal;
    done: (o: Outcome) => void;
    target: Target;
    res: Response;
    call: Extract<Awaited<ReturnType<typeof callUpstream>>, { kind: "response" }>;
    attempts: number;
  }): Promise<Response> {
    const { target, res, call, done, attempts } = a;
    const anthropic = target.provider.format === "anthropic";
    /**
     * Records a request whose upstream headers arrived, so it reached the provider: what the
     * upstream reported, raised to an estimate when the response didn't complete or (OpenAI
     * format) completed without usage (BETA_READINESS_PLAN.md G2, G11).
     */
    const finish = (
      status: UsageStatus,
      httpStatus: number | null,
      reported: TokenCounts,
      meteredOutput: number,
      anomalies?: readonly string[],
    ) => {
      const { tokens, estimated } = settleUsage({
        reported,
        ok: status === "ok",
        distrustZeroUsage: !anthropic,
        estimateInput: () => estimateInputTokens(a.body),
        meteredOutput,
      });
      done({ status, httpStatus, tokens, reported, estimated, target, attempts, anomalies });
    };

    const upstreamBody = res.body;
    if (!upstreamBody) {
      call.detach();
      finish("error", 502, ZERO_TOKENS, 0);
      return errorResponse("upstream_error", "The model provider sent an empty response");
    }

    // The agent sees the public model id and scrubbed upstream errors (G18).
    const identity = {
      model: a.model.id,
      scrub: (m: string) => sanitizeUpstreamMessage(m, target.route, target.provider),
    };
    const transform: StreamTransform = anthropic
      ? passthroughTransform(identity)
      : chatTransform({ messageId: newMessageId(), ...identity });
    const stream = relay({
      upstream: upstreamBody,
      transform,
      abort: call.abort,
      clientSignal: a.signal,
      idleTimeoutMs: config.upstreamIdleTimeoutMs,
      onDone: (status) => {
        call.detach();
        finish(status, res.status, transform.tokens, transform.meteredTokens, transform.anomalies);
      },
    });
    if (a.body.stream === true) return sse(stream);
    return assemble(stream, a.signal, call.abort);
  }

  /**
   * Serves a client `stream:false` request: reads the relayed Anthropic events to the end (the
   * relay records usage as for any stream) and answers with the assembled `message` body.
   */
  async function assemble(
    stream: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    abortUpstream: AbortController,
  ): Promise<Response> {
    const reader = stream.getReader();
    const parser = new SseParser();
    const message = new MessageAssembler();
    // Cancelling the relay records the request as aborted and stops the upstream.
    const onAbort = () => void reader.cancel().catch(() => {});
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    let size = 0;
    let tooLarge = false;
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        if (tooLarge) continue;
        size += r.value.byteLength;
        if (size > MAX_ASSEMBLED_BYTES) {
          // The relay sees the upstream fail, ends with an error event and records `error`.
          tooLarge = true;
          abortUpstream.abort();
          continue;
        }
        for (const ev of parser.push(r.value)) message.observe(ev);
      }
      for (const ev of parser.end()) message.observe(ev);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    // Nobody is listening; the status only matters for the node adapter's bookkeeping.
    if (signal.aborted) return new Response(null, { status: 499 });
    if (tooLarge) {
      return errorResponse("upstream_error", "The model provider's response was too large");
    }
    const body = message.body();
    if (message.completed && body) return json(200, body);
    // The transforms already scrubbed an upstream message (G18).
    return errorResponse(
      "upstream_error",
      message.error?.message || "The model provider's response failed",
    );
  }

  async function idle(): Promise<void> {
    while (background.size > 0) await Promise.allSettled([...background]);
  }

  return {
    handle,
    start() {
      if (flushTimer) return;
      flushTimer = setInterval(() => void touches.flush(), config.keyTouchFlushMs);
      flushTimer.unref?.();
      spoolTimer = setInterval(() => void spool.flush(), config.usageSpoolFlushMs);
      spoolTimer.unref?.();
    },
    activeRequests() {
      let n = 0;
      for (const v of inflight.values()) n += v;
      return n;
    },
    idle,
    flushUsageSpool: () => spool.flush(),
    async close(opts = {}) {
      if (flushTimer) clearInterval(flushTimer);
      if (spoolTimer) clearInterval(spoolTimer);
      flushTimer = null;
      spoolTimer = null;
      isClosing = true;
      markClosing();
      const { signal } = opts;
      const stopped = signal
        ? new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          })
        : null;
      const bounded = (p: Promise<unknown>) => (stopped ? Promise.race([p, stopped]) : p);
      await bounded(idle());
      if (background.size > 0) {
        logger.error(
          { writes: background.size },
          "shutdown deadline reached with usage writes still running",
        );
      }
      await bounded(spool.flush({ force: true, signal }));
      if (spool.size > 0) {
        const micros = spool.pending.reduce((n, r) => n + r.costMicros, 0);
        logger.error(
          { rows: spool.size, costMicros: micros },
          "usage rows still unwritten at shutdown; they are lost",
        );
      }
      await bounded(touches.flush());
    },
    invalidateSnapshot() {
      snapshots.invalidate();
    },
  };
}
