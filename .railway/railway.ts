// Railway infrastructure for traces.host: one file for every environment (staging, production).
//
//   railway config plan --environment staging    # preview, changes nothing
//   railway config apply --environment staging   # create/update to match this file
//
// This file owns the whole environment: a resource left out of it is deleted on apply.
// Secrets and per-environment values are preserve()d — set them once with
// `railway variable set` and they stay on Railway, out of source. See docs/DEPLOY.md.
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

/** Packages both app services build from; a change here redeploys both. */
const SHARED_WATCH = [
  "/packages/api-contract/**",
  "/packages/core-server/**",
  "/packages/format/**",
  "/packages/pricing/**",
  "/packages/redact/**",
  "/package.json",
  "/pnpm-lock.yaml",
  "/pnpm-workspace.yaml",
  "/railpack.json",
];

export default defineRailway(() => {
  const db = postgres("Postgres");
  const storage = bucket("Bucket", { region: "iad" });
  // Privacy-filter model cache (~900 MB), so it is downloaded once rather than on every deploy.
  // Size and region are pinned to what Railway provisioned (US East, where the services run):
  // leaving them unset makes every plan propose resetting them, which Railway marks destructive.
  const models = volume("worker-models", { sizeMB: 5000, region: "us-east4-eqdc4a" });

  // Variables both services read (packages/core-server/src/config.ts).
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
  };

  const web = service("web", {
    source: github(REPO, { branch: "main" }),
    build: {
      buildCommand: "pnpm --filter @traces-host/web build",
      watchPatterns: ["/apps/web/**", "/docs/**", ...SHARED_WATCH],
    },
    // Drizzle migrations. If they fail, the deploy stops and the previous version keeps serving.
    preDeploy: "node packages/core-server/scripts/migrate.ts",
    start: "node apps/web/scripts/start-standalone.mjs",
    healthcheck: "/api/health",
    healthcheckTimeout: 120,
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
      MIN_CLI_VERSION: "0.1.0",
      MIN_REDACTOR_VERSION: "0.1.0",
      ADMIN_GITHUB_IDS: preserve(),
      TRUSTED_PROXY_HOPS: "1",
    },
  });

  const worker = service("worker", {
    source: github(REPO, { branch: "main" }),
    build: {
      buildCommand: "pnpm --filter @traces-host/worker build",
      watchPatterns: ["/apps/worker/**", "/packages/redact-ner/**", ...SHARED_WATCH],
    },
    start: "node apps/worker/dist/index.js",
    // On SIGTERM the worker stops taking jobs and gives active ones 60 s before SIGKILL.
    deploy: { drainingSeconds: 75 },
    volumeMounts: { "/data": models },
    env: {
      ...common,
      NER_ENABLED: "true",
      NER_CACHE_DIR: "/data/models",
      WORKER_CONCURRENCY: "2",
    },
  });

  return project("traces.host", {
    resources: [db, storage, models, web, worker],
  });
});
