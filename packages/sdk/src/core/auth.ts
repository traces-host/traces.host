import {
  CliConfig,
  DevicePollResponse,
  DeviceStartResponse,
  Me,
  ROUTES,
} from "@traces-host/api-contract";
import type { ApiClient, FetchLike, TokenProvider } from "../api/client.js";
import { TracesError } from "../api/errors.js";
import {
  DeviceFlowError,
  type DevicePrompt,
  deviceGrantLogin,
  RefreshError,
  refreshOAuth,
  revokeOAuth,
} from "../api/oauth.js";
import type { Env } from "../paths.js";
import { debug } from "../util/log.js";
import type { CredentialBackend, CredentialStore, StoredCredentials } from "./credentials.js";
import type { StateStore } from "./state.js";

/** Refresh access tokens this long before they expire. */
export const REFRESH_SKEW_MS = 2 * 60_000;

export type AuthSource = "env" | CredentialBackend;

export interface AuthStatus {
  loggedIn: boolean;
  source: AuthSource | null;
  kind: "oauth" | "api_key" | "env" | null;
  expiresAt: number | null;
}

/** Resolves bearer tokens: TRACES_TOKEN > stored OAuth tokens (auto-refreshed) > stored API key. */
export class AuthManager implements TokenProvider {
  readonly origin: string;
  #refreshing: Promise<string | null> | null = null;

  constructor(
    apiBase: string,
    private readonly store: CredentialStore,
    private readonly opts: { env?: Env; fetch?: FetchLike; now?: () => number } = {},
  ) {
    this.origin = new URL(apiBase).origin;
  }

  get #env(): Env {
    return this.opts.env ?? process.env;
  }
  get #fetch(): FetchLike {
    return this.opts.fetch ?? globalThis.fetch.bind(globalThis);
  }
  #now(): number {
    return (this.opts.now ?? Date.now)();
  }

  envToken(): string | null {
    const t = this.#env.TRACES_TOKEN?.trim();
    return t ? t : null;
  }

  usesEnvToken(): boolean {
    return this.envToken() !== null;
  }

  async status(): Promise<AuthStatus> {
    if (this.envToken()) return { loggedIn: true, source: "env", kind: "env", expiresAt: null };
    const loaded = await this.store.load(this.origin);
    if (!loaded) return { loggedIn: false, source: null, kind: null, expiresAt: null };
    return {
      loggedIn: true,
      source: loaded.backend,
      kind: loaded.creds.kind,
      expiresAt: loaded.creds.kind === "oauth" ? loaded.creds.expiresAt : null,
    };
  }

  async getToken(): Promise<string | null> {
    const env = this.envToken();
    if (env) return env;
    const loaded = await this.store.load(this.origin);
    if (!loaded) return null;
    const c = loaded.creds;
    if (c.kind === "api_key") return c.apiKey;
    if (c.expiresAt !== null && c.expiresAt - this.#now() < REFRESH_SKEW_MS && c.refreshToken) {
      const fresh = await this.#refresh();
      // If refreshing failed for a transient reason, try the (possibly still valid) old token.
      return fresh ?? (c.expiresAt > this.#now() ? c.accessToken : null);
    }
    return c.accessToken;
  }

  async refreshAfterUnauthorized(): Promise<string | null> {
    if (this.envToken()) return null;
    return this.#refresh();
  }

  #refresh(): Promise<string | null> {
    this.#refreshing ??= (async () => {
      try {
        const loaded = await this.store.load(this.origin);
        if (loaded?.creds.kind !== "oauth" || !loaded.creds.refreshToken) return null;
        try {
          const next = await refreshOAuth(loaded.creds, this.#fetch, () => this.#now());
          await this.store.save(this.origin, next);
          return next.accessToken;
        } catch (err) {
          debug("refresh failed:", (err as Error).message);
          if (err instanceof RefreshError && err.invalidGrant) await this.store.delete(this.origin);
          return null;
        }
      } finally {
        this.#refreshing = null;
      }
    })();
    return this.#refreshing;
  }

  async save(creds: StoredCredentials): Promise<CredentialBackend> {
    return this.store.save(this.origin, creds);
  }

  /** Revokes (best effort) and deletes local credentials. */
  async logout(): Promise<{
    hadCredentials: boolean;
    revoked: boolean | null;
    kind: StoredCredentials["kind"] | null;
  }> {
    const loaded = await this.store.load(this.origin);
    let revoked: boolean | null = null;
    if (loaded?.creds.kind === "oauth")
      revoked = await revokeOAuth(loaded.creds, this.#fetch).catch(() => false);
    const deleted = await this.store.delete(this.origin);
    return {
      hadCredentials: deleted || Boolean(loaded),
      revoked,
      kind: loaded?.creds.kind ?? null,
    };
  }
}

export async function fetchCliConfig(client: ApiClient): Promise<CliConfig> {
  return client.get(ROUTES.cliConfig, { schema: CliConfig, auth: false, timeoutMs: 15_000 });
}

export async function fetchMe(client: ApiClient): Promise<Me> {
  return client.get(ROUTES.me, { schema: Me });
}

/**
 * Keeps the account's GitHub username in local state, where offline runs (previews, the picker's
 * titles) use it as a redaction hint.
 */
export async function rememberUsername(state: StateStore, username: string): Promise<void> {
  if ((await state.read()).githubUsername === username) return;
  await state.update((s) => {
    s.githubUsername = username;
  });
}

export interface LoginDeps {
  client: ApiClient;
  auth: AuthManager;
  onPrompt: (p: DevicePrompt) => void | Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  /** Pre-fetched config (otherwise GET /cli/config). */
  config?: CliConfig;
}

export interface LoginResult {
  flow: "device_grant" | "fallback";
  backend: CredentialBackend;
}

export const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Logs in with Clerk's RFC 8628 device grant when the server enables it, otherwise with the
 * traces.host fallback device flow that returns a Clerk user API key.
 */
export async function login(deps: LoginDeps): Promise<LoginResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const config = deps.config ?? (await fetchCliConfig(deps.client));
  if (config.deviceGrant) {
    const creds = await deviceGrantLogin(config, {
      fetch: deps.client.fetch,
      sleep,
      now,
      signal: deps.signal,
      onPrompt: deps.onPrompt,
    });
    return { flow: "device_grant", backend: await deps.auth.save(creds) };
  }
  const apiKey = await fallbackDeviceLogin(deps.client, {
    sleep,
    now,
    onPrompt: deps.onPrompt,
    signal: deps.signal,
  });
  return { flow: "fallback", backend: await deps.auth.save({ kind: "api_key", apiKey }) };
}

/** POST /cli/device/start, then poll /cli/device/poll until approved. Returns the API key. */
export async function fallbackDeviceLogin(
  client: ApiClient,
  deps: {
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    onPrompt: (p: DevicePrompt) => void | Promise<void>;
    signal?: AbortSignal;
  },
): Promise<string> {
  const start = await client.post(
    ROUTES.deviceStart,
    {},
    { schema: DeviceStartResponse, auth: false },
  );
  await deps.onPrompt({
    userCode: start.userCode,
    verificationUri: start.verificationUri,
    verificationUriComplete: start.verificationUriComplete,
    expiresInSec: start.expiresIn,
  });
  let intervalMs = Math.max(1, start.interval) * 1000;
  const deadline = deps.now() + start.expiresIn * 1000;
  while (true) {
    await deps.sleep(intervalMs);
    if (deps.signal?.aborted) throw new DeviceFlowError("failed", "Login cancelled.");
    if (deps.now() >= deadline)
      throw new DeviceFlowError(
        "expired",
        "The login code expired before it was approved. Run `traces login` again.",
      );
    const r: DevicePollResponse = await client.post(
      ROUTES.devicePoll,
      { deviceCode: start.deviceCode },
      { schema: DevicePollResponse, auth: false },
    );
    switch (r.status) {
      case "pending":
        continue;
      case "slow_down":
        intervalMs += 5000;
        continue;
      case "denied":
        throw new DeviceFlowError("denied", "The login request was denied in the browser.");
      case "expired":
        throw new DeviceFlowError(
          "expired",
          "The login code expired before it was approved. Run `traces login` again.",
        );
      case "approved":
        return r.apiKey;
      default:
        throw new TracesError("Unexpected login response.");
    }
  }
}
