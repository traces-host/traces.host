/**
 * Sign-in through traces.host (docs/plans/BETA_READINESS_PLAN.md I3, decision 20): OAuth 2.0
 * authorization code with PKCE (S256). traces.host only issues a code to admins and re-checks
 * the role at the token exchange; the session cookie's lifetime (ERRORS_SESSION_TTL_HOURS)
 * bounds how long a demoted admin keeps access.
 */
import { z } from "zod";
import type { SignInConfig } from "./config.js";
import { cookie, parseCookies } from "./http.js";
import { hmac, pkceChallenge, randomToken, safeEqual, signToken, verifyToken } from "./sign.js";

export const SESSION_COOKIE = "__Host-errors_session";
export const LOGIN_COOKIE = "__Host-errors_login";
/** How long a sign-in round trip may take. */
export const LOGIN_TTL_MS = 10 * 60_000;
export const TOKEN_TIMEOUT_MS = 10_000;

export interface Session {
  uid: string;
  username: string | null;
  avatarUrl: string | null;
  /** Random per session; the CSRF token is derived from it. */
  sid: string;
  exp: number;
}

interface LoginState {
  state: string;
  verifier: string;
  exp: number;
}

export function redirectUri(c: SignInConfig): string {
  return `${c.publicUrl}/oauth/callback`;
}

export function readSession(c: SignInConfig, request: Request, nowMs: number): Session | null {
  const raw = parseCookies(request.headers.get("cookie")).get(SESSION_COOKIE);
  return verifyToken<Session>(c.sessionSecret, "session", raw, nowMs);
}

export function csrfToken(c: SignInConfig, session: Session): string {
  return hmac(c.sessionSecret, "csrf", session.sid);
}

/**
 * Same-origin POST with the session's CSRF token. Fetch metadata and Origin are checked too
 * when the browser sends them.
 */
export function checkCsrf(
  c: SignInConfig,
  request: Request,
  session: Session,
  form: URLSearchParams,
): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin && origin !== c.publicUrl) return false;
  const token = form.get("_csrf") ?? "";
  return token.length > 0 && safeEqual(token, csrfToken(c, session));
}

/** Starts sign-in: state and verifier go in a short signed cookie; the browser goes to traces.host. */
export function startLogin(c: SignInConfig, nowMs: number): { location: string; cookie: string } {
  const login: LoginState = {
    state: randomToken(32),
    verifier: randomToken(48),
    exp: nowMs + LOGIN_TTL_MS,
  };
  const url = new URL("/oauth/authorize", c.tracesUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", c.clientId);
  url.searchParams.set("redirect_uri", redirectUri(c));
  url.searchParams.set("state", login.state);
  url.searchParams.set("code_challenge", pkceChallenge(login.verifier));
  url.searchParams.set("code_challenge_method", "S256");
  return {
    location: url.toString(),
    cookie: cookie(LOGIN_COOKIE, signToken(c.sessionSecret, "login", login), LOGIN_TTL_MS / 1000),
  };
}

const TokenResponse = z.object({
  user: z.object({
    id: z.string().min(1).max(100),
    username: z.string().max(100).nullable().optional(),
    avatarUrl: z.string().max(2000).nullable().optional(),
  }),
});

const AVATAR_HOSTS = new Set(["avatars.githubusercontent.com", "img.clerk.com"]);

/** Only avatar URLs the CSP allows. */
function safeAvatar(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && AVATAR_HOSTS.has(u.hostname) ? u.toString() : null;
  } catch {
    return null;
  }
}

export type CallbackResult =
  | { ok: true; session: Session; cookies: string[] }
  | { ok: false; status: number; message: string; cookies: string[] };

/** Finishes sign-in: checks state, exchanges the code server-to-server, sets the session. */
export async function finishLogin(
  c: SignInConfig,
  request: Request,
  url: URL,
  nowMs: number,
  doFetch: typeof fetch,
): Promise<CallbackResult> {
  const clearLogin = cookie(LOGIN_COOKIE, "", 0);
  const fail = (status: number, message: string): CallbackResult => ({
    ok: false,
    status,
    message,
    cookies: [clearLogin],
  });
  const login = verifyToken<LoginState>(
    c.sessionSecret,
    "login",
    parseCookies(request.headers.get("cookie")).get(LOGIN_COOKIE),
    nowMs,
  );
  const state = url.searchParams.get("state") ?? "";
  if (!login || !state || !safeEqual(state, login.state)) {
    return fail(400, "This sign-in link expired or was not started here. Try again.");
  }
  const error = url.searchParams.get("error");
  if (error) {
    return fail(
      403,
      error === "access_denied"
        ? "traces.host refused the sign-in: the error tracker is for admins only."
        : "traces.host refused the sign-in.",
    );
  }
  const code = url.searchParams.get("code");
  if (!code) return fail(400, "The sign-in response had no code.");

  let user: z.infer<typeof TokenResponse>["user"];
  try {
    const res = await doFetch(new URL("/oauth/token", c.tracesUrl), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(c),
        client_id: c.clientId,
        client_secret: c.clientSecret,
        code_verifier: login.verifier,
      }),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.arrayBuffer().catch(() => {});
      return fail(403, "traces.host did not accept the sign-in code (admins only).");
    }
    const parsed = TokenResponse.safeParse(await res.json());
    if (!parsed.success) return fail(502, "traces.host sent an unexpected sign-in response.");
    user = parsed.data.user;
  } catch {
    return fail(502, "Could not reach traces.host to finish signing in.");
  }

  const session: Session = {
    uid: user.id,
    username: user.username ?? null,
    avatarUrl: safeAvatar(user.avatarUrl),
    sid: randomToken(18),
    exp: nowMs + c.sessionTtlMs,
  };
  return {
    ok: true,
    session,
    cookies: [
      clearLogin,
      cookie(SESSION_COOKIE, signToken(c.sessionSecret, "session", session), c.sessionTtlMs / 1000),
    ],
  };
}

export function clearSessionCookie(): string {
  return cookie(SESSION_COOKIE, "", 0);
}
