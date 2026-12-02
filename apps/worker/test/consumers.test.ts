import { createLogger, JOB_NAMES, type JobRunner, silentLogger } from "@traces-host/core-server";
import { describe, expect, it, vi } from "vitest";
import { type BossLike, registerConsumers, SCHEDULES } from "../src/consumers.js";

function fakeBoss() {
  const handlers = new Map<
    string,
    (jobs: { id: string; data: unknown; retryCount: number }[]) => Promise<unknown>
  >();
  const schedules: { name: string; cron: string }[] = [];
  const boss: BossLike = {
    async work(name, _opts, handler) {
      handlers.set(name, handler as never);
      return name;
    },
    async schedule(name, cron) {
      schedules.push({ name, cron });
    },
  };
  return { boss, handlers, schedules };
}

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
    await registerConsumers(boss, runner, { concurrency: 2, logger: silentLogger });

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
    await registerConsumers(boss, runner, { concurrency: 1, logger: silentLogger });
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
    await registerConsumers(boss, failingRunner(), { concurrency: 1, logger });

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
