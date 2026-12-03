import type { AddressInfo } from "node:net";
import {
  createErrorReporter,
  createLogger,
  exitAfterFlush,
  type Logger,
} from "@traces-host/core-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWorkerHealth,
  type HealthOptions,
  parseHealthPort,
  type WorkerHealth,
} from "../src/health.js";

type Wip = { name: string; state: string; lastFetchedOn: number | null };

function setup(overrides: Partial<HealthOptions> = {}) {
  let clock = 1_000_000;
  const wip: Wip[] = [
    { name: "trace.process", state: "active", lastFetchedOn: clock },
    { name: "cleanup", state: "active", lastFetchedOn: clock - 30_000 },
  ];
  const logger = { info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), error: vi.fn() };
  const exit = vi.fn();
  const ping = vi.fn(async () => [{ "?column?": 1 }]);
  const health = createWorkerHealth({
    boss: { getWipData: () => wip },
    ping,
    logger: logger as unknown as Logger,
    now: () => clock,
    exit,
    pingTimeoutMs: 50,
    ...overrides,
  });
  return {
    health,
    wip,
    logger,
    exit,
    ping,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const open: WorkerHealth[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

describe("worker health", () => {
  it("is unhealthy until started, healthy once consumers fetch and the database answers", async () => {
    const { health } = setup();
    await health.tick();
    expect(health.status()).toEqual({ ok: false, reasons: ["starting"] });
    health.markStarted();
    expect(health.status()).toEqual({ ok: true, reasons: [] });
  });

  it("needs a database answer within the timeout", async () => {
    const { health, ping } = setup();
    health.markStarted();
    ping.mockRejectedValueOnce(new Error("connection refused"));
    await health.tick();
    expect(health.status()).toEqual({
      ok: false,
      reasons: ["database: connection refused"],
    });

    // A ping that hangs fails after pingTimeoutMs, and the next round doesn't stack another.
    let release: () => void = () => {};
    ping.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve([]))) as never,
    );
    await health.tick();
    expect(health.status().reasons).toEqual(["database: no answer in 50 ms"]);
    await health.tick();
    expect(health.status().reasons).toEqual(["database: previous ping still pending"]);
    expect(ping).toHaveBeenCalledTimes(2);
    release();
    await new Promise((r) => setTimeout(r, 0));
    await health.tick();
    expect(health.status().ok).toBe(true);
  });

  it("needs every consumer active and a fetch in the last 60 s", async () => {
    const { health, wip, advance } = setup();
    health.markStarted();
    await health.tick();

    advance(59_999);
    expect(health.status().ok).toBe(true);
    advance(1);
    expect(health.status()).toEqual({ ok: false, reasons: ["last fetch 60000 ms ago"] });

    wip[0]!.lastFetchedOn = 1_060_000;
    wip[1]!.state = "stopping";
    expect(health.status()).toEqual({
      ok: false,
      reasons: ["consumers not active: cleanup:stopping"],
    });

    wip.splice(0);
    expect(health.status()).toEqual({ ok: false, reasons: ["no consumers registered"] });
  });

  it("treats consumers that never fetched as unhealthy", async () => {
    const { health, wip } = setup();
    health.markStarted();
    await health.tick();
    for (const w of wip) w.lastFetchedOn = null;
    expect(health.status()).toEqual({ ok: false, reasons: ["no fetch yet"] });
  });

  it("exits after staying unhealthy past the limit, and recovers before it", async () => {
    const { health, wip, exit, logger, advance } = setup({ unhealthyExitMs: 300_000 });
    health.markStarted();
    await health.tick();
    expect(health.status().ok).toBe(true);

    wip[0]!.state = "stopping";
    await health.tick();
    advance(200_000);
    wip[1]!.lastFetchedOn = 1_200_000;
    await health.tick();
    expect(logger.warn).toHaveBeenCalled();

    // Recovery resets the clock.
    wip[0]!.state = "active";
    await health.tick();
    expect(logger.info).toHaveBeenCalledWith("worker healthy again");
    wip[0]!.state = "stopping";
    await health.tick();
    advance(300_000);
    await health.tick();
    expect(exit).not.toHaveBeenCalled();

    advance(1);
    await health.tick();
    expect(logger.fatal).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    await health.tick();
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("posts the watchdog's fatal report before exiting when given exitAfterFlush", async () => {
    const order: string[] = [];
    const reporter = createErrorReporter({
      url: "http://errors.internal/api/ingest",
      key: "k",
      // The default batching timer (2 s) would fire long after the exit; only the flush sends.
      flushIntervalMs: 60_000,
      fetch: (async (_u: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { events: { level: string }[] };
        order.push(`post:${body.events.map((e) => e.level).join(",")}`);
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    const fakeExit = vi.fn((code: number) => void order.push(`exit:${code}`));
    const logger = createLogger({
      destination: { write: () => {} },
      onError: reporter.captureLog,
    });
    const { health, advance } = setup({
      unhealthyExitMs: 300_000,
      logger,
      exit: exitAfterFlush(reporter, { exit: fakeExit }),
    });
    await health.tick();
    advance(300_001);
    await health.tick();
    await vi.waitFor(() => expect(fakeExit).toHaveBeenCalled());
    expect(order).toEqual(["post:fatal", "exit:1"]);
    await reporter.close();
  });

  it("exits when startup hangs past the limit", async () => {
    const { health, exit, advance } = setup({ unhealthyExitMs: 300_000 });
    await health.tick();
    advance(300_001);
    await health.tick();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("answers 503 and never exits once shutdown begins", async () => {
    const { health, exit, advance } = setup({ unhealthyExitMs: 1 });
    health.markStarted();
    health.markStopping();
    advance(10_000);
    await health.tick();
    expect(health.status()).toEqual({ ok: false, reasons: ["stopping"] });
    expect(exit).not.toHaveBeenCalled();
  });

  it("serves GET /healthz on :: and nothing else", async () => {
    const { health, wip } = setup();
    open.push(health);
    const server = await health.listen(0);
    const { port } = server.address() as AddressInfo;
    const url = (path: string) => `http://127.0.0.1:${port}${path}`;

    let res = await fetch(url("/healthz"));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, reasons: ["starting"] });

    health.markStarted();
    await health.tick();
    res = await fetch(url("/healthz?x=1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true });

    wip.splice(0);
    expect((await fetch(url("/healthz"))).status).toBe(503);
    expect((await fetch(url("/"))).status).toBe(404);
    expect((await fetch(url("/healthz"), { method: "POST" })).status).toBe(404);
  });
});

describe("parseHealthPort", () => {
  it("reads $PORT", () => {
    expect(parseHealthPort(undefined)).toBeUndefined();
    expect(parseHealthPort("")).toBeUndefined();
    expect(parseHealthPort("8080")).toBe(8080);
    expect(() => parseHealthPort("http")).toThrow("invalid PORT: http");
    expect(() => parseHealthPort("70000")).toThrow("invalid PORT");
  });
});
