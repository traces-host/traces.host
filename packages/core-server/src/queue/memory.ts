import type { JobName, JobPayloads, JobQueue, SendJobOptions } from "./jobs.js";

export interface MemoryJob<N extends JobName = JobName> {
  id: string;
  name: N;
  data: JobPayloads[N];
  opts: SendJobOptions;
}

export type JobHandlers = { [N in JobName]?: (data: JobPayloads[N]) => Promise<unknown> };

/** In-memory queue for tests: records jobs; `drain()` runs them with the given handlers. */
export class MemoryJobQueue implements JobQueue {
  readonly jobs: MemoryJob[] = [];
  #seq = 0;

  async send<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    opts: SendJobOptions = {},
  ): Promise<string | null> {
    if (
      opts.singletonKey &&
      this.jobs.some((j) => j.name === name && j.opts.singletonKey === opts.singletonKey)
    ) {
      return null;
    }
    const id = `job_${++this.#seq}`;
    this.jobs.push({ id, name, data, opts } as MemoryJob);
    return id;
  }

  /** Removes and returns queued jobs (optionally only one name). */
  take<N extends JobName>(name?: N): MemoryJob<N>[] {
    const out: MemoryJob<N>[] = [];
    for (let i = 0; i < this.jobs.length; ) {
      const j = this.jobs[i]!;
      if (!name || j.name === name) {
        out.push(j as MemoryJob<N>);
        this.jobs.splice(i, 1);
      } else i++;
    }
    return out;
  }

  /** Runs queued jobs (including ones enqueued while draining) until the queue is empty. */
  async drain(handlers: JobHandlers): Promise<number> {
    let n = 0;
    while (this.jobs.length > 0) {
      const job = this.jobs.shift()!;
      const h = handlers[job.name] as ((d: unknown) => Promise<unknown>) | undefined;
      if (h) {
        await h(job.data);
        n++;
      }
    }
    return n;
  }
}
