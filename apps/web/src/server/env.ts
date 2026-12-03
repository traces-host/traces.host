import "server-only";
import { isSemver, MIN_TOKEN_SECRET_BYTES } from "@traces-host/agent-protocol";
import { z } from "zod";
import { DEFAULT_APP_URL, isLocalHostname } from "./app-url";

const bool = z
  .enum(["true", "false", "1", "0", "yes", "no"])
  .transform((v) => v === "true" || v === "1" || v === "yes");

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v?.trim() ? v.trim() : undefined));

/**
 * Web-only settings. Database/bucket variables are validated by core-server's `loadConfig()`
 * when the service context is first built (so pages that never touch the DB don't need them).
 */
const semver = z
  .string()
  .trim()
  .default("0.0.0")
  .refine(isSemver, { message: "must be a semver version" });

/** An optional key that, when set, matches `pattern` (trimmed). */
const prefixedKey = (pattern: RegExp, expected: string) =>
  optionalString.refine((v) => v === undefined || pattern.test(v), {
    message: `must start with ${expected}`,
  });

const WebEnvFields = z.object({
  /** Public origin. Defaults to localhost off Railway; required and public on it (§I11). */
  APP_URL: z.url().optional(),
  /** Clerk Frontend API origin, e.g. https://clerk.traces.host (public; served to the CLI). */
  CLERK_FRONTEND_API: z.string().default(""),
  /** Public client id of the `traces-cli` Clerk OAuth application. */
  CLERK_OAUTH_CLIENT_ID: z.string().default(""),
  /**
   * Lifetime in days of the API key the fallback device flow mints at `traces login`. Owner-set;
   * the default matches the settings page's default expiry (docs/plans/BETA_READINESS_PLAN.md W5).
   */
  DEVICE_API_KEY_TTL_DAYS: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().positive().default(90),
  ),
  /** true → CLI uses Clerk's RFC 8628 device grant; false → the traces.host fallback flow. */
  CLERK_DEVICE_GRANT: bool.default(false),
  MIN_CLI_VERSION: semver,
  MIN_REDACTOR_VERSION: semver,
  /**
   * Traces Code builds below this get 426. The gateway applies the same minimum with the same
   * check (`meetsMinimumVersion`), so the two must hold the same value.
   */
  MIN_AGENT_VERSION: semver,
  /**
   * Shared with the inference gateway: mints and verifies Traces Code gateway tokens.
   * Unset → POST /api/v1/agent/token answers 503.
   */
  AGENT_TOKEN_SECRET: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v : undefined))
    .refine(
      (v) => v === undefined || new TextEncoder().encode(v).length >= MIN_TOKEN_SECRET_BYTES,
      {
        message: `must be at least ${MIN_TOKEN_SECRET_BYTES} bytes (openssl rand -base64 48)`,
      },
    ),
  /** Public origin of the inference gateway, returned to Traces Code at token mint. */
  GATEWAY_URL: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim().replace(/\/+$/, "") : undefined))
    .pipe(z.url().optional()),
  /** Comma-separated numeric GitHub user ids that get the admin role. */
  ADMIN_GITHUB_IDS: z.string().default(""),
  /**
   * Number of trusted reverse proxies that append to X-Forwarded-For (Railway's edge = 1).
   * The client IP is taken that many entries from the right, so clients cannot spoof it.
   */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  /**
   * The error tracker's OAuth client (docs/plans/BETA_READINESS_PLAN.md I3). Validated by
   * `errorsOAuthClient()`, not here: a missing or malformed value turns /oauth/authorize and
   * /oauth/token off (404) instead of failing every page.
   */
  ERRORS_OAUTH_CLIENT_ID: optionalString,
  ERRORS_OAUTH_CLIENT_SECRET: optionalString,
  ERRORS_OAUTH_REDIRECT_URI: optionalString,
  /**
   * Clerk keys. `@clerk/nextjs` reads them itself; they're checked here so a key pasted into the
   * wrong variable, or a test key in production, fails `/api/health` instead of sign-in.
   */
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: prefixedKey(/^pk_(test|live)_/, "pk_test_ or pk_live_"),
  CLERK_SECRET_KEY: prefixedKey(/^sk_(test|live)_/, "sk_test_ or sk_live_"),
  CLERK_WEBHOOK_SIGNING_SECRET: prefixedKey(/^whsec_/, "whsec_"),
  /** Set by Railway in every deployed environment; unset locally and in CI. */
  RAILWAY_ENVIRONMENT: optionalString,
  RAILWAY_ENVIRONMENT_NAME: optionalString,
});

/** Checks that only hold on Railway (docs/plans/BETA_READINESS_PLAN.md §I11). */
function checkDeployed(e: z.infer<typeof WebEnvFields>, ctx: z.RefinementCtx): void {
  const onRailway = e.RAILWAY_ENVIRONMENT !== undefined || e.RAILWAY_ENVIRONMENT_NAME !== undefined;
  if (!onRailway) return;
  const issue = (path: string, message: string) =>
    ctx.addIssue({ code: "custom", path: [path], message });
  if (!e.APP_URL)
    issue("APP_URL", "must be set on Railway (the public origin, e.g. https://traces.host)");
  else if (isLocalHostname(new URL(e.APP_URL).hostname))
    issue("APP_URL", `must be the public origin on Railway, not ${new URL(e.APP_URL).hostname}`);
  for (const key of [
    "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    "CLERK_SECRET_KEY",
    "CLERK_WEBHOOK_SIGNING_SECRET",
  ] as const) {
    if (e[key] === undefined) issue(key, "must be set on Railway");
  }
  if (e.RAILWAY_ENVIRONMENT_NAME === "production") {
    if (e.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.startsWith("pk_test_"))
      issue("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "must be a live key (pk_live_) in production");
    if (e.CLERK_SECRET_KEY?.startsWith("sk_test_"))
      issue("CLERK_SECRET_KEY", "must be a live key (sk_live_) in production");
  }
}

const WebEnvSchema = WebEnvFields.superRefine(checkDeployed);

export type WebEnv = Omit<z.infer<typeof WebEnvSchema>, "APP_URL"> & { APP_URL: string };

/** Parsed on every call (cheap) so tests can change process.env between cases. */
export function webEnv(env: Record<string, string | undefined> = process.env): WebEnv {
  const r = WebEnvSchema.safeParse(env);
  if (!r.success) {
    // Paths and messages only: a rejected value may be a secret.
    const lines = r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid web environment configuration:\n${lines.join("\n")}`);
  }
  return { ...r.data, APP_URL: (r.data.APP_URL ?? DEFAULT_APP_URL).replace(/\/$/, "") };
}

export function adminGithubIds(env: WebEnv = webEnv()): Set<string> {
  return new Set(
    env.ADMIN_GITHUB_IDS.split(",")
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s)),
  );
}
