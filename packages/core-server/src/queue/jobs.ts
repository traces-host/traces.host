/** Background job names and payloads (consumed by apps/worker). */
export const JOB_NAMES = {
  traceProcess: "trace.process",
  exportBuild: "export.build",
  reputationRecompute: "reputation.recompute",
  hotRefresh: "ranking.hot-refresh",
  cleanup: "cleanup",
  githubRefresh: "github.refresh",
} as const;

export type JobName = (typeof JOB_NAMES)[keyof typeof JOB_NAMES];

export interface JobPayloads {
  "trace.process": { uploadId: string };
  "export.build": { exportId: string };
  /** reweight: re-derive vote weights from current voter reputation before rebuilding. */
  "reputation.recompute": { reweight?: boolean };
  "ranking.hot-refresh": Record<string, never>;
  cleanup: Record<string, never>;
  "github.refresh": { userId: string };
}

export interface SendJobOptions {
  /** Deduplicate: only one queued job per key. */
  singletonKey?: string;
  /** Delay in seconds, or an absolute time. */
  startAfter?: number | Date;
  priority?: number;
}

/** Retry policy per job (also used by the pg-boss queue definitions). */
export const JOB_POLICIES: Record<
  JobName,
  { retryLimit: number; retryDelay: number; expireInSeconds: number }
> = {
  "trace.process": { retryLimit: 2, retryDelay: 30, expireInSeconds: 15 * 60 },
  "export.build": { retryLimit: 2, retryDelay: 60, expireInSeconds: 60 * 60 },
  "reputation.recompute": { retryLimit: 1, retryDelay: 300, expireInSeconds: 60 * 60 },
  "ranking.hot-refresh": { retryLimit: 0, retryDelay: 0, expireInSeconds: 10 * 60 },
  cleanup: { retryLimit: 1, retryDelay: 300, expireInSeconds: 30 * 60 },
  "github.refresh": { retryLimit: 3, retryDelay: 60, expireInSeconds: 60 },
};

export interface JobQueue {
  send<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    opts?: SendJobOptions,
  ): Promise<string | null>;
}
