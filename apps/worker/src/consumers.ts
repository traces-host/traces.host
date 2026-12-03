import {
  JOB_NAMES,
  JOB_POLICIES,
  type JobName,
  type JobPayloads,
  type JobRunner,
  type Logger,
} from "@traces-host/core-server";

/** The subset of PgBoss the worker uses (keeps the wiring testable without Postgres). */
export interface BossLike {
  work<T>(
    name: string,
    options: { localConcurrency?: number; batchSize?: number; pollingIntervalSeconds?: number },
    handler: (jobs: { id: string; data: T; retryCount: number }[]) => Promise<unknown>,
  ): Promise<string>;
  schedule(
    name: string,
    cron: string,
    data?: object | null,
    options?: { tz?: string; key?: string },
  ): Promise<void>;
}

/** Recurring jobs (UTC cron). */
export const SCHEDULES: { name: JobName; cron: string; data: object }[] = [
  { name: JOB_NAMES.reputationRecompute, cron: "0 3 * * *", data: { reweight: true } },
  { name: JOB_NAMES.cleanup, cron: "0 * * * *", data: {} },
  { name: JOB_NAMES.hotRefresh, cron: "*/15 * * * *", data: {} },
  // Re-estimates traces priced with an older price list (a no-op query when none are stale).
  { name: JOB_NAMES.pricingRecompute, cron: "0 4 * * *", data: {} },
  // Bucket canary (docs/plans/BETA_READINESS_PLAN.md I3).
  { name: JOB_NAMES.opsCanary, cron: "*/10 * * * *", data: {} },
];

/**
 * Jobs one replica runs at once on the memory-heavy queues (docs/plans/BETA_READINESS_PLAN.md
 * §C5): each large trace can hold over 1 GB while it is processed or exported.
 */
export interface WorkerConcurrency {
  process: number;
  export: number;
}

/** Per-queue local concurrency: processing and exports are configured; the rest are fixed. */
export function concurrencyFor(name: JobName, base: WorkerConcurrency): number {
  switch (name) {
    case "trace.process":
      return base.process;
    case "export.build":
      return base.export;
    case "github.refresh":
      return 2;
    default:
      return 1;
  }
}

/**
 * Handlers one replica can run at once across every queue. The worker's DB pool is sized from
 * it, so a handler never waits for a connection (docs/plans/BETA_READINESS_PLAN.md §C14).
 */
export function totalConcurrency(base: WorkerConcurrency): number {
  return Object.values(JOB_NAMES).reduce((sum, name) => sum + concurrencyFor(name, base), 0);
}

/** Query pool size for the worker: every handler at once, plus headroom for the startup tasks. */
export function workerPoolSize(base: WorkerConcurrency): number {
  return totalConcurrency(base) + 2;
}

export async function registerConsumers(
  boss: BossLike,
  runner: JobRunner,
  opts: { concurrency: WorkerConcurrency; logger: Logger },
): Promise<void> {
  for (const name of Object.values(JOB_NAMES)) {
    const policy = JOB_POLICIES[name];
    await boss.work<JobPayloads[typeof name]>(
      name,
      {
        localConcurrency: concurrencyFor(name, opts.concurrency),
        batchSize: 1,
        pollingIntervalSeconds: 2,
      },
      async (jobs) => {
        for (const job of jobs) {
          const started = Date.now();
          const finalAttempt = job.retryCount >= policy.retryLimit;
          try {
            const result = await (
              runner[name] as (d: unknown, r: { finalAttempt: boolean }) => Promise<unknown>
            )(job.data, { finalAttempt });
            opts.logger.info(
              { job: name, id: job.id, ms: Date.now() - started, result: summarize(result) },
              "job done",
            );
          } catch (err) {
            const fields = { err, job: name, id: job.id, retryCount: job.retryCount };
            // error and fatal lines are reported to the error tracker, so only the final
            // attempt logs at error; a failing canary means the bucket may be gone.
            if (!finalAttempt) opts.logger.warn(fields, "job failed, will retry");
            else if (name === JOB_NAMES.opsCanary)
              opts.logger.fatal(fields, "bucket canary failed");
            else opts.logger.error(fields, "job failed");
            throw err; // pg-boss retries per queue policy
          }
        }
      },
    );
  }
  for (const s of SCHEDULES) await boss.schedule(s.name, s.cron, s.data, { tz: "UTC" });
}

function summarize(result: unknown): unknown {
  if (result === null || typeof result !== "object") return result;
  // Avoid logging whole rows (they can contain user content).
  const r = result as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(r)
      .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      .slice(0, 8),
  );
}
