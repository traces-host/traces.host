/**
 * In-memory state that keeps the per-request database work small (docs/plans/AGENT_PLAN.md §4.1).
 * Everything here is per process: with several replicas each keeps its own copy, which only
 * loosens the concurrency cap and makes cooldowns per replica.
 */
import type {
  Clock,
  GlobalSpendTotals,
  InferenceRuntimeService,
  InferenceSnapshot,
  KeyMeta,
  Logger,
  RecordUsageInput,
  UserInferenceState,
} from "@traces-host/core-server";

type InferenceSettingsRow = InferenceSnapshot["settings"];

/** Insertion-ordered Map used as an LRU: reads move an entry to the back. */
export class LruCache<K, V> {
  #map = new Map<K, V>();
  constructor(private readonly max: number) {}

  get(key: K): V | undefined {
    const v = this.#map.get(key);
    if (v === undefined) return undefined;
    this.#map.delete(key);
    this.#map.set(key, v);
    return v;
  }

  has(key: K): boolean {
    return this.#map.has(key);
  }

  set(key: K, value: V): void {
    this.#map.delete(key);
    this.#map.set(key, value);
    while (this.#map.size > this.max) {
      const oldest = this.#map.keys().next();
      if (oldest.done) break;
      this.#map.delete(oldest.value);
    }
  }

  delete(key: K): void {
    this.#map.delete(key);
  }

  get size(): number {
    return this.#map.size;
  }
}

/**
 * The runtime snapshot (settings, models, routes, providers, key metadata), reloaded at most
 * every `ttlMs`. Concurrent callers share one reload. If a reload fails the previous snapshot
 * keeps serving and the next attempt waits `retryMs`, so a database blip doesn't take the
 * gateway down or hammer the database.
 */
export class SnapshotCache {
  #snap: InferenceSnapshot | null = null;
  #validUntil = 0;
  #loading: Promise<InferenceSnapshot> | null = null;

  constructor(
    private readonly load: () => Promise<InferenceSnapshot>,
    private readonly clock: Clock,
    private readonly ttlMs: number,
    private readonly logger: Logger,
    private readonly retryMs = 5_000,
  ) {}

  async get(): Promise<InferenceSnapshot> {
    if (this.#snap && this.clock.now().getTime() < this.#validUntil) return this.#snap;
    this.#loading ??= this.load()
      .then((s) => {
        this.#snap = s;
        this.#validUntil = this.clock.now().getTime() + this.ttlMs;
        return s;
      })
      .finally(() => {
        this.#loading = null;
      });
    try {
      return await this.#loading;
    } catch (err) {
      if (!this.#snap) throw err;
      this.logger.warn({ err }, "snapshot reload failed; serving the previous one");
      this.#validUntil = this.clock.now().getTime() + this.retryMs;
      return this.#snap;
    }
  }

  /** Forces the next `get()` to reload. */
  invalidate(): void {
    this.#validUntil = 0;
  }
}

/**
 * Per-user limit state with a short TTL. Entries are dropped after each of the user's requests
 * completes, so the next request sees the spend that request just recorded.
 */
export class UserStateCache {
  #entries = new Map<string, { promise: Promise<UserInferenceState | null>; expiresAt: number }>();

  constructor(
    private readonly runtime: Pick<InferenceRuntimeService, "userState">,
    private readonly clock: Clock,
    private readonly ttlMs: number,
  ) {}

  get(userId: string, settings: InferenceSettingsRow): Promise<UserInferenceState | null> {
    const now = this.clock.now().getTime();
    const hit = this.#entries.get(userId);
    if (hit && now < hit.expiresAt) return hit.promise;
    const entry = {
      promise: this.runtime.userState(userId, settings),
      expiresAt: now + this.ttlMs,
    };
    this.#entries.set(userId, entry);
    entry.promise.catch(() => {
      if (this.#entries.get(userId) === entry) this.#entries.delete(userId);
    });
    // Bounded by active users; expired entries are swept occasionally.
    if (this.#entries.size > 10_000) this.#sweep(now);
    return entry.promise;
  }

  /**
   * Like `get`, but loads again while the entry was dropped during the wait: a request of this
   * user finished meanwhile, and its spend may be missing from the state the wait returned
   * (while its reservation is already released). Read the user's reservations synchronously
   * after this resolves and every finished request is counted once, in the state or as a
   * reservation. Gives up after `tries` loads and returns the last state.
   */
  async getCurrent(
    userId: string,
    settings: InferenceSettingsRow,
    tries = 3,
  ): Promise<UserInferenceState | null> {
    for (let i = 1; ; i++) {
      const promise = this.get(userId, settings);
      const state = await promise;
      if (this.#entries.get(userId)?.promise === promise || i >= tries) return state;
    }
  }

  invalidate(userId: string): void {
    this.#entries.delete(userId);
  }

  #sweep(now: number): void {
    for (const [k, v] of this.#entries) if (v.expiresAt <= now) this.#entries.delete(k);
  }
}

/**
 * A short-lived per-key answer (the `/tc/1/usage` response, G4). Concurrent callers share one
 * load; a failed load isn't cached. Bounded by `max` entries, least recently used first out.
 */
export class TtlCache<V> {
  #lru: LruCache<string, { promise: Promise<V>; expiresAt: number }>;

  constructor(
    private readonly clock: Clock,
    private readonly ttlMs: number,
    max = 10_000,
  ) {
    this.#lru = new LruCache(max);
  }

  get(key: string, load: () => Promise<V>): Promise<V> {
    const now = this.clock.now().getTime();
    const hit = this.#lru.get(key);
    if (hit && now < hit.expiresAt) return hit.promise;
    const entry = { promise: load(), expiresAt: now + this.ttlMs };
    this.#lru.set(key, entry);
    entry.promise.catch(() => {
      if (this.#lru.get(key) === entry) this.#lru.delete(key);
    });
    return entry.promise;
  }

  invalidate(key: string): void {
    this.#lru.delete(key);
  }
}

/**
 * Per-user token bucket for inference requests (G4): `perMinute` tokens, refilled evenly over a
 * minute. Per replica, like the concurrency cap. Users idle long enough to be full again are
 * forgotten first when the table is full.
 */
export class RequestRateLimiter {
  #buckets: LruCache<string, { tokens: number; at: number }>;

  constructor(
    private readonly clock: Clock,
    private readonly perMinute: () => number | null,
    max = 50_000,
  ) {
    this.#buckets = new LruCache(max);
  }

  /** Takes one token: 0 when admitted, else how many ms until the next token. */
  take(userId: string): number {
    const limit = this.perMinute();
    if (limit === null) return 0;
    const now = this.clock.now().getTime();
    const ratePerMs = limit / 60_000;
    const b = this.#buckets.get(userId) ?? { tokens: limit, at: now };
    const tokens = Math.min(limit, b.tokens + Math.max(0, now - b.at) * ratePerMs);
    if (tokens >= 1) {
      this.#buckets.set(userId, { tokens: tokens - 1, at: now });
      return 0;
    }
    this.#buckets.set(userId, { tokens, at: now });
    return Math.ceil((1 - tokens) / ratePerMs);
  }
}

/** Decrypted provider keys, in memory only. Keyed by id + sealed value, so a rotation re-opens. */
export class KeyCache {
  #plain = new Map<string, { sealed: string; plain: string }>();

  constructor(private readonly open: (sealed: string) => string) {}

  /** Throws when the key can't be opened (wrong SECRETS_ENCRYPTION_KEY, corrupt value). */
  get(key: KeyMeta): string {
    const hit = this.#plain.get(key.id);
    if (hit && hit.sealed === key.secret) return hit.plain;
    const plain = this.open(key.secret);
    this.#plain.set(key.id, { sealed: key.secret, plain });
    return plain;
  }

  /** Forgets keys that no longer exist (called after each snapshot reload). */
  retain(snapshot: InferenceSnapshot): void {
    const live = new Set<string>();
    for (const list of snapshot.keys.values()) for (const k of list) live.add(k.id);
    for (const id of this.#plain.keys()) if (!live.has(id)) this.#plain.delete(id);
  }
}

/** Keys benched after rate limits or upstream failures, until a clock time. */
export class Cooldowns {
  #until = new Map<string, number>();
  constructor(private readonly clock: Clock) {}

  set(keyId: string, ms: number): void {
    const until = this.clock.now().getTime() + ms;
    if ((this.#until.get(keyId) ?? 0) < until) this.#until.set(keyId, until);
  }

  active(keyId: string): boolean {
    const until = this.#until.get(keyId);
    if (until === undefined) return false;
    if (until > this.clock.now().getTime()) return true;
    this.#until.delete(keyId);
    return false;
  }
}

/** Batches `last_used_at` stamps; flushed on an interval and on shutdown. */
export class KeyTouches {
  #pending = new Set<string>();
  constructor(
    private readonly runtime: Pick<InferenceRuntimeService, "touchKeys">,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  add(keyId: string): void {
    this.#pending.add(keyId);
  }

  async flush(): Promise<void> {
    if (this.#pending.size === 0) return;
    const ids = [...this.#pending];
    this.#pending.clear();
    try {
      await this.runtime.touchKeys(ids, this.clock.now());
    } catch (err) {
      // Best effort: re-queue so the next flush tries again.
      for (const id of ids) this.#pending.add(id);
      this.logger.warn({ err }, "failed to stamp provider key usage");
    }
  }
}

export interface Pin {
  providerId: string;
  keyId: string;
  /** Last time the database row's `updated_at` was written (ms). */
  touchedAt: number;
}

/**
 * Sticky (session, model) → provider + key, with an LRU in front of the database. The row is
 * written only when the pin changes; an unchanged pin refreshes `updated_at` (which the worker's
 * 7-day prune reads) at most once per `touchIntervalMs`.
 */
export class AffinityStore {
  #lru: LruCache<string, Pin | null>;

  constructor(
    private readonly runtime: Pick<
      InferenceRuntimeService,
      "getAffinity" | "setAffinity" | "touchAffinity"
    >,
    private readonly clock: Clock,
    size: number,
    private readonly touchIntervalMs: number,
  ) {
    this.#lru = new LruCache(size);
  }

  async get(sessionKey: string, modelId: string): Promise<Pin | null> {
    const k = `${sessionKey}\n${modelId}`;
    const hit = this.#lru.get(k);
    if (hit !== undefined) return hit;
    const row = await this.runtime.getAffinity(sessionKey, modelId);
    const pin = row
      ? { providerId: row.providerId, keyId: row.keyId, touchedAt: row.updatedAt.getTime() }
      : null;
    this.#lru.set(k, pin);
    return pin;
  }

  async record(input: {
    sessionKey: string;
    modelId: string;
    userId: string;
    providerId: string;
    keyId: string;
  }): Promise<void> {
    const k = `${input.sessionKey}\n${input.modelId}`;
    const cur = this.#lru.get(k);
    const now = this.clock.now().getTime();
    if (cur && cur.providerId === input.providerId && cur.keyId === input.keyId) {
      if (now - cur.touchedAt < this.touchIntervalMs) return;
      this.#lru.set(k, { ...cur, touchedAt: now });
      await this.runtime.touchAffinity(input.sessionKey, input.modelId);
      return;
    }
    this.#lru.set(k, { providerId: input.providerId, keyId: input.keyId, touchedAt: now });
    try {
      await this.runtime.setAffinity(input);
    } catch (err) {
      // E.g. the key was deleted meanwhile; forget the pin so the next request re-reads it.
      this.#lru.delete(k);
      throw err;
    }
  }
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Spend over the last hour and day, for the global caps (docs/plans/BETA_READINESS_PLAN.md G3):
 * the database totals, re-read at most every `refreshMs`, plus what this replica recorded since
 * that read started. Concurrent callers share one read; a failed read keeps the last totals and
 * retries after `retryMs`. Requests still in flight aren't counted here; the gateway adds their
 * reservations (G7).
 */
export class GlobalSpend {
  #base: GlobalSpendTotals | null = null;
  #validUntil = 0;
  #loading: Promise<void> | null = null;
  #local: { at: number; micros: number }[] = [];

  constructor(
    private readonly runtime: Pick<InferenceRuntimeService, "globalSpend">,
    private readonly clock: Clock,
    private readonly refreshMs: number,
    private readonly logger: Logger,
    private readonly retryMs = 5_000,
  ) {}

  /** Spend this replica just recorded. */
  add(micros: number): void {
    if (micros > 0) this.#local.push({ at: this.clock.now().getTime(), micros });
  }

  async get(): Promise<GlobalSpendTotals> {
    if (!this.#base || this.clock.now().getTime() >= this.#validUntil) await this.#reload();
    return this.peek()!;
  }

  /** The totals without reloading (null before the first read): for a re-check without an await. */
  peek(): GlobalSpendTotals | null {
    if (!this.#base) return null;
    const now = this.clock.now().getTime();
    let { hourMicros, dayMicros } = this.#base;
    for (const e of this.#local) {
      if (e.at > now - DAY_MS) dayMicros += e.micros;
      if (e.at > now - HOUR_MS) hourMicros += e.micros;
    }
    return { hourMicros, dayMicros };
  }

  #reload(): Promise<void> {
    this.#loading ??= (async () => {
      const startedAt = this.clock.now();
      try {
        this.#base = await this.runtime.globalSpend(startedAt);
        // Usage rows committed before the read started are in the totals now; later ones aren't
        // (an entry right at the start may count twice, which errs toward pausing).
        this.#local = this.#local.filter((e) => e.at >= startedAt.getTime());
        this.#validUntil = this.clock.now().getTime() + this.refreshMs;
      } catch (err) {
        if (!this.#base) throw err;
        this.logger.warn({ err }, "global spend reload failed; using the last totals");
        this.#validUntil = this.clock.now().getTime() + this.retryMs;
      }
    })().finally(() => {
      this.#loading = null;
    });
    return this.#loading;
  }
}

/**
 * The SQLSTATE of a Postgres error (the driver's, or one a query builder wrapped in `cause`), or
 * null when the error didn't come from Postgres (a lost connection, a timeout).
 */
export function sqlState(err: unknown): string | null {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && e && typeof e === "object"; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * A write that fails the same way however often it is retried: a data exception (SQLSTATE class
 * 22) or an integrity constraint violation (class 23, e.g. the user was deleted mid-request).
 */
export function isPermanentWriteError(err: unknown): boolean {
  const state = sqlState(err);
  return state !== null && (state.startsWith("22") || state.startsWith("23"));
}

/** Longest wait before a spooled row is tried again. */
export const USAGE_SPOOL_MAX_BACKOFF_MS = 60_000;

interface SpooledRow {
  row: RecordUsageInput;
  /** Failed spool writes so far. */
  failures: number;
  /** Not tried again before this clock time (ms). */
  retryAt: number;
}

export interface SpoolFlushOptions {
  /** Try every row now, ignoring each row's backoff (shutdown's last chance). */
  force?: boolean;
  /** Stops the flush between rows once aborted (shutdown's deadline). */
  signal?: AbortSignal;
}

/**
 * Usage rows whose write failed after every retry (docs/plans/BETA_READINESS_PLAN.md G5), kept in
 * memory and written again by `flush` (on a timer and at shutdown). Each row carries its request
 * id, so a row whose "failed" write did commit is not charged twice. At most `max` rows; a row
 * that doesn't fit is refused (the caller logs it as lost).
 *
 * One bad row never holds up the others: a row that can never be written (`isPermanentWriteError`)
 * is dropped and logged at error level, and a row that failed for any other reason waits
 * `backoffMs` × 2^(failures − 1), at most `USAGE_SPOOL_MAX_BACKOFF_MS`, while the rows after it
 * are still tried.
 */
export class UsageSpool {
  #rows: SpooledRow[] = [];
  #flushing: Promise<void> | null = null;

  constructor(
    private readonly write: (row: RecordUsageInput) => Promise<unknown>,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly max: number,
    private readonly backoffMs: number,
  ) {}

  get size(): number {
    return this.#rows.length;
  }

  /** Cost of a user's spooled rows, not yet visible to the database (G7 counts it). */
  pendingMicros(userId: string): number {
    let n = 0;
    for (const r of this.#rows) if (r.row.userId === userId) n += r.row.costMicros;
    return n;
  }

  /** False when the spool is full and the row was not kept. */
  add(row: RecordUsageInput): boolean {
    if (this.#rows.length >= this.max) return false;
    this.#rows.push({ row, failures: 0, retryAt: 0 });
    return true;
  }

  /**
   * Writes the rows that are due, oldest first. A forced flush that finds another flush running
   * waits for it, then runs its own.
   */
  flush(opts: SpoolFlushOptions = {}): Promise<void> {
    if (this.#flushing) {
      return opts.force ? this.#flushing.then(() => this.flush(opts)) : this.#flushing;
    }
    this.#flushing = this.#run(opts).finally(() => {
      this.#flushing = null;
    });
    return this.#flushing;
  }

  async #run(opts: SpoolFlushOptions): Promise<void> {
    const startedAt = this.clock.now().getTime();
    let failed = 0;
    let lastErr: unknown;
    for (const entry of [...this.#rows]) {
      if (opts.signal?.aborted) break;
      if (!opts.force && entry.retryAt > startedAt) continue;
      try {
        await this.write(entry.row);
        this.#remove(entry);
      } catch (err) {
        if (isPermanentWriteError(err)) {
          this.#remove(entry);
          this.logger.error(
            {
              err,
              userId: entry.row.userId,
              requestId: entry.row.requestId,
              costMicros: entry.row.costMicros,
            },
            "spooled usage row can never be written; dropped",
          );
          continue;
        }
        failed++;
        lastErr = err;
        entry.failures++;
        entry.retryAt =
          this.clock.now().getTime() +
          Math.min(this.backoffMs * 2 ** (entry.failures - 1), USAGE_SPOOL_MAX_BACKOFF_MS);
      }
    }
    if (failed > 0) {
      this.logger.warn(
        { err: lastErr, failed, spooled: this.#rows.length },
        "spooled usage writes failed; retrying later",
      );
    }
  }

  #remove(entry: SpooledRow): void {
    const i = this.#rows.indexOf(entry);
    if (i >= 0) this.#rows.splice(i, 1);
  }

  /** The rows still unwritten (for the shutdown log). */
  get pending(): readonly RecordUsageInput[] {
    return this.#rows.map((r) => r.row);
  }
}

/**
 * Spend each user has been admitted for but not yet recorded (docs/plans/BETA_READINESS_PLAN.md
 * G7): one reservation per in-flight request, its worst case (estimated input plus `max_tokens` of
 * output), released once the request's usage row is written (or spooled, which then counts it).
 * Per replica: with several replicas each sees only its own requests (one replica today).
 */
export class Reservations {
  #byUser = new Map<string, number>();
  #total = 0;

  /** Total reserved for `userId` on this replica. */
  reserved(userId: string): number {
    return this.#byUser.get(userId) ?? 0;
  }

  /** Total reserved for every user on this replica (the global caps count it). */
  total(): number {
    return this.#total;
  }

  /** Reserves `micros` for `userId`; the returned function releases it (once). */
  add(userId: string, micros: number): () => void {
    const amount = Math.max(0, Math.round(micros));
    this.#byUser.set(userId, this.reserved(userId) + amount);
    this.#total += amount;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#total -= amount;
      const left = this.reserved(userId) - amount;
      if (left <= 0) this.#byUser.delete(userId);
      else this.#byUser.set(userId, left);
    };
  }
}
