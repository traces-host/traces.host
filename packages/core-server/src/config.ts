import { z } from "zod";
import { DEFAULT_LIMITS, type Limits } from "./limits.js";
import { createSecretBox, type SecretBox } from "./util/secret-box.js";

/** Settings services need at runtime (subset of AppConfig, easy to build in tests). */
export interface ServiceConfig {
  /** Public origin, e.g. https://traces.host (used in dataset cards and links). */
  appUrl: string;
  limits: Limits;
  /** Optional token for api.github.com (raises the 60 req/h anonymous limit). */
  githubToken?: string | null;
  /**
   * Seals provider API keys and manual redaction strings at rest (SECRETS_ENCRYPTION_KEY).
   * Null: features that need it fail with a clear error instead of storing plaintext.
   */
  secretBox?: SecretBox | null;
}

export function serviceConfig(
  overrides: Partial<Omit<ServiceConfig, "limits">> & { limits?: Partial<Limits> } = {},
): ServiceConfig {
  return {
    appUrl: overrides.appUrl ?? "http://localhost:3000",
    githubToken: overrides.githubToken ?? null,
    secretBox: overrides.secretBox ?? null,
    limits: { ...DEFAULT_LIMITS, ...overrides.limits },
  };
}

const bool = z
  .enum(["true", "false", "1", "0", "yes", "no"])
  .transform((v) => v === "true" || v === "1" || v === "yes");

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_URL: z.url().default("http://localhost:3000"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  // Railway bucket (S3-compatible). Variable names match Railway's bucket service.
  BUCKET: z.string().min(1),
  ACCESS_KEY_ID: z.string().min(1),
  SECRET_ACCESS_KEY: z.string().min(1),
  REGION: z.string().default("auto"),
  ENDPOINT: z.url().optional(),
  S3_FORCE_PATH_STYLE: bool.default(false),
  /** Sign x-amz-checksum-sha256 into upload URLs so the bucket verifies the body. Disable if the bucket rejects it. */
  S3_PRESIGN_CHECKSUM: bool.default(true),
  GITHUB_TOKEN: z.string().optional(),
  /** 32 bytes, base64 (openssl rand -base64 32). Required for inference admin and manual-redaction replay. */
  SECRETS_ENCRYPTION_KEY: z.string().optional(),
  /** Overrides limits.maxSyncParseBytes (bytes of canonical JSON). */
  MAX_SYNC_PARSE_BYTES: z.coerce.number().int().positive().optional(),
  /** Overrides limits.maxDecompressedBytes (decompressed upload cap, bytes). */
  MAX_DECOMPRESSED_BYTES: z.coerce.number().int().positive().optional(),
  // Worker
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  /** trace.process jobs at once. Default: WORKER_CONCURRENCY. */
  WORKER_PROCESS_CONCURRENCY: z.coerce.number().int().min(1).max(32).optional(),
  /** export.build jobs at once. Default: half of WORKER_CONCURRENCY, at least 1. */
  WORKER_EXPORT_CONCURRENCY: z.coerce.number().int().min(1).max(32).optional(),
});

export interface AppConfig {
  databaseUrl: string;
  logLevel: string;
  s3: {
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
    endpoint?: string;
    forcePathStyle: boolean;
    presignChecksum: boolean;
  };
  /** WORKER_CONCURRENCY: the base the per-queue defaults below derive from. */
  workerConcurrency: number;
  /**
   * Jobs each worker replica runs at once for the memory-heavy queues
   * (docs/plans/BETA_READINESS_PLAN.md §C5). Every other queue runs a fixed number.
   */
  worker: { processConcurrency: number; exportConcurrency: number };
  service: ServiceConfig;
}

/** Parses and validates process env. Throws a readable error listing every bad variable. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const r = EnvSchema.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  const e = r.data;
  return {
    databaseUrl: e.DATABASE_URL,
    logLevel: e.LOG_LEVEL,
    s3: {
      bucket: e.BUCKET,
      accessKeyId: e.ACCESS_KEY_ID,
      secretAccessKey: e.SECRET_ACCESS_KEY,
      region: e.REGION,
      endpoint: e.ENDPOINT,
      forcePathStyle: e.S3_FORCE_PATH_STYLE,
      presignChecksum: e.S3_PRESIGN_CHECKSUM,
    },
    workerConcurrency: e.WORKER_CONCURRENCY,
    worker: {
      processConcurrency: e.WORKER_PROCESS_CONCURRENCY ?? e.WORKER_CONCURRENCY,
      exportConcurrency:
        e.WORKER_EXPORT_CONCURRENCY ?? Math.max(1, Math.floor(e.WORKER_CONCURRENCY / 2)),
    },
    service: serviceConfig({
      appUrl: e.APP_URL.replace(/\/$/, ""),
      githubToken: e.GITHUB_TOKEN ?? null,
      secretBox: e.SECRETS_ENCRYPTION_KEY ? createSecretBox(e.SECRETS_ENCRYPTION_KEY) : null,
      limits: {
        ...(e.MAX_SYNC_PARSE_BYTES === undefined
          ? {}
          : { maxSyncParseBytes: e.MAX_SYNC_PARSE_BYTES }),
        ...(e.MAX_DECOMPRESSED_BYTES === undefined
          ? {}
          : { maxDecompressedBytes: e.MAX_DECOMPRESSED_BYTES }),
      },
    }),
  };
}
