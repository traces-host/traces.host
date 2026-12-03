import "server-only";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { forbidden, type UserRow, unauthorized, type Viewer } from "@traces-host/core-server";
import { cache } from "react";
import { getServices } from "./context";
import { adminGithubIds, webEnv } from "./env";

export type AuthVia = "session_token" | "oauth_token" | "api_key";

export interface AuthedUser {
  user: UserRow;
  /**
   * What services expect. The role includes ADMIN_GITHUB_IDS, but only a browser session carries
   * it: an API key or OAuth token always acts as `"user"`, so a leaked CLI credential cannot
   * moderate or read removed and private content (docs/plans/PRODUCTION_READINESS_PLAN.md W10).
   * The account's real role, for display only, is `effectiveRole(user)`.
   */
  viewer: { userId: string; role: "user" | "admin" };
  via: AuthVia;
  clerkUserId: string;
}

const ACCEPTS = ["session_token", "oauth_token", "api_key"] as const;

/** Resolves the Clerk identity behind the request (cookie session, OAuth access token or API key). */
async function clerkIdentity(): Promise<{ clerkUserId: string; via: AuthVia } | null> {
  const a = await auth({ acceptsToken: [...ACCEPTS] });
  if (!a.isAuthenticated) return null;
  switch (a.tokenType) {
    case "session_token":
      return a.userId ? { clerkUserId: a.userId, via: "session_token" } : null;
    case "oauth_token":
      return a.userId && isTracesCliOAuthToken(a)
        ? { clerkUserId: a.userId, via: "oauth_token" }
        : null;
    case "api_key":
      // Organization-scoped keys have no user: traces.host only accepts user API keys.
      return a.userId ? { clerkUserId: a.userId, via: "api_key" } : null;
    default:
      return null;
  }
}

/** The scope every traces CLI access token carries (the CLI requests `profile email offline_access`). */
const REQUIRED_OAUTH_SCOPE = "profile";

/**
 * Accepts an OAuth access token only when it was issued to the traces CLI's Clerk OAuth app
 * (CLERK_OAUTH_CLIENT_ID) with the profile scope. Tokens from any other OAuth app of the Clerk
 * instance are rejected, and so is every OAuth token while CLERK_OAUTH_CLIENT_ID is unset
 * (docs/plans/BETA_READINESS_PLAN.md W6).
 */
function isTracesCliOAuthToken(a: { clientId: string | null; scopes: string[] | null }): boolean {
  const expected = webEnv().CLERK_OAUTH_CLIENT_ID.trim();
  return (
    expected !== "" && a.clientId === expected && (a.scopes ?? []).includes(REQUIRED_OAUTH_SCOPE)
  );
}

/**
 * Maps a Clerk user to the local `users` row. The Clerk webhook normally creates it; if a request
 * beats the webhook, the user is fetched from the Clerk Backend API and upserted through the same
 * code path (GitHub external account id/username/avatar included).
 */
export async function resolveLocalUser(clerkUserId: string): Promise<UserRow> {
  const services = await getServices();
  const existing = await services.users.getByClerkId(clerkUserId);
  if (existing) return existing;
  const client = await clerkClient();
  const u = await client.users.getUser(clerkUserId);
  const data = u.raw ?? {
    id: u.id,
    username: u.username,
    first_name: u.firstName,
    last_name: u.lastName,
    image_url: u.imageUrl,
    public_metadata: u.publicMetadata,
    external_accounts: u.externalAccounts.map((e) => ({
      provider: e.provider,
      provider_user_id: e.providerUserId,
      username: e.username,
      image_url: e.imageUrl,
    })),
  };
  const r = await services.users.upsertFromClerk({ type: "user.created", data });
  if (r.action !== "upserted") throw new Error(`could not sync Clerk user (${r.action})`);
  return r.user;
}

export function effectiveRole(user: Pick<UserRow, "role" | "githubId">): "user" | "admin" {
  if (user.role === "admin") return "admin";
  if (user.githubId && adminGithubIds().has(user.githubId)) return "admin";
  return "user";
}

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * CSRF defense in depth for cookie-authenticated mutations (bearer tokens are immune).
 * Clerk's session cookie is SameSite=Lax already; this also rejects cross-site fetches.
 */
export function assertSameOrigin(req: Request): void {
  if (!UNSAFE.has(req.method)) return;
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    throw forbidden("Cross-site request blocked");
  }
  const origin = req.headers.get("origin");
  if (!origin) return;
  const allowed = new Set([new URL(req.url).origin, new URL(webEnv().APP_URL).origin]);
  if (!allowed.has(origin)) throw forbidden("Cross-site request blocked");
}

async function authenticate(): Promise<AuthedUser | null> {
  const id = await clerkIdentity();
  if (!id) return null;
  const user = await resolveLocalUser(id.clerkUserId);
  // Admin powers need a browser session; bearer credentials act as ordinary users (W10).
  const role = id.via === "session_token" ? effectiveRole(user) : "user";
  return {
    user,
    viewer: { userId: user.id, role },
    via: id.via,
    clerkUserId: id.clerkUserId,
  };
}

/**
 * Optional auth for reads. Banned users browse as anonymous. Cached per request so a page and
 * its layout share one lookup.
 */
export const getViewer = cache(async (): Promise<AuthedUser | null> => {
  const a = await authenticate();
  if (!a || a.user.bannedAt) return null;
  return a;
});

export async function getViewerOrNull(): Promise<Viewer> {
  return (await getViewer())?.viewer ?? null;
}

/**
 * Required auth for API routes and server actions: 401 when signed out, 403 when banned.
 * Pass the request to enable the same-origin check for cookie sessions.
 */
export async function requireUser(
  req?: Request,
  opts: { allowBanned?: boolean } = {},
): Promise<AuthedUser> {
  const a = await authenticate();
  if (!a) throw unauthorized();
  if (a.user.bannedAt && !opts.allowBanned)
    throw forbidden("Your account is banned", { reason: "banned" });
  if (req && a.via === "session_token") assertSameOrigin(req);
  return a;
}

/**
 * Signed-in browser session only (settings pages that manage Clerk credentials). `allowBanned`
 * is only for the account page and account deletion, which banned users must still reach.
 */
export async function requireSessionUser(
  opts: { allowBanned?: boolean } = {},
): Promise<AuthedUser> {
  const a = await requireUser(undefined, opts);
  if (a.via !== "session_token") throw forbidden("This action requires a browser session");
  return a;
}

/**
 * Admin pages and actions: a browser session with the admin role. API keys and OAuth tokens are
 * refused even for admins, so a leaked CLI credential cannot moderate
 * (docs/plans/PRODUCTION_READINESS_PLAN.md W10).
 */
export async function requireAdminUser(): Promise<AuthedUser> {
  const a = await requireSessionUser();
  if (a.viewer.role !== "admin") throw forbidden("Admin only");
  return a;
}
