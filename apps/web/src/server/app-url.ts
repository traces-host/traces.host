/**
 * The site's public origin (`APP_URL`), for metadata, robots and llms.txt
 * (docs/plans/BETA_READINESS_PLAN.md §I11).
 *
 * Rendering never throws over it: an unset or malformed value falls back to the local default
 * here, and `webEnv()` is what rejects it, failing `/api/health` so a bad deploy never goes live.
 */
export const DEFAULT_APP_URL = "http://localhost:3000";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "[::]"]);

export function publicAppUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = env.APP_URL?.trim();
  if (!raw) return DEFAULT_APP_URL;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_APP_URL;
  } catch {
    return DEFAULT_APP_URL;
  }
  return raw.replace(/\/+$/, "");
}

/** True for `localhost`, loopback and unspecified addresses. */
export function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOCAL_HOSTS.has(host) || host.endsWith(".localhost");
}
