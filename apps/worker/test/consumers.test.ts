import { createLogger, JOB_NAMES, type JobRunner, silentLogger } from "@traces-host/core-server";
import { describe, expect, it, vi } from "vitest";
import {
  type BossLike,
  concurrencyFor,
  registerConsumers,
  SCHEDULES,
  totalConcurrency,
  workerPoolSize,
} from "../src/consumers.js";

function fakeBoss() {
  const handlers = new Map<
    string,
    (jobs: { id: string; data: unknown; retryCount: number }[]) => Promise<unknown>
  >();
  const schedules: { name: string; cron: string }[] = [];
  const localConcurrency = new Map<string, number | undefined>();
  const boss: BossLike = {
    async work(name, opts, handler) {
      handlers.set(name, handler as never);
      localConcurrency.set(name, opts.localConcurrency);
      return name;
    },
    async schedule(name, cron) {
      schedules.push({ name, cron });
    },
  };
  return { boss, handlers, schedules, localConcurrency };
}

/** WORKER_CONCURRENCY=2 without overrides (today's production values). */
const TODAY = { process: 2, export: 1 };

describe("worker consumers", () => {
  it("registers every job and the schedules, passing finalAttempt from retry counts", async () => {
    const calls: { name: string; data: unknown; finalAttempt: boolean }[] = [];
    const runner = Object.fromEntries(
      Object.values(JOB_NAMES).map((n) => [
        n,
        vi.fn(async (data: unknown, r: { finalAttempt: boolean }) => {
          calls.push({ name: n, data, finalAttempt: r.finalAttempt });
          return { ok: true };
        }),
      ]),
    ) as unknown as JobRunner;
    const { boss, handlers, schedules } = fakeBoss();
    await registerConsumers(boss, runner, { concurrency: TODAY, logger: silentLogger });

    expect([...handlers.keys()].sort()).toEqual(Object.values(JOB_NAMES).sort());
    expect(schedules).toEqual(SCHEDULES.map((s) => ({ name: s.name, cron: s.cron })));
    expect(schedules.find((s) => s.name === "ranking.hot-refresh")?.cron).toBe("*/15 * * * *");
    expect(schedules.find((s) => s.name === "pricing.recompute")?.cron).toBe("0 4 * * *");

    await handlers.get("trace.process")!([{ id: "1", data: { uploadId: "up_x" }, retryCount: 0 }]);
    await handlers.get("trace.process")!([{ id: "1", data: { uploadId: "up_x" }, retryCount: 2 }]);
    expect(calls.map((c) => c.finalAttempt)).toEqual([false, true]);
  });

  it("rethrows handler errors so pg-boss retries", async () => {
    const runner = Object.fromEntries(
      Object.values(JOB_NAMES).map((n) => [
        n,
        async () => {
          throw new Error("boom");
        },
      ]),
    ) as unknown as JobRunner;
    const { boss, handlers } = fakeBoss();
    await registerConsumers(boss, runner, {
      concurrency: { process: 1, export: 1 },
      logger: silentLogger,
    });
    await expect(handlers.get("cleanup")!([{ id: "1", data: {}, retryCount: 0 }])).rejects.toThrow(
      "boom",
    );
  });
});

describe("failure logging (docs/plans/BETA_READINESS_PLAN.md I3)", () => {
  function failingRunner() {
    return Object.fromEntries(
      Object.values(JOB_NAMES).map((n) => [
        n,
        async () => {
          throw new Error(`${n} broke`);
        },
      ]),
    ) as unknown as JobRunner;
  }

  it("reports only final failures (error), and a failing canary as fatal", async () => {
    const reported: { level: string; job: unknown; msg?: string }[] = [];
    const lines: string[] = [];
    const logger = createLogger({
      destination: { write: (l: string) => void lines.push(l) },
      onError: (e) => reported.push({ level: e.level, job: e.fields.job, msg: e.msg }),
    });
    const { boss, handlers } = fakeBoss();
    await registerConsumers(boss, failingRunner(), {
      concurrency: { process: 1, export: 1 },
      logger,
    });

    // trace.process retries twice: the first two failures are warnings.
    const run = (name: string, retryCount: number) =>
      handlers.get(name)!([{ id: "1", data: {}, retryCount }]).catch(() => {});
    await run("trace.process", 0);
    await run("trace.process", 1);
    expect(reported).toEqual([]);
    await run("trace.process", 2);
    await run("ops.canary", 0);
    expect(reported).toEqual([
      { level: "error", job: "trace.process", msg: "job failed" },
      { level: "fatal", job: "ops.canary", msg: "bucket canary failed" },
    ]);
    expect(lines).toHaveLength(4);
  });

  it("schedules the bucket canary every 10 minutes", () => {
    expect(SCHEDULES).toContainEqual({ name: "ops.canary", cron: "*/10 * * * *", data: {} });
  });
});

describe("concurrency and the DB pool (docs/plans/BETA_READINESS_PLAN.md §C5, §C14)", () => {
  it("runs processing and exports at the configured concurrency, the rest fixed", async () => {
    const { boss, localConcurrency } = fakeBoss();
    const runner = Object.fromEntries(
      Object.values(JOB_NAMES).map((n) => [n, async () => null]),
    ) as unknown as JobRunner;
    await registerConsumers(boss, runner, {
      concurrency: { process: 1, export: 3 },
      logger: silentLogger,
    });
    expect(Object.fromEntries(localConcurrency)).toEqual({
      "trace.process": 1,
      "export.build": 3,
      "github.refresh": 2,
      "reputation.recompute": 1,
      "ranking.hot-refresh": 1,
      cleanup: 1,
      "pricing.recompute": 1,
      "ops.canary": 1,
    });
  });

  it("sums every queue's handlers and sizes the pool above them", () => {
    const sum = Object.values(JOB_NAMES).reduce((n, name) => n + concurrencyFor(name, TODAY), 0);
    expect(totalConcurrency(TODAY)).toBe(sum);
    // 2 processing + 1 export + 2 github.refresh + 5 single-handler queues.
    expect(totalConcurrency(TODAY)).toBe(10);
    expect(workerPoolSize(TODAY)).toBe(12);
    // Every handler can hold a connection at once, with room to spare.
    expect(workerPoolSize(TODAY)).toBeGreaterThan(totalConcurrency(TODAY));
    expect(workerPoolSize({ process: 1, export: 1 })).toBe(11);
    expect(workerPoolSize({ process: 4, export: 4 })).toBe(17);
  });
});
