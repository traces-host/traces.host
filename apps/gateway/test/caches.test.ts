import type {
  InferenceSnapshot,
  KeyMeta,
  Logger,
  RecordUsageInput,
  UserInferenceState,
} from "@traces-host/core-server";
import { ManualClock, silentLogger } from "@traces-host/core-server";
import { describe, expect, it, vi } from "vitest";
import {
  AffinityStore,
  Cooldowns,
  isPermanentWriteError,
  KeyCache,
  KeyTouches,
  LruCache,
  RequestRateLimiter,
  Reservations,
  SnapshotCache,
  sqlState,
  TtlCache,
  UsageSpool,
  UserStateCache,
} from "../src/caches.js";
import { routeSeed, weightedPick } from "../src/routing.js";

const snap = (n: number) => ({ loadedAt: new Date(n) }) as unknown as InferenceSnapshot;

describe("SnapshotCache", () => {
  it("loads once for concurrent callers and reloads after the TTL", async () => {
    const clock = new ManualClock();
    let n = 0;
    const load = vi.fn(async () => snap(++n));
    const cache = new SnapshotCache(load, clock, 15_000, silentLogger);
    const [a, b] = await Promise.all([cache.get(), cache.get()]);
    expect(a).toBe(b);
    expect(load).toHaveBeenCalledTimes(1);
    clock.advance(14_999);
    expect(await cache.get()).toBe(a);
    clock.advance(1);
    expect((await cache.get()).loadedAt.getTime()).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps serving the previous snapshot when a reload fails, retrying later", async () => {
    const clock = new ManualClock();
    const first = snap(1);
    const load = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("db down"));
    const cache = new SnapshotCache(load, clock, 15_000, silentLogger, 5_000);
    await cache.get();
    clock.advance(15_000);
    expect(await cache.get()).toBe(first);
    expect(await cache.get()).toBe(first);
    expect(load).toHaveBeenCalledTimes(2);
    load.mockResolvedValueOnce(snap(3));
    clock.advance(5_000);
    expect((await cache.get()).loadedAt.getTime()).toBe(3);
  });

  it("throws when the first load fails", async () => {
    const cache = new SnapshotCache(
      () => Promise.reject(new Error("db down")),
      new ManualClock(),
      15_000,
      silentLogger,
    );
    await expect(cache.get()).rejects.toThrow("db down");
  });
});

describe("AffinityStore", () => {
  function store() {
    const clock = new ManualClock("2026-11-28T12:00:00Z");
    const runtime = {
      getAffinity: vi.fn(async () => null),
      setAffinity: vi.fn(async () => {}),
      touchAffinity: vi.fn(async () => {}),
    };
    return { clock, runtime, s: new AffinityStore(runtime, clock, 100, 10 * 60_000) };
  }
  const pin = { sessionKey: "s", modelId: "m", userId: "u", providerId: "p", keyId: "k1" };

  it("writes only when the pin changes and touches at most every 10 minutes", async () => {
    const { clock, runtime, s } = store();
    expect(await s.get("s", "m")).toBeNull();
    expect(await s.get("s", "m")).toBeNull();
    expect(runtime.getAffinity).toHaveBeenCalledTimes(1);

    await s.record(pin);
    expect(runtime.setAffinity).toHaveBeenCalledTimes(1);
    clock.advance(9 * 60_000);
    await s.record(pin);
    expect(runtime.touchAffinity).not.toHaveBeenCalled();
    clock.advance(60_000);
    await s.record(pin);
    expect(runtime.touchAffinity).toHaveBeenCalledTimes(1);
    expect(runtime.setAffinity).toHaveBeenCalledTimes(1);

    await s.record({ ...pin, keyId: "k2" });
    expect(runtime.setAffinity).toHaveBeenCalledTimes(2);
    expect(await s.get("s", "m")).toMatchObject({ providerId: "p", keyId: "k2" });
  });

  it("forgets a pin whose write failed", async () => {
    const { runtime, s } = store();
    runtime.setAffinity.mockRejectedValueOnce(new Error("fk violation"));
    await expect(s.record(pin)).rejects.toThrow();
    await s.get("s", "m");
    expect(runtime.getAffinity).toHaveBeenCalledTimes(1);
  });
});

describe("small caches", () => {
  it("evicts the least recently used entry", () => {
    const lru = new LruCache<string, number>(2);
    lru.set("a", 1);
    lru.set("b", 2);
    lru.get("a");
    lru.set("c", 3);
    expect(lru.has("a")).toBe(true);
    expect(lru.has("b")).toBe(false);
    expect(lru.size).toBe(2);
  });

  it("re-opens a key after rotation and forgets deleted keys", () => {
    const open = vi.fn((sealed: string) => `plain:${sealed}`);
    const keys = new KeyCache(open);
    const k = { id: "ik_1", secret: "sb1:a" } as KeyMeta;
    expect(keys.get(k)).toBe("plain:sb1:a");
    expect(keys.get(k)).toBe("plain:sb1:a");
    expect(open).toHaveBeenCalledTimes(1);
    expect(keys.get({ ...k, secret: "sb1:b" })).toBe("plain:sb1:b");
    expect(open).toHaveBeenCalledTimes(2);
    keys.retain({ keys: new Map() } as unknown as InferenceSnapshot);
    keys.get({ ...k, secret: "sb1:b" });
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("refills a user's request bucket evenly and keeps users apart (G4)", () => {
    const clock = new ManualClock();
    let limit: number | null = 3;
    const r = new RequestRateLimiter(clock, () => limit);
    expect([r.take("a"), r.take("a"), r.take("a")]).toEqual([0, 0, 0]);
    expect(r.take("a")).toBe(20_000);
    expect(r.take("b")).toBe(0);
    clock.advance(10_000);
    expect(r.take("a")).toBe(10_000);
    clock.advance(10_000);
    expect(r.take("a")).toBe(0);
    // A long idle refills to the burst, never beyond.
    clock.advance(10 * 60_000);
    expect([r.take("a"), r.take("a"), r.take("a")]).toEqual([0, 0, 0]);
    expect(r.take("a")).toBeGreaterThan(0);
    limit = null;
    expect(r.take("a")).toBe(0);
  });

  it("shares and expires cached answers and forgets failed ones (G4)", async () => {
    const clock = new ManualClock();
    const c = new TtlCache<number>(clock, 15_000);
    let n = 0;
    const load = vi.fn(async () => ++n);
    expect(await Promise.all([c.get("u", load), c.get("u", load)])).toEqual([1, 1]);
    clock.advance(14_999);
    expect(await c.get("u", load)).toBe(1);
    clock.advance(1);
    expect(await c.get("u", load)).toBe(2);
    c.invalidate("u");
    expect(await c.get("u", load)).toBe(3);
    await expect(c.get("v", async () => Promise.reject(new Error("db")))).rejects.toThrow("db");
    expect(await c.get("v", load)).toBe(4);
  });

  it("sums reservations per user and releases each once (G7)", () => {
    const r = new Reservations();
    const a1 = r.add("a", 100.4);
    const a2 = r.add("a", 50);
    r.add("b", 7);
    expect([r.reserved("a"), r.reserved("b"), r.reserved("c")]).toEqual([150, 7, 0]);
    a1();
    a1();
    expect(r.reserved("a")).toBe(50);
    a2();
    expect(r.reserved("a")).toBe(0);
    expect(r.reserved("b")).toBe(7);
  });

  it("totals every user's reservations for the global caps", () => {
    const r = new Reservations();
    const a = r.add("a", 100);
    r.add("b", 7);
    expect(r.total()).toBe(107);
    a();
    a();
    expect(r.total()).toBe(7);
  });

  it("loads a user's state again when one of their requests finished during the wait", async () => {
    const clock = new ManualClock();
    let loads = 0;
    let finishLoad!: () => void;
    const runtime = {
      userState: vi.fn(async () => {
        const n = ++loads;
        if (n === 1) await new Promise<void>((r) => (finishLoad = r));
        return { spent: n } as unknown as UserInferenceState;
      }),
    };
    const cache = new UserStateCache(runtime, clock, 30_000);
    const settings = {} as InferenceSnapshot["settings"];
    const pending = cache.getCurrent("u", settings);
    // A request of the user records its usage while the first load is still running.
    cache.invalidate("u");
    finishLoad();
    expect(await pending).toEqual({ spent: 2 });
    expect(runtime.userState).toHaveBeenCalledTimes(2);
    // Nothing finished meanwhile: the cached state is current.
    expect(await cache.getCurrent("u", settings)).toEqual({ spent: 2 });
    expect(runtime.userState).toHaveBeenCalledTimes(2);
  });

  it("expires cooldowns on the clock", () => {
    const clock = new ManualClock();
    const c = new Cooldowns(clock);
    c.set("k", 30_000);
    c.set("k", 1_000); // a shorter cooldown never shortens an existing one
    clock.advance(29_999);
    expect(c.active("k")).toBe(true);
    clock.advance(1);
    expect(c.active("k")).toBe(false);
  });

  it("batches key touches and re-queues them when the write fails", async () => {
    const clock = new ManualClock();
    const runtime = { touchKeys: vi.fn(async () => {}) };
    const t = new KeyTouches(runtime, clock, silentLogger);
    await t.flush();
    expect(runtime.touchKeys).not.toHaveBeenCalled();
    t.add("a");
    t.add("b");
    t.add("a");
    runtime.touchKeys.mockRejectedValueOnce(new Error("db down"));
    await t.flush();
    await t.flush();
    expect(runtime.touchKeys).toHaveBeenLastCalledWith(["a", "b"], clock.now());
    expect(runtime.touchKeys).toHaveBeenCalledTimes(2);
  });
});

describe("UsageSpool", () => {
  const row = (requestId: string, costMicros = 10) =>
    ({ requestId, userId: "u", costMicros }) as unknown as RecordUsageInput;
  /** A Postgres error as drizzle wraps it: the SQLSTATE is on `cause`. */
  const pgError = (code: string) =>
    Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("pg"), { code }) });

  function setup(fail: (id: string) => unknown) {
    const clock = new ManualClock();
    const written: string[] = [];
    const errors: unknown[] = [];
    const logger = { ...silentLogger, error: (o: unknown) => errors.push(o) } as Logger;
    const spool = new UsageSpool(
      async (r) => {
        const err = fail(r.requestId!);
        if (err) throw err;
        written.push(r.requestId!);
      },
      clock,
      logger,
      100,
      5_000,
    );
    return { clock, written, errors, spool };
  }

  it("classifies Postgres errors by SQLSTATE class", () => {
    expect(sqlState(pgError("23503"))).toBe("23503");
    expect(isPermanentWriteError(pgError("23503"))).toBe(true);
    expect(isPermanentWriteError(pgError("22003"))).toBe(true);
    expect(isPermanentWriteError(pgError("40001"))).toBe(false);
    expect(isPermanentWriteError(pgError("57P01"))).toBe(false);
    expect(isPermanentWriteError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(
      false,
    );
    expect(isPermanentWriteError(new Error("timeout"))).toBe(false);
  });

  it("drops a row that can never be written and writes the rows after it", async () => {
    const { written, errors, spool } = setup((id) => (id === "a" ? pgError("23503") : null));
    spool.add(row("a", 7));
    spool.add(row("b"));
    await spool.flush();
    expect(written).toEqual(["b"]);
    expect(spool.size).toBe(0);
    expect(spool.pendingMicros("u")).toBe(0);
    expect(errors).toHaveLength(1);
  });

  it("moves past a row that failed for now and retries it after a growing backoff", async () => {
    let down = true;
    const { clock, written, spool } = setup((id) =>
      id === "a" && down ? new Error("timeout") : null,
    );
    spool.add(row("a"));
    spool.add(row("b"));
    await spool.flush();
    expect(written).toEqual(["b"]);
    expect(spool.pending.map((r) => r.requestId)).toEqual(["a"]);
    // Not due before its 5 s backoff; then 10 s after a second failure.
    await spool.flush();
    clock.advance(5_000);
    await spool.flush();
    clock.advance(9_999);
    await spool.flush();
    expect(written).toEqual(["b"]);
    down = false;
    await spool.flush();
    expect(written).toEqual(["b"]);
    clock.advance(1);
    await spool.flush();
    expect(written).toEqual(["b", "a"]);
    expect(spool.size).toBe(0);
  });

  it("tries every row on a forced flush and stops once its signal aborts", async () => {
    const { written, spool } = setup((id) => (id === "a" ? new Error("timeout") : null));
    spool.add(row("a"));
    await spool.flush();
    const stop = new AbortController();
    stop.abort();
    spool.add(row("b"));
    await spool.flush({ force: true, signal: stop.signal });
    expect(written).toEqual([]);
    await spool.flush({ force: true });
    expect(written).toEqual(["b"]);
    expect(spool.size).toBe(1);
  });
});

describe("weighted provider choice", () => {
  it("is deterministic per session and follows the weights", () => {
    const routes = [
      { id: "a", weight: 1 },
      { id: "b", weight: 3 },
    ];
    expect(routeSeed("s1", "m")).toBe(routeSeed("s1", "m"));
    expect(weightedPick(routes, 0).id).toBe("a");
    expect(weightedPick(routes, 1).id).toBe("b");
    expect(weightedPick(routes, 3).id).toBe("b");
    expect(weightedPick(routes, 4).id).toBe("a");
    const counts = { a: 0, b: 0 };
    for (let i = 0; i < 4000; i++) {
      counts[weightedPick(routes, routeSeed(`session-${i}`, "m")).id as "a" | "b"]++;
    }
    expect(counts.b / counts.a).toBeGreaterThan(2.5);
    expect(counts.b / counts.a).toBeLessThan(3.5);
  });
});
