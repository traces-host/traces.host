import "server-only";
import { isSemver, MIN_TOKEN_SECRET_BYTES } from "@traces-host/agent-protocol";
import { z } from "zod";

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
const WebEnv = z.object({
  APP_URL: z.url().default("http://localhost:3000"),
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
  MIN_CLI_VERSION: z.string().default("0.0.0"),
  MIN_REDACTOR_VERSION: z.string().default("0.0.0"),
  /**
   * Traces Code builds below this get 426. The gateway applies the same minimum with the same
   * check (`meetsMinimumVersion`), so the two must hold the same value.
   */
  MIN_AGENT_VERSION: z
    .string()
    .trim()
    .default("0.0.0")
    .refine(isSemver, { message: "must be a semver version" }),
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
});

export type WebEnv = z.infer<typeof WebEnv>;

/** Parsed on every call (cheap) so tests can change process.env between cases. */
export function webEnv(env: Record<string, string | undefined> = process.env): WebEnv {
  const r = WebEnv.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid web environment configuration:\n${lines.join("\n")}`);
  }
  return { ...r.data, APP_URL: r.data.APP_URL.replace(/\/$/, "") };
}

export function adminGithubIds(env: WebEnv = webEnv()): Set<string> {
  return new Set(
    env.ADMIN_GITHUB_IDS.split(",")
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s)),
  );
}
