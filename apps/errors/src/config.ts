/**
 * Tracker configuration (docs/plans/BETA_READINESS_PLAN.md I3). Ingest and `/healthz` need only
 * the database; sign-in needs the OAuth and session variables, and without them the UI answers
 * 503 naming what is missing, so the service deploys (and collects errors) before they are set.
 */

export interface IngestKey {
  service: string;
  key: string;
}

export interface SignInConfig {
  /** Public origin of this tracker (redirect URI and alert links). */
  publicUrl: string;
  /** Public origin of traces.host, the OAuth server. */
  tracesUrl: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  sessionTtlMs: number;
}

export interface ErrorsConfig {
  /** Configured ingest keys; the key decides the service. */
  ingestKeys: IngestKey[];
  /** Request body cap for `POST /api/ingest`, in bytes. */
  ingestMaxBytes: number;
  /** Per-key token bucket: burst size and refill per minute, in events. */
  ingestBurst: number;
  ingestRatePerMin: number;
  /** Discord/Slack-style incoming webhook. Null → no alerts. */
  alertWebhookUrl: string | null;
  /** Alerts per service per hour; more are skipped and summarised. Null → no cap (owner value). */
  alertMaxPerServicePerHour: number | null;
  /** Services that never alert; their issues still open (owner value). */
  alertMutedServices: string[];
  /** Events older than this are deleted. Null → keep everything (owner value). */
  eventRetentionDays: number | null;
  /** Public origin for links in alerts, when known. */
  publicUrl: string | null;
  /** Null with `signInProblems` listing why. */
  signIn: SignInConfig | null;
  signInProblems: string[];
}

export interface ErrorsEnv {
  databaseUrl: string;
  port: number;
  logLevel: string;
  config: ErrorsConfig;
}

/** Technical guards, not business values: they protect the tracker's own database. */
export const DEFAULT_INGEST_MAX_BYTES = 256 * 1024;
export const DEFAULT_INGEST_BURST = 300;
export const DEFAULT_INGEST_RATE_PER_MIN = 60;

const LOG_LEVELS = new Set(["fatal", "error", "warn", "info", "debug", "trace", "silent"]);
const SERVICE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MIN_SECRET_BYTES = 32;

function origin(raw: string | undefined, name: string, problems: string[]): string | null {
  const v = raw?.trim();
  // `https://${{svc.RAILWAY_PUBLIC_DOMAIN}}` before the domain exists: treat as unset.
  if (!v || /^https?:\/\/$/.test(v)) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("not http(s)");
    if (!u.hostname) throw new Error("no host");
    return u.origin;
  } catch {
    problems.push(`${name}: must be an http(s) URL`);
    return null;
  }
}

function positiveInt(
  raw: string | undefined,
  name: string,
  problems: string[],
  max = 1_000_000_000,
): number | null {
  const v = raw?.trim();
  if (!v) return null;
  if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > max) {
    problems.push(`${name}: must be a whole number between 1 and ${max}`);
    return null;
  }
  return Number(v);
}

/** `service:key,service:key`. */
export function parseIngestKeys(raw: string | undefined, problems: string[]): IngestKey[] {
  const out: IngestKey[] = [];
  const services = new Set<string>();
  const keys = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const i = entry.indexOf(":");
    const service = i === -1 ? "" : entry.slice(0, i).trim();
    const key = i === -1 ? "" : entry.slice(i + 1).trim();
    if (!SERVICE_NAME.test(service)) {
      problems.push("ERRORS_INGEST_KEYS: each entry is service:key, service in [a-z0-9-]");
      continue;
    }
    if (new TextEncoder().encode(key).length < MIN_SECRET_BYTES) {
      problems.push(`ERRORS_INGEST_KEYS: the key for ${service} needs ${MIN_SECRET_BYTES}+ bytes`);
      continue;
    }
    if (services.has(service) || keys.has(key)) {
      problems.push(`ERRORS_INGEST_KEYS: ${service} or its key is listed twice`);
      continue;
    }
    services.add(service);
    keys.add(key);
    out.push({ service, key });
  }
  return out;
}

/** `service,service`: names as in ERRORS_INGEST_KEYS. */
export function parseServiceList(
  raw: string | undefined,
  name: string,
  problems: string[],
): string[] {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const service = part.trim();
    if (!service) continue;
    if (!SERVICE_NAME.test(service)) {
      problems.push(`${name}: each entry is a service name in [a-z0-9-]`);
      continue;
    }
    out.add(service);
  }
  return [...out];
}

/** Parses process env. Throws one readable error listing every malformed variable. */
export function loadErrorsEnv(env: Record<string, string | undefined> = process.env): ErrorsEnv {
  const problems: string[] = [];
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) problems.push("DATABASE_URL: required");

  const portRaw = env.PORT?.trim() || "8080";
  const port = Number(portRaw);
  if (!/^\d+$/.test(portRaw) || port < 1 || port > 65_535) {
    problems.push("PORT: must be an integer between 1 and 65535");
  }
  const logLevel = env.LOG_LEVEL?.trim() || "info";
  if (!LOG_LEVELS.has(logLevel)) problems.push(`LOG_LEVEL: must be one of ${[...LOG_LEVELS]}`);

  const config = errorsConfig(env, problems);
  if (problems.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`,
    );
  }
  return { databaseUrl, port, logLevel, config };
}

/** The handler's configuration from env; malformed values are appended to `problems`. */
export function errorsConfig(
  env: Record<string, string | undefined>,
  problems: string[] = [],
): ErrorsConfig {
  const ingestKeys = parseIngestKeys(env.ERRORS_INGEST_KEYS, problems);
  const ingestMaxBytes =
    positiveInt(env.ERRORS_INGEST_MAX_BYTES, "ERRORS_INGEST_MAX_BYTES", problems, 16 << 20) ??
    DEFAULT_INGEST_MAX_BYTES;
  const ingestBurst =
    positiveInt(env.ERRORS_INGEST_BURST, "ERRORS_INGEST_BURST", problems) ?? DEFAULT_INGEST_BURST;
  const ingestRatePerMin =
    positiveInt(env.ERRORS_INGEST_RATE_PER_MIN, "ERRORS_INGEST_RATE_PER_MIN", problems) ??
    DEFAULT_INGEST_RATE_PER_MIN;
  const eventRetentionDays = positiveInt(
    env.ERRORS_EVENT_RETENTION_DAYS,
    "ERRORS_EVENT_RETENTION_DAYS",
    problems,
    36_500,
  );
  const alertMaxPerServicePerHour = positiveInt(
    env.ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR,
    "ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR",
    problems,
    1_000_000,
  );
  const alertMutedServices = parseServiceList(
    env.ERRORS_ALERT_MUTED_SERVICES,
    "ERRORS_ALERT_MUTED_SERVICES",
    problems,
  );
  let alertWebhookUrl: string | null = env.ERRORS_ALERT_WEBHOOK_URL?.trim() || null;
  if (alertWebhookUrl) {
    try {
      if (new URL(alertWebhookUrl).protocol !== "https:") throw new Error();
    } catch {
      problems.push("ERRORS_ALERT_WEBHOOK_URL: must be an https URL");
      alertWebhookUrl = null;
    }
  }

  // Sign-in: every variable present and valid, or the UI stays closed.
  const missing: string[] = [];
  const publicUrl = origin(env.ERRORS_PUBLIC_URL, "ERRORS_PUBLIC_URL", problems);
  const tracesUrl = origin(env.TRACES_URL, "TRACES_URL", problems);
  const clientId = env.ERRORS_OAUTH_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.ERRORS_OAUTH_CLIENT_SECRET ?? "";
  const sessionSecret = env.ERRORS_SESSION_SECRET ?? "";
  const ttlHours = positiveInt(
    env.ERRORS_SESSION_TTL_HOURS,
    "ERRORS_SESSION_TTL_HOURS",
    problems,
    24 * 365,
  );
  if (!publicUrl) missing.push("ERRORS_PUBLIC_URL");
  if (!tracesUrl) missing.push("TRACES_URL");
  if (!clientId) missing.push("ERRORS_OAUTH_CLIENT_ID");
  if (new TextEncoder().encode(clientSecret).length < MIN_SECRET_BYTES) {
    missing.push(`ERRORS_OAUTH_CLIENT_SECRET (${MIN_SECRET_BYTES}+ bytes)`);
  }
  if (new TextEncoder().encode(sessionSecret).length < MIN_SECRET_BYTES) {
    missing.push(`ERRORS_SESSION_SECRET (${MIN_SECRET_BYTES}+ bytes)`);
  }
  if (ttlHours === null) missing.push("ERRORS_SESSION_TTL_HOURS");
  const signIn: SignInConfig | null =
    missing.length === 0 && publicUrl && tracesUrl && ttlHours !== null
      ? {
          publicUrl,
          tracesUrl,
          clientId,
          clientSecret,
          sessionSecret,
          sessionTtlMs: ttlHours * 3_600_000,
        }
      : null;

  return {
    ingestKeys,
    ingestMaxBytes,
    ingestBurst,
    ingestRatePerMin,
    alertWebhookUrl,
    alertMaxPerServicePerHour,
    alertMutedServices,
    eventRetentionDays,
    publicUrl,
    signIn,
    signInProblems: missing,
  };
}
