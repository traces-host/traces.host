/**
 * Gateway configuration. The handler takes a plain `GatewayConfig` (tests build one directly);
 * `loadGatewayEnv` reads process env for the Node entry point.
 *
 * core-server's `loadConfig` requires the bucket variables web and the worker need. The gateway
 * never touches the bucket, so it validates only its own variables here instead of loosening
 * that shared schema.
 */
import {
  isSemver,
  MAX_INFER_BODY_BYTES,
  MIN_TOKEN_SECRET_BYTES,
} from "@traces-host/agent-protocol";
import { createSecretBox, type SecretBox } from "@traces-host/core-server";

export interface GatewayConfig {
  /** AGENT_TOKEN_SECRET: verifies tokens and derives per-token signing secrets. */
  tokenSecret: string;
  /** Agents older than this get 426 `client_outdated`. */
  minAgentVersion: string;
  maxBodyBytes: number;
  /** Time allowed to receive a request body (PRODUCTION_READINESS_PLAN.md G4). */
  bodyTimeoutMs: number;
  /**
   * Inference requests one user may start per minute (a token bucket that refills evenly; the
   * burst is one minute's worth). Null means unlimited (G4; the owner sets it).
   */
  userRequestsPerMinute: number | null;
  /** How long a user's `/tc/1/usage` answer is cached (dropped when they record usage). */
  usageCacheTtlMs: number;
  /** How long a runtime snapshot (models, routes, providers, keys) is served before reloading. */
  snapshotTtlMs: number;
  /** How long a user's limit state is cached (also dropped after each of their requests). */
  userStateTtlMs: number;
  /** Time allowed until upstream response headers arrive. */
  upstreamHeadersTimeoutMs: number;
  /** Longest silence allowed between upstream body chunks. */
  upstreamIdleTimeoutMs: number;
  /** Upstream attempts per request, failovers included. */
  maxAttempts: number;
  affinityCacheSize: number;
  /** Minimum gap between `updated_at` touches of an unchanged pin. */
  affinityTouchIntervalMs: number;
  /** Batch interval for `last_used_at` key stamps. */
  keyTouchFlushMs: number;
  /** How often the global spend totals (hour and day) are re-read from the database. */
  globalSpendRefreshMs: number;
  /** Waits before each retry of a failed usage write (BETA_READINESS_PLAN.md G5). */
  usageRetryDelaysMs: readonly number[];
  /** Usage rows kept in memory after their retries failed; past this, new ones are lost. */
  usageSpoolMax: number;
  /** Above this many spooled rows the gateway refuses new requests (`inference_disabled`). */
  usageSpoolFailClosedAt: number;
  /** How often spooled usage rows are written again. */
  usageSpoolFlushMs: number;
}

export const DEFAULT_GATEWAY_CONFIG: Omit<GatewayConfig, "tokenSecret" | "minAgentVersion"> = {
  maxBodyBytes: MAX_INFER_BODY_BYTES,
  bodyTimeoutMs: 60_000,
  userRequestsPerMinute: null,
  usageCacheTtlMs: 15_000,
  snapshotTtlMs: 15_000,
  userStateTtlMs: 30_000,
  upstreamHeadersTimeoutMs: 120_000,
  upstreamIdleTimeoutMs: 5 * 60_000,
  maxAttempts: 4,
  affinityCacheSize: 50_000,
  affinityTouchIntervalMs: 10 * 60_000,
  keyTouchFlushMs: 60_000,
  globalSpendRefreshMs: 30_000,
  usageRetryDelaysMs: [500, 2_000, 8_000],
  usageSpoolMax: 10_000,
  usageSpoolFailClosedAt: 1_000,
  usageSpoolFlushMs: 5_000,
};

export function gatewayConfig(
  c: Pick<GatewayConfig, "tokenSecret"> & Partial<GatewayConfig>,
): GatewayConfig {
  return { ...DEFAULT_GATEWAY_CONFIG, minAgentVersion: "0.0.0", ...c };
}

export interface GatewayEnv {
  databaseUrl: string;
  port: number;
  logLevel: string;
  secretBox: SecretBox;
  gateway: GatewayConfig;
}

const LOG_LEVELS = new Set(["fatal", "error", "warn", "info", "debug", "trace", "silent"]);

/** Parses and validates process env. Throws one readable error listing every bad variable. */
export function loadGatewayEnv(env: Record<string, string | undefined> = process.env): GatewayEnv {
  const problems: string[] = [];
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) problems.push("DATABASE_URL: required");

  const tokenSecret = env.AGENT_TOKEN_SECRET ?? "";
  if (new TextEncoder().encode(tokenSecret).length < MIN_TOKEN_SECRET_BYTES) {
    problems.push(`AGENT_TOKEN_SECRET: required, at least ${MIN_TOKEN_SECRET_BYTES} bytes`);
  }

  let secretBox: SecretBox | null = null;
  if (!env.SECRETS_ENCRYPTION_KEY) {
    problems.push("SECRETS_ENCRYPTION_KEY: required (openssl rand -base64 32)");
  } else {
    try {
      secretBox = createSecretBox(env.SECRETS_ENCRYPTION_KEY);
    } catch (err) {
      problems.push(`SECRETS_ENCRYPTION_KEY: ${(err as Error).message}`);
    }
  }

  const minAgentVersion = env.MIN_AGENT_VERSION?.trim() || "0.0.0";
  if (!isSemver(minAgentVersion)) problems.push("MIN_AGENT_VERSION: must be a semver version");

  const portRaw = env.PORT?.trim() || "8080";
  const port = Number(portRaw);
  if (!/^\d+$/.test(portRaw) || port < 1 || port > 65_535) {
    problems.push("PORT: must be an integer between 1 and 65535");
  }

  // Unset keeps today's behaviour: no per-user request rate limit.
  const rateRaw = env.GATEWAY_USER_REQUESTS_PER_MINUTE?.trim() || "";
  const userRequestsPerMinute = rateRaw === "" ? null : Number(rateRaw);
  if (
    userRequestsPerMinute !== null &&
    (!/^\d+$/.test(rateRaw) || userRequestsPerMinute < 1 || userRequestsPerMinute > 100_000)
  ) {
    problems.push("GATEWAY_USER_REQUESTS_PER_MINUTE: must be an integer between 1 and 100000");
  }

  const logLevel = env.LOG_LEVEL?.trim() || "info";
  if (!LOG_LEVELS.has(logLevel)) {
    problems.push(`LOG_LEVEL: must be one of ${[...LOG_LEVELS].join(", ")}`);
  }

  if (problems.length > 0 || !secretBox) {
    throw new Error(
      `Invalid environment configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`,
    );
  }
  return {
    databaseUrl,
    port,
    logLevel,
    secretBox,
    gateway: gatewayConfig({ tokenSecret, minAgentVersion, userRequestsPerMinute }),
  };
}
