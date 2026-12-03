import "server-only";
import {
  createDb,
  createServices,
  dbProfileOptions,
  defaultRedactDeps,
  type JobName,
  type JobPayloads,
  type JobQueue,
  loadConfig,
  type MintApiKey,
  PgBossJobQueue,
  S3BlobStore,
  type SendJobOptions,
  type Services,
  systemClock,
} from "@traces-host/core-server";
import { PgBoss } from "pg-boss";
import { webEnv } from "./env";
import { webLogger } from "./logger";

/**
 * pg-boss in send-only mode: the web service only enqueues jobs. The worker owns the pg-boss
 * schema (migrations, queue creation, maintenance, schedules), so nothing here supervises.
 */
class SendOnlyQueue implements JobQueue {
  #started: Promise<PgBossJobQueue> | null = null;
  constructor(
    private readonly connectionString: string,
    private readonly onError: (err: unknown) => void,
  ) {}

  #queue(): Promise<PgBossJobQueue> {
    this.#started ??= (async () => {
      const boss = new PgBoss({
        connectionString: this.connectionString,
        max: 2,
        schedule: false,
        supervise: false,
        migrate: false,
        createSchema: false,
        application_name: "traces-host-web",
      });
      // An EventEmitter "error" without a listener would crash the process.
      boss.on("error", this.onError);
      await boss.start();
      return new PgBossJobQueue(boss);
    })().catch((err) => {
      this.#started = null; // retry on the next send
      throw err;
    });
    return this.#started;
  }

  async send<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    opts?: SendJobOptions,
  ): Promise<string | null> {
    return (await this.#queue()).send(name, data, opts);
  }
}

/**
 * Clerk user API key minting for the fallback device flow (core-server stays Clerk-free). Keys
 * expire after DEVICE_API_KEY_TTL_DAYS; keys minted before that setting existed don't.
 */
export const clerkMintApiKey: MintApiKey = async ({ user, name, description }) => {
  const { clerkClient } = await import("@clerk/nextjs/server");
  const client = await clerkClient();
  const key = await client.apiKeys.create({
    name,
    subject: user.clerkUserId,
    description,
    createdBy: user.clerkUserId,
    secondsUntilExpiration: webEnv().DEVICE_API_KEY_TTL_DAYS * 86_400,
  });
  if (!key.secret) throw new Error("Clerk did not return the API key secret");
  return { id: key.id, secret: key.secret };
};

let instance: Promise<Services> | null = null;
let override: Services | null = null;

async function build(): Promise<Services> {
  const config = loadConfig(process.env);
  // LOG_LEVEL, as config.logLevel; one logger for the process (it reports error lines).
  const logger = webLogger();
  const { db } = createDb(config.databaseUrl, {
    ...dbProfileOptions("web"),
    max: Number.parseInt(process.env.DB_POOL_MAX ?? "10", 10) || 10,
  });
  // Shorter bucket timeouts than the worker's: these calls are inside requests
  // (docs/plans/BETA_READINESS_PLAN.md §C13).
  const blobs = new S3BlobStore({ ...config.s3, timeoutProfile: "web" });
  const queue = new SendOnlyQueue(config.databaseUrl, (err) =>
    logger.error({ err }, "pg-boss error"),
  );
  // Web only needs manual redaction (applyManualRedactions); automatic redaction runs in the CLI.
  const redact = await defaultRedactDeps();
  return createServices(
    { db, blobs, queue, clock: systemClock, config: config.service, redact, logger },
    { mintApiKey: clerkMintApiKey },
  );
}

/** Lazily built, process-wide services (one DB pool, one S3 client, one queue). */
export function getServices(): Promise<Services> {
  if (override) return Promise.resolve(override);
  instance ??= build().catch((err) => {
    instance = null;
    throw err;
  });
  return instance;
}

/** Tests inject a PGlite-backed context (core-server/testing). Pass null to reset. */
export function setServicesForTesting(services: Services | null): void {
  override = services;
}
