/**
 * Sync engine (docs/AGENT_PLAN.md §6.3): after each turn, export → convert → redact → upload the
 * root session as a private draft.
 *
 * - Turns are debounced (2 s) and coalesced: one sync in flight per session, turns that end while
 *   it runs merge into one more sync of the latest state, and uploads of one session are at least
 *   15 s apart (except syncNow).
 * - An unchanged unredacted source hash skips redaction and upload.
 * - Transient failures back off 5 s → 5 min with jitter (or the server's Retry-After); blocked
 *   redaction and permanent errors wait for the next turn; a removed trace detaches the session;
 *   a missing or rejected key pauses it as signed_out until a key exists.
 * - Load + convert + redact run for one session at a time across the process and yield to the
 *   event loop between phases, bounding CPU and memory.
 */
import { sessionKey as computeSessionKey } from "@traces-host/agent-protocol";
import type { Trace } from "@traces-host/format";
import { type ConvertResult, convertSession } from "./convert.js";
import {
  ApiError,
  DetachedError,
  NotSignedInError,
  RedactConfigError,
  UnauthorizedError,
  UpgradeRequiredError,
} from "./errors.js";
import { type RedactedTrace, sourceHash } from "./redaction.js";
import {
  emptySession,
  type PersistedSession,
  type RiskFlag,
  type SyncStateStore,
} from "./state.js";
import type {
  AgentLogger,
  SessionBundle,
  SessionLoader,
  SyncEngine as SyncEngineContract,
  SyncEvent,
  SyncSessionStatus,
  SyncState,
} from "./types.js";
import { errorMessage, stripTrailingSlash, yieldToEventLoop } from "./util.js";

export interface SyncClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: SyncClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(fn, ms);
    // Pending syncs must never keep the host process alive.
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface SyncTiming {
  debounceMs: number;
  minIntervalMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Upper bound for a server-requested Retry-After. */
  maxRetryAfterMs: number;
}

export const DEFAULT_TIMING: SyncTiming = {
  debounceMs: 2_000,
  minIntervalMs: 15_000,
  backoffBaseMs: 5_000,
  backoffMaxMs: 5 * 60_000,
  maxRetryAfterMs: 60 * 60_000,
};

export interface SyncRedactor {
  redact(trace: Trace, projectRoot: string | null): Promise<RedactedTrace>;
}

export interface SyncUploader {
  upload(input: { sessionId: string; json: string }): Promise<{ traceId: string }>;
}

export interface SyncEngineOptions {
  apiUrl: string;
  store: SyncStateStore;
  loadSession: SessionLoader;
  getApiKey(): Promise<string | null>;
  redactor: SyncRedactor;
  uploader: SyncUploader;
  onStatus?(event: SyncEvent): void;
  logger: AgentLogger;
  /** Learns the traces.host username (an identity hint) before the first redaction. */
  ensureIdentity?(): Promise<void>;
  convert?(bundle: SessionBundle): ConvertResult;
  clock?: SyncClock;
  random?(): number;
  yieldToEventLoop?(): Promise<void>;
  timing?: Partial<SyncTiming>;
}

interface Runtime {
  timer: unknown | null;
  inFlight: Promise<void> | null;
  /** A turn ended while syncing: run once more afterwards. */
  dirty: boolean;
  /** Last upload (ms), for the minimum interval. */
  lastUploadAt: number | null;
}

type Prepared =
  | { kind: "missing" }
  | { kind: "unchanged" }
  | { kind: "redacted"; redacted: RedactedTrace };

const REQUEUE_ON_RESUME: readonly SyncState[] = ["scheduled", "syncing", "retrying"];

export class SyncEngine implements SyncEngineContract {
  readonly #opts: SyncEngineOptions;
  readonly #clock: SyncClock;
  readonly #timing: SyncTiming;
  readonly #apiUrl: string;
  #runtimes = new Map<string, Runtime>();
  /** Serializes load + convert + redact across sessions. */
  #redactQueue: Promise<unknown> = Promise.resolve();
  #disposed = false;

  constructor(opts: SyncEngineOptions) {
    this.#opts = opts;
    this.#clock = opts.clock ?? realClock;
    this.#timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.#apiUrl = stripTrailingSlash(opts.apiUrl);
  }

  // ---------------------------------------------------------------- contract

  turnEnded(sessionId: string): void {
    if (this.#disposed) return;
    if (this.#opts.store.get(sessionId)?.state === "detached") return;
    const rt = this.#runtime(sessionId);
    if (rt.inFlight) {
      rt.dirty = true;
      return;
    }
    this.#schedule(sessionId);
  }

  async syncNow(sessionId: string): Promise<SyncSessionStatus> {
    const rt = this.#runtime(sessionId);
    if (this.#opts.store.get(sessionId)?.state !== "detached" && !this.#disposed) {
      while (rt.inFlight) await rt.inFlight.catch(() => {});
      this.#clearTimer(rt);
      rt.dirty = false;
      await this.#run(sessionId);
    }
    return this.status(sessionId) ?? this.#snapshot(sessionId, emptySession());
  }

  status(sessionId: string): SyncSessionStatus | null {
    const rec = this.#opts.store.get(sessionId);
    return rec ? this.#snapshot(sessionId, rec) : null;
  }

  list(): SyncSessionStatus[] {
    return this.#opts.store.entries().map(([id, rec]) => this.#snapshot(id, rec));
  }

  resume(): void {
    if (this.#disposed) return;
    const now = this.#clock.now();
    for (const [id, rec] of this.#opts.store.entries()) {
      if (!REQUEUE_ON_RESUME.includes(rec.state)) continue;
      const rt = this.#runtime(id);
      if (rt.inFlight || rt.timer) continue;
      const persistedAt = rec.nextAttemptAt ? Date.parse(rec.nextAttemptAt) : Number.NaN;
      const due = Math.max(
        now + this.#timing.debounceMs,
        Number.isNaN(persistedAt) ? 0 : persistedAt,
      );
      this.#setTimer(id, rt, due);
      this.#update(id, {
        state: rec.state === "retrying" ? "retrying" : "scheduled",
        nextAttemptAt: new Date(due).toISOString(),
      });
    }
  }

  // ---------------------------------------------------------------- extras

  /** Re-queues signed-out sessions (after a sign-in, or once any sync finds a key). */
  requeueSignedOut(except?: string): void {
    if (this.#disposed) return;
    for (const [id, rec] of this.#opts.store.entries()) {
      if (id === except || rec.state !== "signed_out") continue;
      const rt = this.#runtime(id);
      if (!rt.inFlight) this.#schedule(id);
    }
  }

  /** Stops timers and flushes state; in-flight syncs finish on their own. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    for (const rt of this.#runtimes.values()) this.#clearTimer(rt);
    await this.#opts.store.flush();
  }

  /** Test helper: resolves once no sync is running. */
  async whenIdle(): Promise<void> {
    while (true) {
      const running = [...this.#runtimes.values()].map((r) => r.inFlight).filter(Boolean);
      if (!running.length) return;
      await Promise.allSettled(running);
    }
  }

  // ---------------------------------------------------------------- internals

  #runtime(sessionId: string): Runtime {
    let rt = this.#runtimes.get(sessionId);
    if (!rt) {
      const rec = this.#opts.store.get(sessionId);
      const last = rec?.lastSyncedAt ? Date.parse(rec.lastSyncedAt) : Number.NaN;
      rt = {
        timer: null,
        inFlight: null,
        dirty: false,
        lastUploadAt: Number.isNaN(last) ? null : last,
      };
      this.#runtimes.set(sessionId, rt);
    }
    return rt;
  }

  #snapshot(sessionId: string, rec: PersistedSession): SyncSessionStatus {
    return {
      sessionId,
      state: rec.state,
      traceId: rec.traceId,
      traceUrl: rec.traceId ? `${this.#apiUrl}/drafts/${encodeURIComponent(rec.traceId)}` : null,
      lastSyncedAt: rec.lastSyncedAt,
      lastError: rec.lastError,
      nextAttemptAt: rec.nextAttemptAt,
      riskFlags: rec.riskFlags.map((f) => ({ ...f })),
    };
  }

  /** Applies a change; persists it and emits onStatus when anything changed. */
  #update(sessionId: string, patch: Partial<PersistedSession>): void {
    const prev = this.#opts.store.get(sessionId);
    const next: PersistedSession = { ...(prev ?? emptySession()), ...patch };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.#opts.store.set(sessionId, next);
    try {
      this.#opts.onStatus?.({
        sessionId,
        status: this.#snapshot(sessionId, next),
        previous: prev?.state ?? null,
      });
    } catch (err) {
      this.#opts.logger.warn("onStatus threw", { error: errorMessage(err) });
    }
  }

  #clearTimer(rt: Runtime): void {
    if (rt.timer !== null) {
      this.#clock.clearTimeout(rt.timer);
      rt.timer = null;
    }
  }

  #setTimer(sessionId: string, rt: Runtime, dueMs: number): void {
    this.#clearTimer(rt);
    if (this.#disposed) return;
    rt.timer = this.#clock.setTimeout(
      () => {
        rt.timer = null;
        void this.#run(sessionId);
      },
      Math.max(0, dueMs - this.#clock.now()),
    );
  }

  /** Debounced schedule respecting the minimum upload interval and any pending backoff. */
  #schedule(sessionId: string): void {
    const rt = this.#runtime(sessionId);
    const rec = this.#opts.store.get(sessionId);
    const now = this.#clock.now();
    let due = now + this.#timing.debounceMs;
    if (rt.lastUploadAt !== null) due = Math.max(due, rt.lastUploadAt + this.#timing.minIntervalMs);
    const retrying = rec?.state === "retrying" && rec.nextAttemptAt !== null;
    if (retrying) {
      const at = Date.parse(rec.nextAttemptAt!);
      if (!Number.isNaN(at)) due = Math.max(due, at);
    }
    this.#setTimer(sessionId, rt, due);
    this.#update(sessionId, {
      state: retrying ? "retrying" : "scheduled",
      nextAttemptAt: new Date(due).toISOString(),
    });
  }

  #run(sessionId: string): Promise<void> {
    const rt = this.#runtime(sessionId);
    if (rt.inFlight) {
      rt.dirty = true;
      return rt.inFlight;
    }
    this.#clearTimer(rt);
    const p = this.#sync(sessionId, rt).finally(() => {
      rt.inFlight = null;
      if (!rt.dirty || this.#disposed) return;
      rt.dirty = false;
      const state = this.#opts.store.get(sessionId)?.state;
      // A pending backoff timer already covers the merged turn; detached/signed_out stay put.
      if (state === "detached" || state === "signed_out" || rt.timer !== null) return;
      this.#schedule(sessionId);
    });
    rt.inFlight = p;
    return p;
  }

  #withRedactionLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#redactQueue.then(fn, fn);
    this.#redactQueue = run.catch(() => {});
    return run;
  }

  async #sync(sessionId: string, rt: Runtime): Promise<void> {
    const before = this.#opts.store.get(sessionId);
    if (before?.state === "detached") return;
    this.#update(sessionId, { state: "syncing", nextAttemptAt: null });
    const yieldNow = this.#opts.yieldToEventLoop ?? yieldToEventLoop;
    try {
      if (!(await this.#opts.getApiKey())) throw new NotSignedInError();
      this.requeueSignedOut(sessionId);
      await this.#ensureIdentity();
      const key = before?.sessionKey ?? (await computeSessionKey(sessionId));

      const prepared = await this.#withRedactionLock<Prepared>(async () => {
        const bundle = await this.#opts.loadSession(sessionId);
        if (!bundle) return { kind: "missing" };
        await yieldNow();
        const { trace, projectRoot } = (this.#opts.convert ?? convertSession)(bundle);
        await yieldNow();
        const current = this.#opts.store.get(sessionId);
        if (current?.traceId && current.lastSourceSha256 === sourceHash(trace))
          return { kind: "unchanged" };
        await yieldNow();
        const redacted = await this.#opts.redactor.redact(trace, projectRoot);
        await yieldNow();
        return { kind: "redacted", redacted };
      });

      if (prepared.kind === "missing") {
        const traceId = this.#opts.store.get(sessionId)?.traceId;
        this.#update(sessionId, {
          state: traceId ? "synced" : "idle",
          lastError: "The session no longer exists locally.",
          sessionKey: key,
        });
        return;
      }
      if (prepared.kind === "unchanged") {
        this.#update(sessionId, { state: "synced", lastError: null, attempts: 0, sessionKey: key });
        return;
      }
      const { redacted } = prepared;
      const flags = riskFlags(redacted);
      if (redacted.blocked) {
        this.#update(sessionId, {
          state: "blocked",
          lastError:
            "Redaction verification found values it could not remove; nothing was uploaded.",
          riskFlags: flags,
          attempts: 0,
          sessionKey: key,
        });
        return;
      }
      const result = await this.#opts.uploader.upload({ sessionId, json: redacted.json });
      const now = this.#clock.now();
      rt.lastUploadAt = now;
      this.#update(sessionId, {
        state: "synced",
        traceId: result.traceId,
        lastSourceSha256: redacted.sourceSha256,
        lastSyncedAt: new Date(now).toISOString(),
        lastError: null,
        attempts: 0,
        riskFlags: flags,
        sessionKey: key,
      });
    } catch (err) {
      this.#fail(sessionId, rt, err);
    }
  }

  async #ensureIdentity(): Promise<void> {
    try {
      await this.#opts.ensureIdentity?.();
    } catch (err) {
      this.#opts.logger.debug("identity lookup failed", { error: errorMessage(err) });
    }
  }

  #backoff(attempts: number): number {
    const { backoffBaseMs, backoffMaxMs } = this.#timing;
    const raw = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.max(0, attempts - 1));
    const jitter = 0.8 + 0.4 * (this.#opts.random ?? Math.random)();
    return Math.round(Math.min(backoffMaxMs, raw * jitter));
  }

  #fail(sessionId: string, rt: Runtime, err: unknown): void {
    if (err instanceof NotSignedInError || err instanceof UnauthorizedError) {
      this.#update(sessionId, { state: "signed_out", lastError: err.message, nextAttemptAt: null });
      return;
    }
    if (err instanceof DetachedError) {
      this.#update(sessionId, { state: "detached", lastError: err.message, nextAttemptAt: null });
      return;
    }
    const prev = this.#opts.store.get(sessionId);
    if (err instanceof ApiError && err.retryable && !(err instanceof UpgradeRequiredError)) {
      const attempts = (prev?.attempts ?? 0) + 1;
      const delay =
        err.retryAfterMs !== null
          ? Math.min(this.#timing.maxRetryAfterMs, Math.max(1_000, err.retryAfterMs))
          : this.#backoff(attempts);
      const due = this.#clock.now() + delay;
      this.#setTimer(sessionId, rt, due);
      this.#update(sessionId, {
        state: "retrying",
        lastError: err.message,
        attempts,
        nextAttemptAt: new Date(due).toISOString(),
      });
      return;
    }
    // Permanent for now (outdated client, invalid redact.toml, a 4xx, a bug): no automatic
    // retry; the next turn or syncNow tries again.
    if (!(err instanceof ApiError) && !(err instanceof RedactConfigError))
      this.#opts.logger.error("sync failed", { sessionId, error: errorMessage(err) });
    this.#update(sessionId, {
      state: "retrying",
      lastError: errorMessage(err),
      nextAttemptAt: null,
    });
  }
}

function riskFlags(r: RedactedTrace): RiskFlag[] {
  return r.report.riskFlags.map((f) => ({
    code: f.code,
    severity: f.severity,
    message: f.message,
  }));
}
