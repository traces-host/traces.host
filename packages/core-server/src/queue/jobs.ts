/** Background job names and payloads (consumed by apps/worker). */
export const JOB_NAMES = {
  traceProcess: "trace.process",
  exportBuild: "export.build",
  reputationRecompute: "reputation.recompute",
  hotRefresh: "ranking.hot-refresh",
  cleanup: "cleanup",
  githubRefresh: "github.refresh",
  pricingRecompute: "pricing.recompute",
  /** Bucket canary (docs/plans/BETA_READINESS_PLAN.md I3). */
  opsCanary: "ops.canary",
} as const;

export type JobName = (typeof JOB_NAMES)[keyof typeof JOB_NAMES];

export interface JobPayloads {
  /**
   * minRedactorVersion: the web's MIN_REDACTOR_VERSION when the upload was completed; the trace's
   * own `redaction.redactor_version` must meet it (absent on jobs queued before the check).
   */
  "trace.process": { uploadId: string; minRedactorVersion?: string };
  "export.build": { exportId: string };
  /** reweight: re-derive vote weights from current voter reputation before rebuilding. */
  "reputation.recompute": { reweight?: boolean };
  "ranking.hot-refresh": Record<string, never>;
  cleanup: Record<string, never>;
  "github.refresh": { userId: string };
  /** Re-estimates traces priced with an older PRICING_VERSION; continues after `afterId`. */
  "pricing.recompute": { afterId?: string | null };
  "ops.canary": Record<string, never>;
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
  "pricing.recompute": { retryLimit: 2, retryDelay: 300, expireInSeconds: 30 * 60 },
  // No retries: the next run is the retry, and every failure should alert.
  "ops.canary": { retryLimit: 0, retryDelay: 0, expireInSeconds: 5 * 60 },
};

export interface JobQueue {
  send<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    opts?: SendJobOptions,
  ): Promise<string | null>;
}
