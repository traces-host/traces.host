import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createErrorReporter,
  EXIT_FLUSH_TIMEOUT_MS,
  exitAfterFlush,
  flushWithin,
  installProcessErrorHandlers,
} from "../src/errors/index.js";
import { createLogger } from "../src/logger.js";

const SECRET = "draft-secret-ghp_0123456789abcdefghijklmnopqrstuvwx";

afterEach(() => {
  vi.useRealTimers();
});

/** Records the order of reporter and exit calls; `flush` resolves when told to. */
function harness(opts: { flushHangs?: boolean } = {}) {
  const order: string[] = [];
  const lines: Record<string, unknown>[] = [];
  const reported: unknown[] = [];
  const reporter = {
    flush: vi.fn(async () => {
      order.push("flush:start");
      if (opts.flushHangs) await new Promise(() => {});
      order.push("flush:done");
    }),
  };
  const exit = vi.fn((code: number) => void order.push(`exit:${code}`));
  const logger = createLogger({
    destination: { write: (line: string) => void lines.push(JSON.parse(line)) },
    onError: (entry) => {
      order.push(`report:${entry.level}`);
      reported.push(entry.err);
    },
  });
  return { order, lines, reported, reporter, exit, logger };
}

function queryError(): Error {
  return Object.assign(new Error(`Failed query: select $1\nparams: ${SECRET}`), {
    params: [SECRET],
  });
}

describe("flushWithin", () => {
  it("waits for the flush, or gives up after the timeout", async () => {
    const done = harness();
    await flushWithin(done.reporter, 1_000);
    expect(done.order).toEqual(["flush:start", "flush:done"]);

    vi.useFakeTimers();
    const hung = harness({ flushHangs: true });
    let settled = false;
    const p = flushWithin(hung.reporter, 1_000).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(settled).toBe(true);
  });

  it("never rejects", async () => {
    await expect(
      flushWithin({ flush: () => Promise.reject(new Error("x")) }, 10),
    ).resolves.toBeUndefined();
    await expect(
      flushWithin(
        {
          flush: () => {
            throw new Error("sync");
          },
        },
        10,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("exitAfterFlush", () => {
  it("flushes, then exits once with the first code", async () => {
    const h = harness();
    const exit = exitAfterFlush(h.reporter, { exit: h.exit });
    await Promise.all([exit(1), exit(2)]);
    expect(h.order).toEqual(["flush:start", "flush:done", "exit:1"]);
    expect(h.exit).toHaveBeenCalledTimes(1);
  });

  it("exits after the timeout when the flush hangs", async () => {
    vi.useFakeTimers();
    const h = harness({ flushHangs: true });
    const p = exitAfterFlush(h.reporter, { exit: h.exit, flushTimeoutMs: 500 })(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(h.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(h.exit).toHaveBeenCalledWith(1);
    expect(EXIT_FLUSH_TIMEOUT_MS).toBe(5_000);
  });

  it("delivers a report queued just before the exit", async () => {
    const posts: string[] = [];
    const reporter = createErrorReporter({
      url: "http://errors.internal/api/ingest",
      key: "k",
      fetch: (async (_u: unknown, init?: RequestInit) => {
        posts.push(String(init?.body));
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    const exit = vi.fn();
    reporter.capture(new Error("watchdog"), { level: "fatal" });
    await exitAfterFlush(reporter, { exit })(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("watchdog");
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("installProcessErrorHandlers", () => {
  it("logs an uncaught exception scrubbed at fatal, reports it, flushes, then exits 1", async () => {
    const h = harness();
    const target = new EventEmitter();
    const handlers = installProcessErrorHandlers({
      logger: h.logger,
      reporter: h.reporter,
      exit: h.exit,
      target,
    });
    expect(target.listenerCount("uncaughtException")).toBe(1);
    expect(target.listenerCount("unhandledRejection")).toBe(1);

    await handlers.onUncaughtException(queryError());
    expect(h.order).toEqual(["report:fatal", "flush:start", "flush:done", "exit:1"]);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toMatchObject({ level: 60, msg: "uncaught exception: exiting" });
    expect(JSON.stringify(h.lines)).not.toContain(SECRET);
  });

  it("treats an unhandled rejection like Node's default: fatal, report, exit 1", async () => {
    const h = harness();
    const target = new EventEmitter();
    installProcessErrorHandlers({ logger: h.logger, reporter: h.reporter, exit: h.exit, target });
    target.emit("unhandledRejection", "plain reason");
    await vi.waitFor(() => expect(h.exit).toHaveBeenCalledWith(1));
    expect(h.order).toEqual(["report:fatal", "flush:start", "flush:done", "exit:1"]);
    expect(h.lines[0]).toMatchObject({
      msg: "unhandled promise rejection: exiting",
      err: "plain reason",
    });
  });

  it("logs a second failure during the flush but exits once", async () => {
    vi.useFakeTimers();
    const h = harness({ flushHangs: true });
    const target = new EventEmitter();
    installProcessErrorHandlers({
      logger: h.logger,
      reporter: h.reporter,
      exit: h.exit,
      target,
      flushTimeoutMs: 100,
    });
    target.emit("uncaughtException", new Error("first"));
    target.emit("unhandledRejection", new Error("second"));
    await vi.advanceTimersByTimeAsync(100);
    expect(h.lines).toHaveLength(2);
    expect(h.reporter.flush).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledWith(1);
  });
});
