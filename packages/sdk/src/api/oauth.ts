/**
 * Clerk OAuth (RFC 8628 device authorization grant, RFC 6749 refresh, RFC 7009 revocation).
 *
 * Endpoint paths follow Clerk's docs
 * (https://clerk.com/docs/guides/configure/auth-strategies/oauth/device-authorization-grant and
 * .../how-clerk-implements-oauth). Clerk recommends using the endpoints advertised in the
 * authorization-server metadata, so we read `/.well-known/oauth-authorization-server` first and
 * fall back to these constants when the document is missing a field.
 */
import type { CliConfig } from "@traces-host/api-contract";
import { z } from "zod";
import type { OAuthCredentials } from "../core/credentials.js";
import { debug } from "../util/log.js";
import type { FetchLike } from "./client.js";
import { NetworkError, TracesError } from "./errors.js";

export const CLERK_OAUTH_PATHS = {
  discovery: "/.well-known/oauth-authorization-server",
  deviceAuthorization: "/oauth/device_authorization",
  token: "/oauth/token",
  revocation: "/oauth/token/revoke",
} as const;

export const OAUTH_SCOPE = "profile email offline_access";
export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export interface OAuthEndpoints {
  deviceAuthorization: string;
  token: string;
  revocation: string | null;
}

export interface DevicePrompt {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  expiresInSec: number;
}

export interface PollDeps {
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  signal?: AbortSignal;
}

const Discovery = z
  .object({
    device_authorization_endpoint: z.string().optional(),
    token_endpoint: z.string().optional(),
    revocation_endpoint: z.string().optional(),
  })
  .passthrough();

const DeviceAuthorization = z.object({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  verification_uri_complete: z.string().optional(),
  expires_in: z.number(),
  interval: z.number().optional(),
});

const TokenResponse = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  token_type: z.string().optional(),
});

const OAuthErrorBody = z.object({ error: z.string(), error_description: z.string().optional() });

export class DeviceFlowError extends TracesError {
  override name = "DeviceFlowError";
  constructor(
    readonly reason: "expired" | "denied" | "failed",
    message: string,
  ) {
    super(message);
  }
}

function trimSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

function sameOriginOr(url: string | undefined, base: string, fallbackPath: string): string {
  if (url) {
    try {
      const u = new URL(url);
      if (u.protocol === "https:" || u.origin === new URL(base).origin) return u.toString();
    } catch {}
  }
  return `${base}${fallbackPath}`;
}

/** Reads Clerk's authorization-server metadata; falls back to the documented paths. */
export async function discoverOAuthEndpoints(
  frontendApi: string,
  fetchImpl: FetchLike,
): Promise<OAuthEndpoints> {
  const base = trimSlash(frontendApi);
  let meta: z.infer<typeof Discovery> = {};
  try {
    const res = await fetchImpl(`${base}${CLERK_OAUTH_PATHS.discovery}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const parsed = Discovery.safeParse(await res.json());
      if (parsed.success) meta = parsed.data;
    }
  } catch (err) {
    debug("oauth discovery failed:", (err as Error).message);
  }
  return {
    deviceAuthorization: sameOriginOr(
      meta.device_authorization_endpoint,
      base,
      CLERK_OAUTH_PATHS.deviceAuthorization,
    ),
    token: sameOriginOr(meta.token_endpoint, base, CLERK_OAUTH_PATHS.token),
    revocation: sameOriginOr(meta.revocation_endpoint, base, CLERK_OAUTH_PATHS.revocation),
  };
}

async function postForm(
  fetchImpl: FetchLike,
  url: string,
  form: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ status: number; json: unknown }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams(form).toString(),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new NetworkError(url, err);
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json };
}

function toCredentials(
  tok: z.infer<typeof TokenResponse>,
  clientId: string,
  endpoints: Pick<OAuthEndpoints, "token" | "revocation">,
  now: number,
  previousRefresh: string | null = null,
): OAuthCredentials {
  return {
    kind: "oauth",
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token ?? previousRefresh,
    expiresAt: tok.expires_in ? now + tok.expires_in * 1000 : null,
    clientId,
    tokenEndpoint: endpoints.token,
    revocationEndpoint: endpoints.revocation,
  };
}

/**
 * RFC 8628 device authorization grant against Clerk. Calls `onPrompt` with the user code and
 * verification URL, then polls the token endpoint honoring `interval`, `slow_down`,
 * `authorization_pending`, `expired_token` and `access_denied`.
 */
export async function deviceGrantLogin(
  config: Pick<CliConfig, "clerkFrontendApi" | "oauthClientId">,
  deps: PollDeps & {
    onPrompt: (p: DevicePrompt) => void | Promise<void>;
    endpoints?: OAuthEndpoints;
  },
): Promise<OAuthCredentials> {
  const endpoints =
    deps.endpoints ?? (await discoverOAuthEndpoints(config.clerkFrontendApi, deps.fetch));
  const start = await postForm(
    deps.fetch,
    endpoints.deviceAuthorization,
    { client_id: config.oauthClientId, scope: OAUTH_SCOPE },
    deps.signal,
  );
  const auth = DeviceAuthorization.safeParse(start.json);
  if (start.status !== 200 || !auth.success) {
    const e = OAuthErrorBody.safeParse(start.json);
    throw new DeviceFlowError(
      "failed",
      `Could not start the device login (${e.success ? (e.data.error_description ?? e.data.error) : `HTTP ${start.status}`}).`,
    );
  }
  const a = auth.data;
  await deps.onPrompt({
    userCode: a.user_code,
    verificationUri: a.verification_uri,
    verificationUriComplete: a.verification_uri_complete ?? null,
    expiresInSec: a.expires_in,
  });

  let intervalMs = Math.max(1, a.interval ?? 5) * 1000;
  const deadline = deps.now() + a.expires_in * 1000;
  let networkFailures = 0;
  while (true) {
    await deps.sleep(intervalMs);
    if (deps.signal?.aborted) throw new DeviceFlowError("failed", "Login cancelled.");
    if (deps.now() >= deadline) {
      throw new DeviceFlowError(
        "expired",
        "The login code expired before it was approved. Run `traces login` again.",
      );
    }
    let r: { status: number; json: unknown };
    try {
      r = await postForm(
        deps.fetch,
        endpoints.token,
        {
          grant_type: DEVICE_CODE_GRANT,
          device_code: a.device_code,
          client_id: config.oauthClientId,
        },
        deps.signal,
      );
      networkFailures = 0;
    } catch (err) {
      if (!(err instanceof NetworkError) || ++networkFailures > 5) throw err;
      intervalMs = Math.min(intervalMs * 2, 60_000);
      continue;
    }
    if (r.status === 200) {
      const tok = TokenResponse.safeParse(r.json);
      if (!tok.success)
        throw new DeviceFlowError("failed", "The token endpoint returned an unexpected response.");
      return toCredentials(tok.data, config.oauthClientId, endpoints, deps.now());
    }
    const e = OAuthErrorBody.safeParse(r.json);
    const code = e.success ? e.data.error : `http_${r.status}`;
    switch (code) {
      case "authorization_pending":
        continue;
      case "slow_down":
        intervalMs += 5000;
        continue;
      case "expired_token":
        throw new DeviceFlowError(
          "expired",
          "The login code expired before it was approved. Run `traces login` again.",
        );
      case "access_denied":
        throw new DeviceFlowError("denied", "The login request was denied in the browser.");
      default:
        throw new DeviceFlowError(
          "failed",
          `Login failed (${e.success ? (e.data.error_description ?? code) : code}).`,
        );
    }
  }
}

export class RefreshError extends TracesError {
  override name = "RefreshError";
  constructor(
    message: string,
    /** True when the refresh token itself was rejected (log in again). */
    readonly invalidGrant: boolean,
  ) {
    super(message);
  }
}

/** RFC 6749 §6 refresh. Keeps the previous refresh token when the server doesn't rotate it. */
export async function refreshOAuth(
  creds: OAuthCredentials,
  fetchImpl: FetchLike,
  now: () => number = Date.now,
): Promise<OAuthCredentials> {
  if (!creds.refreshToken) throw new RefreshError("No refresh token stored.", true);
  const r = await postForm(fetchImpl, creds.tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: creds.refreshToken,
    client_id: creds.clientId,
  });
  if (r.status === 200) {
    const tok = TokenResponse.safeParse(r.json);
    if (tok.success) {
      return toCredentials(
        tok.data,
        creds.clientId,
        { token: creds.tokenEndpoint, revocation: creds.revocationEndpoint },
        now(),
        creds.refreshToken,
      );
    }
  }
  const e = OAuthErrorBody.safeParse(r.json);
  const code = e.success ? e.data.error : `http_${r.status}`;
  throw new RefreshError(
    `Token refresh failed (${code}).`,
    code === "invalid_grant" || code === "invalid_client",
  );
}

/** RFC 7009 revocation (best effort): refresh token first, then the access token. */
export async function revokeOAuth(creds: OAuthCredentials, fetchImpl: FetchLike): Promise<boolean> {
  if (!creds.revocationEndpoint) return false;
  let ok = true;
  const tokens: [string, string][] = [];
  if (creds.refreshToken) tokens.push([creds.refreshToken, "refresh_token"]);
  tokens.push([creds.accessToken, "access_token"]);
  for (const [token, hint] of tokens) {
    try {
      const r = await postForm(fetchImpl, creds.revocationEndpoint, {
        token,
        token_type_hint: hint,
        client_id: creds.clientId,
      });
      if (r.status !== 200) ok = false;
    } catch {
      ok = false;
    }
  }
  return ok;
}
