import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sessionKey } from "@traces-host/agent-protocol";
import type { Trace } from "@traces-host/format";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError, DetachedError, UnauthorizedError } from "../src/errors.js";
import { type RedactedTrace, sourceHash } from "../src/redaction.js";
import { emptySession, STATE_FILE, SyncStateStore } from "../src/state.js";
import { SyncEngine } from "../src/sync.js";
import type { SessionBundle, SyncEvent } from "../src/types.js";
import { sha256Hex, silentLogger } from "../src/util.js";
import { deferred, FakeClock, makeSession, T0, tempDir } from "./helpers.js";

type UploadFn = (input: { sessionId: string; json: string }) => Promise<{ traceId: string }>;

interface Harness {
  engine: SyncEngine;
  clock: FakeClock;
  store: SyncStateStore;
  sessions: Map<string, SessionBundle>;
  events: SyncEvent[];
  uploads: Array<{ sessionId: string; json: string; at: number }>;
  redactions: number;
  apiKey: string | null;
  upload: UploadFn;
  blocked: boolean;
  flags: RedactedTrace["report"]["riskFlags"];
  /** Advances the clock, letting every fired sync finish. */
  advance(ms: number): Promise<void>;
  statePath: string;
}

let tmp: Awaited<ReturnType<typeof tempDir>>;
let stores: SyncStateStore[] = [];
beforeEach(async () => {
  tmp = await tempDir("agent-core-sync-");
  stores = [];
});
afterEach(async () => {
  // Let background state writes finish before removing the directory.
  for (const s of stores) await s.flush();
  await tmp.cleanup();
});

function harness(opts: { clock?: FakeClock; store?: SyncStateStore } = {}): Harness {
  const clock = opts.clock ?? new FakeClock();
  const statePath = join(tmp.dir, "state", STATE_FILE);
  const store = opts.store ?? SyncStateStore.load(statePath, silentLogger);
  stores.push(store);
  const h = {
    clock,
    store,
    statePath,
    sessions: new Map<string, SessionBundle>(),
    events: [] as SyncEvent[],
    uploads: [] as Harness["uploads"],
    redactions: 0,
    apiKey: "th_key_123" as string | null,
    blocked: false,
    flags: [] as Harness["flags"],
    upload: (async ({ sessionId }) => ({ traceId: `trc_${sessionId}` })) as UploadFn,
  } as Harness;
  h.engine = new SyncEngine({
    apiUrl: "https://traces.test/",
    store,
    loadSession: async (id) => h.sessions.get(id) ?? null,
    getApiKey: async () => h.apiKey,
    logger: silentLogger,
    clock,
    random: () => 0.5,
    yieldToEventLoop: async () => {},
    onStatus: (e) => h.events.push(e),
    redactor: {
      async redact(trace: Trace) {
        h.redactions++;
        const json = JSON.stringify(trace);
        return {
          trace,
          json,
          blocked: h.blocked,
          contentSha256: sha256Hex(json),
          sourceSha256: sourceHash(trace),
          report: {
            redactorVersion: "test",
            mode: "client",
            counts: {},
            riskFlags: h.flags,
            verification: { passed: !h.blocked, findings: [] },
            ner: { backend: null, bytesScanned: 0, skippedBytes: 0 },
          },
        };
      },
    },
    uploader: {
      upload: async (input) => {
        h.uploads.push({ ...input, at: clock.now() });
        return h.upload(input);
      },
    },
  });
  h.advance = (ms) => clock.advance(ms, () => h.engine.whenIdle());
  return h;
}

const states = (h: Harness, id = "ses_1") =>
  h.events.filter((e) => e.sessionId === id).map((e) => e.status.state);

describe("SyncEngine scheduling", () => {
  it("debounces turns for 2 s and uploads the latest session as a private draft", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["first"]));
    h.engine.turnEnded("ses_1");
    expect(h.engine.status("ses_1")).toMatchObject({
      state: "scheduled",
      nextAttemptAt: new Date(T0 + 2000).toISOString(),
    });

    await h.advance(1500);
    h.sessions.set("ses_1", makeSession("ses_1", ["first", "second"]));
    h.engine.turnEnded("ses_1"); // restarts the debounce
    await h.advance(1999);
    expect(h.uploads).toHaveLength(0);
    await h.advance(1);
    expect(h.uploads).toHaveLength(1);
    expect(h.uploads[0]?.json).toContain("second");

    const status = h.engine.status("ses_1")!;
    expect(status).toEqual({
      sessionId: "ses_1",
      state: "synced",
      traceId: "trc_ses_1",
      traceUrl: "https://traces.test/drafts/trc_ses_1",
      lastSyncedAt: new Date(T0 + 3500).toISOString(),
      lastError: null,
      nextAttemptAt: null,
      riskFlags: [],
    });
    expect(states(h)).toEqual(["scheduled", "scheduled", "syncing", "synced"]);
    expect(h.events[0]?.previous).toBeNull();
    expect(h.events.at(-1)?.previous).toBe("syncing");
  });

  it("coalesces turns that end during a sync into one more sync", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    const gate = deferred<void>();
    const reached = deferred<void>();
    h.upload = async ({ sessionId }) => {
      reached.resolve();
      await gate.promise;
      return { traceId: `trc_${sessionId}` };
    };
    h.engine.turnEnded("ses_1");
    await h.clock.advance(2000); // fires, but the upload is held
    await reached.promise;
    expect(h.engine.status("ses_1")?.state).toBe("syncing");

    for (const n of ["b", "c", "d"]) {
      h.sessions.set("ses_1", makeSession("ses_1", ["a", n]));
      h.engine.turnEnded("ses_1");
    }
    expect(h.engine.status("ses_1")?.state).toBe("syncing");
    expect(h.clock.pending()).toEqual([]);

    h.upload = async ({ sessionId }) => ({ traceId: `trc_${sessionId}` });
    gate.resolve();
    await h.engine.whenIdle();
    // One follow-up, held back by the 15 s minimum interval since the upload.
    expect(h.engine.status("ses_1")?.state).toBe("scheduled");
    expect(h.clock.pending()).toEqual([15_000]);
    await h.advance(15_000);
    expect(h.uploads).toHaveLength(2);
    expect(h.uploads[1]?.json).toContain('"d"');
    expect(h.engine.status("ses_1")?.state).toBe("synced");
  });

  it("keeps uploads of one session at least 15 s apart", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.engine.turnEnded("ses_1");
    await h.advance(2000);
    h.sessions.set("ses_1", makeSession("ses_1", ["a", "b"]));
    h.engine.turnEnded("ses_1");
    expect(h.engine.status("ses_1")?.nextAttemptAt).toBe(
      new Date(T0 + 2000 + 15_000).toISOString(),
    );
    await h.advance(15_000);
    expect(h.uploads.map((u) => u.at - T0)).toEqual([2000, 17_000]);
  });

  it("syncs different sessions independently", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.sessions.set("ses_2", makeSession("ses_2", ["b"]));
    h.engine.turnEnded("ses_1");
    h.engine.turnEnded("ses_2");
    await h.advance(2000);
    expect(h.uploads.map((u) => u.sessionId).sort()).toEqual(["ses_1", "ses_2"]);
    expect(h.engine.list().map((s) => s.state)).toEqual(["synced", "synced"]);
  });

  it("skips redaction and upload when the source is unchanged", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    await h.engine.syncNow("ses_1");
    expect(h.redactions).toBe(1);
    h.engine.turnEnded("ses_1");
    await h.advance(20_000);
    expect(h.redactions).toBe(1);
    expect(h.uploads).toHaveLength(1);
    expect(h.engine.status("ses_1")?.state).toBe("synced");
  });

  it("syncNow skips the debounce and the minimum interval", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.engine.turnEnded("ses_1");
    const first = await h.engine.syncNow("ses_1");
    expect(first.state).toBe("synced");
    expect(h.clock.pending()).toEqual([]);
    h.sessions.set("ses_1", makeSession("ses_1", ["a", "b"]));
    await h.engine.syncNow("ses_1");
    expect(h.uploads).toHaveLength(2);
    expect(h.uploads.map((u) => u.at)).toEqual([T0, T0]);
  });

  it("reports a session that no longer exists locally without uploading", async () => {
    const h = harness();
    const s = await h.engine.syncNow("ses_gone");
    expect(s.state).toBe("idle");
    expect(s.lastError).toMatch(/no longer exists/);
    expect(h.uploads).toHaveLength(0);
  });
});

describe("SyncEngine failures", () => {
  it("backs off 5 s → 10 s → 20 s on transient errors, then recovers", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    let fail = 3;
    h.upload = async ({ sessionId }) => {
      if (fail-- > 0) throw new ApiError(503, "internal", "unavailable", { retryable: true });
      return { traceId: `trc_${sessionId}` };
    };
    const s = await h.engine.syncNow("ses_1");
    expect(s.state).toBe("retrying");
    expect(s.lastError).toBe("unavailable");
    expect(s.nextAttemptAt).toBe(new Date(T0 + 5000).toISOString());
    await h.advance(5000);
    expect(h.engine.status("ses_1")?.nextAttemptAt).toBe(new Date(T0 + 15_000).toISOString());
    await h.advance(10_000);
    expect(h.engine.status("ses_1")?.nextAttemptAt).toBe(new Date(T0 + 35_000).toISOString());
    await h.advance(20_000);
    expect(h.engine.status("ses_1")).toMatchObject({ state: "synced", lastError: null });
    expect(h.uploads.map((u) => u.at - T0)).toEqual([0, 5000, 15_000, 35_000]);
    expect(h.store.get("ses_1")?.attempts).toBe(0);
  });

  it("a turn during backoff does not retry earlier than the backoff", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.upload = async () => {
      throw new ApiError(500, "internal", "boom", { retryable: true });
    };
    await h.engine.syncNow("ses_1");
    h.engine.turnEnded("ses_1");
    expect(h.engine.status("ses_1")).toMatchObject({
      state: "retrying",
      nextAttemptAt: new Date(T0 + 5000).toISOString(),
    });
  });

  it("honours Retry-After on 429", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.upload = async () => {
      throw new ApiError(429, "rate_limited", "slow down", {
        retryable: true,
        retryAfterMs: 42_000,
      });
    };
    const s = await h.engine.syncNow("ses_1");
    expect(s.nextAttemptAt).toBe(new Date(T0 + 42_000).toISOString());
    expect(h.clock.pending()).toEqual([42_000]);
  });

  it("does not upload a blocked trace and records its risk flags", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.blocked = true;
    h.flags = [{ code: "verification_failed", severity: "high", message: "a value survived" }];
    const s = await h.engine.syncNow("ses_1");
    expect(s.state).toBe("blocked");
    expect(s.riskFlags).toEqual(h.flags);
    expect(h.uploads).toHaveLength(0);
    expect(h.clock.pending()).toEqual([]);

    // The next turn tries again.
    h.blocked = false;
    h.flags = [];
    h.sessions.set("ses_1", makeSession("ses_1", ["a", "b"]));
    h.engine.turnEnded("ses_1");
    await h.advance(2000);
    expect(h.engine.status("ses_1")).toMatchObject({ state: "synced", riskFlags: [] });
  });

  it("detaches a session whose trace was removed and stops syncing it", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.upload = async () => {
      throw new DetachedError();
    };
    expect((await h.engine.syncNow("ses_1")).state).toBe("detached");
    h.engine.turnEnded("ses_1");
    expect(h.clock.pending()).toEqual([]);
    expect((await h.engine.syncNow("ses_1")).state).toBe("detached");
    expect(h.uploads).toHaveLength(1);
  });

  it("waits for the next turn after a permanent error", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.upload = async () => {
      throw new ApiError(400, "bad_request", "invalid trace");
    };
    const s = await h.engine.syncNow("ses_1");
    expect(s).toMatchObject({ state: "retrying", nextAttemptAt: null, lastError: "invalid trace" });
    expect(h.clock.pending()).toEqual([]);
    h.upload = async ({ sessionId }) => ({ traceId: `trc_${sessionId}` });
    h.engine.turnEnded("ses_1");
    expect(h.engine.status("ses_1")?.state).toBe("scheduled");
    await h.advance(2000);
    expect(h.engine.status("ses_1")?.state).toBe("synced");
  });

  it("pauses as signed_out without a key and resumes once one exists", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.sessions.set("ses_2", makeSession("ses_2", ["b"]));
    h.apiKey = null;
    expect((await h.engine.syncNow("ses_1")).state).toBe("signed_out");
    expect(h.redactions).toBe(0);

    h.apiKey = "th_key_123";
    await h.engine.syncNow("ses_2"); // finding a key re-queues signed-out sessions
    expect(h.engine.status("ses_1")?.state).toBe("scheduled");
    await h.advance(2000);
    expect(h.engine.status("ses_1")?.state).toBe("synced");
  });

  it("treats a rejected key as signed_out", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.upload = async () => {
      throw new UnauthorizedError("Invalid API key");
    };
    expect((await h.engine.syncNow("ses_1")).state).toBe("signed_out");
    expect(h.clock.pending()).toEqual([]);
    h.upload = async ({ sessionId }) => ({ traceId: `trc_${sessionId}` });
    h.engine.requeueSignedOut();
    await h.advance(2000);
    expect(h.engine.status("ses_1")?.state).toBe("synced");
  });
});

describe("SyncEngine persistence", () => {
  it("persists state atomically with owner-only permissions", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    await h.engine.syncNow("ses_1");
    await h.engine.dispose();
    const saved = JSON.parse(readFileSync(h.statePath, "utf8"));
    expect(saved.version).toBe(1);
    expect(saved.sessions.ses_1).toMatchObject({
      state: "synced",
      traceId: "trc_ses_1",
      sessionKey: await sessionKey("ses_1"),
    });
    expect(saved.sessions.ses_1.lastSourceSha256).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") {
      expect(statSync(h.statePath).mode & 0o777).toBe(0o600);
      expect(statSync(join(tmp.dir, "state")).mode & 0o777).toBe(0o700);
    }
  });

  it("resumes pending syncs after a restart and remembers what was uploaded", async () => {
    const first = harness();
    first.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    first.sessions.set("ses_2", makeSession("ses_2", ["b"]));
    await first.engine.syncNow("ses_1");
    first.upload = async () => {
      throw new ApiError(503, "internal", "unavailable", { retryable: true });
    };
    await first.engine.syncNow("ses_2"); // retrying, due at T0 + 5 s
    first.sessions.set("ses_1", makeSession("ses_1", ["a", "b"]));
    first.engine.turnEnded("ses_1"); // scheduled, not yet run
    await first.engine.dispose();

    // "Restart" 1 s later with a fresh store and engine.
    const clock = new FakeClock();
    clock.t = T0 + 1000;
    const store = SyncStateStore.load(first.statePath, silentLogger);
    const h = harness({ clock, store });
    h.sessions = first.sessions;
    expect(h.engine.status("ses_1")?.state).toBe("scheduled");
    h.engine.resume();
    expect(h.engine.status("ses_2")).toMatchObject({
      state: "retrying",
      nextAttemptAt: new Date(T0 + 5000).toISOString(),
    });
    // ses_1 keeps the due time persisted before the restart (15 s after its last upload).
    expect(h.engine.status("ses_1")?.nextAttemptAt).toBe(new Date(T0 + 15_000).toISOString());

    await h.advance(4000);
    expect(h.uploads.map((u) => u.sessionId)).toEqual(["ses_2"]);
    await h.advance(10_000);
    expect(h.uploads.map((u) => u.sessionId)).toEqual(["ses_2", "ses_1"]);
    expect(h.engine.list().every((s) => s.state === "synced")).toBe(true);

    // An unchanged session after restart is skipped using the persisted source hash.
    const before = h.redactions;
    await h.engine.syncNow("ses_1");
    expect(h.redactions).toBe(before);
  });

  it("does not requeue synced, blocked or detached sessions on resume", async () => {
    const h = harness();
    for (const [id, state] of [
      ["s_synced", "synced"],
      ["s_blocked", "blocked"],
      ["s_detached", "detached"],
      ["s_idle", "idle"],
    ] as const)
      h.store.set(id, { ...emptySession(), state });
    h.engine.resume();
    expect(h.clock.pending()).toEqual([]);
    expect(h.events).toHaveLength(0);
  });

  it("stops scheduling after dispose", async () => {
    const h = harness();
    h.sessions.set("ses_1", makeSession("ses_1", ["a"]));
    h.engine.turnEnded("ses_1");
    await h.engine.dispose();
    expect(h.clock.pending()).toEqual([]);
    h.engine.turnEnded("ses_1");
    await h.advance(60_000);
    expect(h.uploads).toHaveLength(0);
  });
});
