// Railway infrastructure for traces.host: one file for every environment (staging, production).
//
//   node scripts/railway-apply.mjs --environment staging --dry-run   # plan and guard only
//   node scripts/railway-apply.mjs --environment staging             # apply the pinned plan
//
// Apply only through scripts/railway-apply.mjs (AGENTS.md §9), never a bare
// `railway config apply`: it plans from a clean `origin/main`, refuses risky changes (a bucket,
// database or volume created or destroyed) unless each is named with `--allow`, and applies
// exactly the plan it checked.
//
// This file owns the whole environment: a resource left out of it is deleted on apply.
// Secrets and per-environment values are preserve()d — set them once with
// `railway variable set --stdin` and they stay on Railway, out of source. See docs/DEPLOY.md.
import {
  bucket,
  defineRailway,
  github,
  postgres,
  preserve,
  project,
  ref,
  service,
  volume,
} from "railway/iac";

const REPO = "traces-host/traces.host";

/** Deploy a `main` commit only after its GitHub checks (CI, which builds every service) pass. */
const SOURCE = { branch: "main", checkSuites: true };

/** Packages every app service builds from; a change here redeploys all of them. */
const SHARED_WATCH = [
  "/packages/agent-protocol/**",
  "/packages/api-contract/**",
  "/packages/core-server/**",
  "/packages/format/**",
  "/packages/pricing/**",
  "/packages/redact/**",
  "/package.json",
  "/pnpm-lock.yaml",
  "/pnpm-workspace.yaml",
  "/railpack.json",
  "/tsconfig.base.json",
];

/**
 * Oldest Traces Code agent web (token mint) and the gateway accept; both must agree. Raise it
 * when an agent release changes the wire protocol or fixes something old clients must not do.
 * Prerelease tags are ignored (`meetsMinimumVersion`): `0.3.0-beta.1` meets `0.3.0`.
 */
const MIN_AGENT_VERSION = "0.1.0";

/**
 * Error tracker (apps/errors, docs/plans/BETA_READINESS_PLAN.md I3). Web, the worker and the
 * gateway post to its ingest endpoint over Railway's private network (plain HTTP inside the
 * project); admins open it on its public domain and sign in through web's OAuth endpoints.
 */
const ERRORS_PORT = "8080";
/** The port must match ERRORS_PORT. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: Railway variable reference syntax, resolved by Railway.
const ERRORS_INGEST_URL = "http://${{errors.RAILWAY_PRIVATE_DOMAIN}}:8080/api/ingest";
/** Not a secret: names the tracker's OAuth client on both sides. */
const ERRORS_OAUTH_CLIENT_ID = "traces-errors";

/**
 * Long-running services restart whenever they exit, with no retry cap (Railway's default,
 * ON_FAILURE with 10 retries, gives up for good after a bad hour).
 */
const RESTART = "ALWAYS";

/**
 * When the backup service starts a run (ops/backup, docs/RUNBOOK.md): a five-field cron
 * expression in UTC. Owner value (2026-12-02): daily at 09:00 UTC.
 */
export const BACKUP_CRON_SCHEDULE = "0 9 * * *";

/**
 * Backup retention (owner values, 2026-12-02; ops/backup/run.sh has the same defaults). Daily
 * dumps are kept `keepDaily` days, Sunday dumps `keepWeekly` weeks, and blobs the mirror saw
 * deleted `deletedDays` days. The Privacy page states the last two (BACKUP_DUMP_RETENTION,
 * BACKUP_DELETED_FILES_RETENTION); scripts/check-railway.ts fails when they disagree.
 */
export const BACKUP_RETENTION = { keepDaily: "7", keepWeekly: "4", deletedDays: "30" } as const;

/**
 * The backup volume. 5000 MB is the most a volume can have on Railway's Hobby plan, which
 * production is on; run.sh skips the blob mirror (and alerts) before it would pass 90%.
 */
export const BACKUP_VOLUME = "backup-volume";
export const BACKUP_VOLUME_SIZE_MB = 5000;
/**
 * The region Railway placed the volume in when it was created (the services' region). Declared so
 * a plan never resets it to null, which Railway treats as a destructive change to the volume.
 */
export const BACKUP_VOLUME_REGION = "us-east4-eqdc4a";
export const BACKUP_MOUNT_PATH = "/backups";

/** What the backup service copies. */
export interface BackupSources {
  /** The app's database (`Postgres`). */
  db: ReturnType<typeof postgres>;
  /** The error tracker's database (`errors-postgres`). */
  errorsDb: ReturnType<typeof postgres>;
  /** The app bucket. */
  storage: ReturnType<typeof bucket>;
}

/**
 * Backup service (ops/backup, docs/RUNBOOK.md): a long-running container whose crond dumps both
 * Postgres databases (each checked by a test restore) and mirrors the bucket onto its own volume
 * on `schedule`, and keeps running so the owner can `railway ssh --service backup` to restore.
 * Exported for scripts/check-railway.ts.
 */
export function backupService({ db, errorsDb, storage }: BackupSources, schedule: string) {
  return service("backup", {
    source: github(REPO, SOURCE),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "ops/backup/Dockerfile",
      watchPatterns: ["/ops/backup/**"],
    },
    // No healthcheck: Railway only probes one while a deploy goes live, so a "backups are
    // stale" check would block deploying the fix for broken backups. Failed runs alert instead.
    // One replica: two would run every backup twice into the same volume.
    deploy: { restartPolicyType: RESTART },
    replicas: 1,
    volumeMounts: {
      [BACKUP_MOUNT_PATH]: volume(BACKUP_VOLUME, {
        sizeMB: BACKUP_VOLUME_SIZE_MB,
        region: BACKUP_VOLUME_REGION,
      }),
    },
    env: {
      BACKUP_CRON_SCHEDULE: schedule,
      BACKUP_KEEP_DAILY: BACKUP_RETENTION.keepDaily,
      BACKUP_KEEP_WEEKLY: BACKUP_RETENTION.keepWeekly,
      BACKUP_DELETED_RETENTION_DAYS: BACKUP_RETENTION.deletedDays,
      DATABASE_URL: ref(db, "DATABASE_URL"),
      // Error reports are backed up too, so the Privacy page's backup retention covers them
      // (AGENTS.md §8).
      ERRORS_DATABASE_URL: ref(errorsDb, "DATABASE_URL"),
      BUCKET: ref(storage, "BUCKET"),
      ACCESS_KEY_ID: ref(storage, "ACCESS_KEY_ID"),
      SECRET_ACCESS_KEY: ref(storage, "SECRET_ACCESS_KEY"),
      REGION: ref(storage, "REGION"),
      ENDPOINT: ref(storage, "ENDPOINT"),
      // Failed runs are reported to the error tracker as service `backup` once the owner adds a
      // `backup:<key>` entry to the tracker's ERRORS_INGEST_KEYS and sets this key to match.
      ERRORS_INGEST_URL,
      ERRORS_INGEST_KEY: preserve(),
      // Optional second copy outside Railway (S3-compatible, versioned or object-locked); unset
      // → skipped. Set them only after the Privacy page names the provider (docs/RUNBOOK.md).
      OFFSITE_BUCKET: preserve(),
      OFFSITE_ENDPOINT: preserve(),
      OFFSITE_ACCESS_KEY_ID: preserve(),
      OFFSITE_SECRET_ACCESS_KEY: preserve(),
      OFFSITE_REGION: preserve(),
      OFFSITE_PROVIDER: preserve(),
      OFFSITE_FORCE_PATH_STYLE: preserve(),
      // Owner values (docs/RUNBOOK.md): unset alert webhook → failures only reach the tracker
      // (if keyed) and the logs; unset heartbeat → nothing notices runs that stop; unset delete
      // limit → 5%. BACKUP_FORCE_SYNC is left out on purpose: it is a one-off override, set by
      // hand for one run and removed.
      BACKUP_ALERT_WEBHOOK_URL: preserve(),
      BACKUP_HEARTBEAT_URL: preserve(),
      BACKUP_MAX_DELETE_PERCENT: preserve(),
    },
  });
}

export default defineRailway(() => {
  const db = postgres("Postgres");
  // Not "Bucket": production's first bucket of that name was deleted on 2026-11-29 and purged on
  // 2026-12-01, and applies kept resolving the name to the dead bucket instead of creating one
  // (docs/DEPLOY.md, Troubleshooting).
  const storage = bucket("traces-blobs", { region: "iad" });

  // Variables web and the worker read (packages/core-server/src/config.ts).
  const common = {
    DATABASE_URL: db.env.DATABASE_URL,
    BUCKET: ref(storage, "BUCKET"),
    ACCESS_KEY_ID: ref(storage, "ACCESS_KEY_ID"),
    SECRET_ACCESS_KEY: ref(storage, "SECRET_ACCESS_KEY"),
    REGION: ref(storage, "REGION"),
    ENDPOINT: ref(storage, "ENDPOINT"),
    // Switch to the custom domain (https://traces.host) once it is attached in production.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway variable reference syntax, resolved by Railway.
    APP_URL: "https://${{web.RAILWAY_PUBLIC_DOMAIN}}",
    LOG_LEVEL: "info",
    GITHUB_TOKEN: preserve(),
    // Seals provider API keys and manual-redaction strings. The same value on every service
    // (web, worker, gateway): a mismatch makes sealed values unreadable.
    SECRETS_ENCRYPTION_KEY: preserve(),
  };

  const web = service("web", {
    source: github(REPO, SOURCE),
    build: {
      buildCommand: "pnpm --filter @traces-host/web build",
      watchPatterns: ["/apps/web/**", "/docs/**", ...SHARED_WATCH],
    },
    // Drizzle migrations. If they fail, the deploy stops and the previous version keeps serving.
    preDeploy: "node packages/core-server/scripts/migrate.ts",
    start: "node apps/web/scripts/start-standalone.mjs",
    healthcheck: "/api/health",
    healthcheckTimeout: 120,
    deploy: { restartPolicyType: RESTART },
    env: {
      ...common,
      // Per-environment Clerk instance (apps/web/.env.example).
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: preserve(),
      CLERK_SECRET_KEY: preserve(),
      CLERK_WEBHOOK_SIGNING_SECRET: preserve(),
      CLERK_FRONTEND_API: preserve(),
      CLERK_OAUTH_CLIENT_ID: preserve(),
      NEXT_PUBLIC_CLERK_SIGN_IN_URL: "/sign-in",
      NEXT_PUBLIC_CLERK_SIGN_UP_URL: "/sign-up",
      CLERK_DEVICE_GRANT: "false",
      // Raise only after npm's `latest` shows the version (AGENTS.md §5). 0.4.0 enforces the name
      // detector for publishing; redact@0.3.0 is the redactor it ships.
      MIN_CLI_VERSION: "0.4.0",
      MIN_REDACTOR_VERSION: "0.3.0",
      ADMIN_GITHUB_IDS: preserve(),
      TRUSTED_PROXY_HOPS: "1",
      // Inference gateway tokens (docs/plans/AGENT_PLAN.md §3). Same secret as the gateway's.
      AGENT_TOKEN_SECRET: preserve(),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway variable reference syntax, resolved by Railway.
      GATEWAY_URL: "https://${{gateway.RAILWAY_PUBLIC_DOMAIN}}",
      MIN_AGENT_VERSION,
      // Error tracker: server errors (web) and forwarded browser errors (web-client) use
      // separate ingest keys; the OAuth client lets admins sign in to the tracker.
      ERRORS_INGEST_URL,
      ERRORS_INGEST_KEY: preserve(),
      ERRORS_CLIENT_INGEST_KEY: preserve(),
      ERRORS_OAUTH_CLIENT_ID,
      ERRORS_OAUTH_CLIENT_SECRET: preserve(),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway variable reference syntax, resolved by Railway.
      ERRORS_OAUTH_REDIRECT_URI: "https://${{errors.RAILWAY_PUBLIC_DOMAIN}}/oauth/callback",
    },
  });

  const worker = service("worker", {
    source: github(REPO, SOURCE),
    build: {
      buildCommand: "pnpm --filter @traces-host/worker build",
      watchPatterns: ["/apps/worker/**", ...SHARED_WATCH],
    },
    start: "node apps/worker/dist/index.js",
    // 200 once consumers are polling and Postgres answers (apps/worker/src/health.ts). After
    // 5 minutes unhealthy the worker exits itself and the restart policy brings it back.
    healthcheck: "/healthz",
    healthcheckTimeout: 60,
    // On SIGTERM the worker stops taking jobs and gives active ones 60 s before SIGKILL.
    deploy: { drainingSeconds: 75, restartPolicyType: RESTART },
    // One process: schedules and concurrency are sized for a single worker.
    replicas: 1,
    env: {
      ...common,
      WORKER_CONCURRENCY: "2",
      ERRORS_INGEST_URL,
      ERRORS_INGEST_KEY: preserve(),
    },
  });

  // Agent-only inference gateway (apps/gateway). No bucket: it reads Postgres and calls
  // the upstream model providers.
  const gateway = service("gateway", {
    source: github(REPO, SOURCE),
    build: {
      buildCommand: "pnpm --filter @traces-host/gateway build",
      watchPatterns: ["/apps/gateway/**", ...SHARED_WATCH],
    },
    start: "node apps/gateway/dist/index.js",
    healthcheck: "/healthz",
    healthcheckTimeout: 60,
    // On SIGTERM the gateway stops accepting, gives in-flight streams 60 s, then writes their
    // usage and exits by 73 s, before SIGKILL (apps/gateway/src/index.ts).
    deploy: { drainingSeconds: 75, restartPolicyType: RESTART },
    // One process: the per-user in-flight cap is held in memory (apps/gateway/src/gateway.ts).
    replicas: 1,
    env: {
      DATABASE_URL: db.env.DATABASE_URL,
      LOG_LEVEL: "info",
      AGENT_TOKEN_SECRET: preserve(),
      SECRETS_ENCRYPTION_KEY: preserve(),
      MIN_AGENT_VERSION,
      ERRORS_INGEST_URL,
      ERRORS_INGEST_KEY: preserve(),
      // The owner's per-user request rate (unset: no limit; PRODUCTION_READINESS_PLAN.md G4).
      GATEWAY_USER_REQUESTS_PER_MINUTE: preserve(),
    },
  });

  // Error tracker (apps/errors) with its own Postgres: an error flood can't slow the app's
  // database, and an outage of that database is when the tracker matters most.
  const errorsDb = postgres("errors-postgres");
  const errors = service("errors", {
    source: github(REPO, SOURCE),
    build: {
      buildCommand: "pnpm --filter @traces-host/errors build",
      watchPatterns: ["/apps/errors/**", ...SHARED_WATCH],
    },
    // The tracker's own migrations (apps/errors/drizzle), into its own database.
    preDeploy: "node apps/errors/scripts/migrate.ts",
    start: "node apps/errors/dist/index.js",
    healthcheck: "/healthz",
    healthcheckTimeout: 60,
    // One replica: the per-key ingest token buckets are held in process memory.
    deploy: { restartPolicyType: RESTART },
    replicas: 1,
    env: {
      DATABASE_URL: errorsDb.env.DATABASE_URL,
      // Fixed so the other services' private ingest URL can name it.
      PORT: ERRORS_PORT,
      LOG_LEVEL: "info",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway variable reference syntax, resolved by Railway.
      ERRORS_PUBLIC_URL: "https://${{errors.RAILWAY_PUBLIC_DOMAIN}}",
      // Switch to https://traces.host with APP_URL once the custom domain is attached.
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Railway variable reference syntax, resolved by Railway.
      TRACES_URL: "https://${{web.RAILWAY_PUBLIC_DOMAIN}}",
      ERRORS_OAUTH_CLIENT_ID,
      // Same value as web's.
      ERRORS_OAUTH_CLIENT_SECRET: preserve(),
      ERRORS_SESSION_SECRET: preserve(),
      // `service:key,…` for web, web-client, worker, gateway and backup.
      ERRORS_INGEST_KEYS: preserve(),
      // Owner values: unset alert webhook → no alerts; unset retention → keep every event;
      // unset session lifetime → sign-in stays off (the UI says so).
      ERRORS_ALERT_WEBHOOK_URL: preserve(),
      ERRORS_EVENT_RETENTION_DAYS: preserve(),
      ERRORS_SESSION_TTL_HOURS: preserve(),
      // Owner value (2026-12-02): at most 20 alerts per service per hour, so a failure loop
      // can't flood the alert channel.
      ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR: "20",
    },
  });

  return project("traces.host", {
    resources: [
      db,
      storage,
      web,
      worker,
      gateway,
      errorsDb,
      errors,
      backupService({ db, errorsDb, storage }, BACKUP_CRON_SCHEDULE),
    ],
  });
});
