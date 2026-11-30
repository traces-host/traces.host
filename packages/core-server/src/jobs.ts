import { JOB_NAMES, type JobName, type JobPayloads } from "./queue/jobs.js";
import type { Services } from "./services/index.js";

export interface JobRunContext {
  /** True on the last allowed attempt: permanent failure handling kicks in. */
  finalAttempt: boolean;
}

export type JobRunner = {
  [N in JobName]: (data: JobPayloads[N], run: JobRunContext) => Promise<unknown>;
};

/** Maps each job name to the service call that handles it (used by apps/worker and tests). */
export function createJobRunner(s: Services): JobRunner {
  return {
    "trace.process": (d, r) =>
      s.processing.processTrace(d.uploadId, { finalAttempt: r.finalAttempt }),
    "export.build": (d, r) => s.exports.buildExport(d.exportId, { finalAttempt: r.finalAttempt }),
    "reputation.recompute": (d) => s.ranking.recomputeAll({ reweight: d.reweight ?? true }),
    "ranking.hot-refresh": () => s.ranking.refreshHotScores(),
    cleanup: () => s.cleanup.run(),
    "github.refresh": (d) => s.users.refreshGithubAge(d.userId),
    "pricing.recompute": async (d) => {
      const r = await s.pricing.recomputeStale({ afterId: d.afterId ?? null });
      // One batch per job keeps each run short; the next batch is a fresh job.
      if (r.nextCursor)
        await s.ctx.queue.send(
          JOB_NAMES.pricingRecompute,
          { afterId: r.nextCursor },
          { singletonKey: `pricing:${r.nextCursor}` },
        );
      return r;
    },
    "quality.rescore": async (d) => {
      const r = await s.contentScore.rescoreStale({ afterId: d.afterId ?? null });
      if (r.nextCursor)
        await s.ctx.queue.send(
          JOB_NAMES.qualityRescore,
          { afterId: r.nextCursor },
          { singletonKey: `quality:${r.nextCursor}` },
        );
      return r;
    },
  };
}
