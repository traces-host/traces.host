import { PgBoss, type SendOptions } from "pg-boss";
import {
  JOB_NAMES,
  JOB_POLICIES,
  type JobName,
  type JobPayloads,
  type JobQueue,
  type SendJobOptions,
} from "./jobs.js";

/** JobQueue backed by pg-boss (jobs live in the same Postgres, schema `pgboss`). */
export class PgBossJobQueue implements JobQueue {
  constructor(readonly boss: PgBoss) {}

  static create(
    connectionString: string,
    opts: { max?: number; schedule?: boolean } = {},
  ): PgBossJobQueue {
    const boss = new PgBoss({
      connectionString,
      max: opts.max ?? 4,
      schedule: opts.schedule ?? false,
      application_name: "traces-host",
    });
    return new PgBossJobQueue(boss);
  }

  /** Creates every queue with its retry policy (pg-boss requires queues to exist before send/work). */
  async ensureQueues(): Promise<void> {
    const existing = new Set((await this.boss.getQueues()).map((q) => q.name));
    for (const name of Object.values(JOB_NAMES)) {
      const policy = JOB_POLICIES[name];
      if (existing.has(name)) await this.boss.updateQueue(name, policy);
      else await this.boss.createQueue(name, policy);
    }
  }

  async send<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    opts: SendJobOptions = {},
  ): Promise<string | null> {
    return this.boss.send(name, data as object, toSendOptions(opts));
  }
}

/**
 * Maps our options to pg-boss's, leaving out unset ones. pg-boss rejects keys that are present
 * but undefined (`'priority' in options` with an undefined value fails "priority must be an
 * integer"), so `{ priority: opts.priority }` breaks every send that doesn't set a priority.
 */
export function toSendOptions(opts: SendJobOptions): SendOptions {
  const out: SendOptions = {};
  if (opts.singletonKey !== undefined) out.singletonKey = opts.singletonKey;
  if (opts.startAfter !== undefined) out.startAfter = opts.startAfter;
  if (opts.priority !== undefined) out.priority = opts.priority;
  return out;
}
