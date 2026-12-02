import type { CliConfig } from "@traces-host/api-contract";
import { REDACTOR_VERSION } from "@traces-host/redact";
import { describe, expect, it } from "vitest";
import { ApiClient, isLoopbackHost, normalizeBaseUrl } from "../src/api/client.js";
import { NotLoggedInError, UnauthorizedError, UpgradeRequiredError } from "../src/api/errors.js";
import {
  CLERK_OAUTH_PATHS,
  DEVICE_CODE_GRANT,
  DeviceFlowError,
  deviceGrantLogin,
  discoverOAuthEndpoints,
  OAUTH_SCOPE,
} from "../src/api/oauth.js";
import { AuthManager, login } from "../src/core/auth.js";
import { createContext } from "../src/core/context.js";
import { CredentialStore, type OAuthCredentials } from "../src/core/credentials.js";
import { formBody, json, memoryKeyring, mockFetch, TEST_CLIENT, tempDir } from "./helpers.js";

const CLERK = "https://clerk.traces.test";
const API = "https://traces.test";
const config: CliConfig = {
  clerkFrontendApi: CLERK,
  oauthClientId: "cli_client",
  deviceGrant: true,
  minCliVersion: "0.1.0",
  minRedactorVersion: "0.1.0",
  maxUploadBytes: 50_000_000,
};

const deviceAuth = {
  device_code: "dev-123",
  user_code: "ABCD-EFGH",
  verification_uri: `${CLERK}/oauth/device`,
  verification_uri_complete: `${CLERK}/oauth/device?user_code=ABCD-EFGH`,
  expires_in: 600,
  interval: 5,
};

function clock(start = 1_000_000) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

async function store() {
  return new CredentialStore(`${await tempDir()}/credentials.json`, memoryKeyring());
}

function oauthCreds(over: Partial<OAuthCredentials> = {}): OAuthCredentials {
  return {
    kind: "oauth",
    accessToken: "old-access",
    refreshToken: "refresh-1",
    expiresAt: 2_000_000,
    clientId: "cli_client",
    tokenEndpoint: `${CLERK}/oauth/token`,
    revocationEndpoint: `${CLERK}/oauth/token/revoke`,
    ...over,
  };
}

describe("OAuth discovery", () => {
  it("uses advertised endpoints and falls back to Clerk's documented paths", async () => {
    const { fetch } = mockFetch({
      [`GET ${CLERK}/.well-known/oauth-authorization-server`]: () =>
        json(200, {
          token_endpoint: `${CLERK}/oauth/token`,
          revocation_endpoint: `${CLERK}/oauth/token/revoke`,
        }),
    });
    const ep = await discoverOAuthEndpoints(CLERK, fetch);
    expect(ep).toEqual({
      deviceAuthorization: `${CLERK}${CLERK_OAUTH_PATHS.deviceAuthorization}`,
      token: `${CLERK}/oauth/token`,
      revocation: `${CLERK}/oauth/token/revoke`,
    });
    const offline = await discoverOAuthEndpoints(CLERK, async () => {
      throw new Error("offline");
    });
    expect(offline.token).toBe(`${CLERK}/oauth/token`);
  });
});

describe("device authorization grant (RFC 8628)", () => {
  it("shows the code, polls through authorization_pending and stores tokens", async () => {
    const c = clock();
    const { fetch, calls } = mockFetch({
      [`GET ${CLERK}/.well-known`]: () => json(404, {}),
      [`POST ${CLERK}/oauth/device_authorization`]: () => json(200, deviceAuth),
      [`POST ${CLERK}/oauth/token`]: [
        () => json(400, { error: "authorization_pending" }),
        () => json(400, { error: "authorization_pending" }),
        () =>
          json(200, {
            access_token: "at-1",
            refresh_token: "rt-1",
            expires_in: 86400,
            token_type: "Bearer",
          }),
      ],
    });
    const prompts: string[] = [];
    const creds = await deviceGrantLogin(config, {
      fetch,
      sleep: c.sleep,
      now: c.now,
      onPrompt: (p) => {
        prompts.push(`${p.userCode} ${p.verificationUriComplete}`);
      },
    });
    expect(prompts).toEqual([`ABCD-EFGH ${deviceAuth.verification_uri_complete}`]);
    const start = calls.find((r) => r.url.endsWith("/oauth/device_authorization"))!;
    expect(formBody(start)).toEqual({ client_id: "cli_client", scope: OAUTH_SCOPE });
    expect(start.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const polls = calls.filter((r) => r.url.endsWith("/oauth/token"));
    expect(polls).toHaveLength(3);
    expect(formBody(polls[0]!)).toEqual({
      grant_type: DEVICE_CODE_GRANT,
      device_code: "dev-123",
      client_id: "cli_client",
    });
    expect(c.sleeps).toEqual([5000, 5000, 5000]);
    expect(creds).toMatchObject({
      kind: "oauth",
      accessToken: "at-1",
      refreshToken: "rt-1",
      clientId: "cli_client",
    });
    expect(creds.expiresAt).toBe(1_000_000 + 15_000 + 86_400_000);
  });

  it("adds 5 seconds to the interval on slow_down", async () => {
    const c = clock();
    const { fetch } = mockFetch({
      [`GET ${CLERK}/.well-known`]: () => json(404, {}),
      [`POST ${CLERK}/oauth/device_authorization`]: () => json(200, deviceAuth),
      [`POST ${CLERK}/oauth/token`]: [
        () => json(400, { error: "slow_down" }),
        () => json(400, { error: "authorization_pending" }),
        () => json(200, { access_token: "at", expires_in: 60 }),
      ],
    });
    await deviceGrantLogin(config, { fetch, sleep: c.sleep, now: c.now, onPrompt: () => {} });
    expect(c.sleeps).toEqual([5000, 10000, 10000]);
  });

  it("stops on expired_token and access_denied", async () => {
    for (const [error, reason] of [
      ["expired_token", "expired"],
      ["access_denied", "denied"],
    ] as const) {
      const c = clock();
      const { fetch } = mockFetch({
        [`GET ${CLERK}/.well-known`]: () => json(404, {}),
        [`POST ${CLERK}/oauth/device_authorization`]: () => json(200, deviceAuth),
        [`POST ${CLERK}/oauth/token`]: () => json(400, { error }),
      });
      const p = deviceGrantLogin(config, { fetch, sleep: c.sleep, now: c.now, onPrompt: () => {} });
      await expect(p).rejects.toBeInstanceOf(DeviceFlowError);
      await expect(p).rejects.toMatchObject({ reason });
    }
  });

  it("gives up when the device code lifetime runs out", async () => {
    const c = clock();
    const { fetch, calls } = mockFetch({
      [`GET ${CLERK}/.well-known`]: () => json(404, {}),
      [`POST ${CLERK}/oauth/device_authorization`]: () =>
        json(200, { ...deviceAuth, expires_in: 12 }),
      [`POST ${CLERK}/oauth/token`]: () => json(400, { error: "authorization_pending" }),
    });
    await expect(
      deviceGrantLogin(config, { fetch, sleep: c.sleep, now: c.now, onPrompt: () => {} }),
    ).rejects.toMatchObject({
      reason: "expired",
    });
    expect(calls.filter((r) => r.url.endsWith("/oauth/token")).length).toBe(2);
  });

  it("login() saves device-grant tokens in the credential store", async () => {
    const c = clock();
    const { fetch } = mockFetch({
      [`GET ${API}/api/v1/cli/config`]: () => json(200, config),
      [`GET ${CLERK}/.well-known`]: () => json(404, {}),
      [`POST ${CLERK}/oauth/device_authorization`]: () => json(200, deviceAuth),
      [`POST ${CLERK}/oauth/token`]: () =>
        json(200, { access_token: "at-9", refresh_token: "rt-9", expires_in: 3600 }),
    });
    const s = await store();
    const auth = new AuthManager(API, s, { env: {}, fetch, now: c.now });
    const client = new ApiClient({ baseUrl: API, client: TEST_CLIENT, fetch, tokens: auth });
    const r = await login({ client, auth, onPrompt: () => {}, sleep: c.sleep, now: c.now });
    expect(r).toEqual({ flow: "device_grant", backend: "keychain" });
    expect(await auth.getToken()).toBe("at-9");
  });
});

describe("fallback device flow", () => {
  it("polls /cli/device/poll and stores the returned API key", async () => {
    const c = clock();
    const { fetch, calls } = mockFetch({
      [`GET ${API}/api/v1/cli/config`]: () => json(200, { ...config, deviceGrant: false }),
      [`POST ${API}/api/v1/cli/device/start`]: () =>
        json(200, {
          deviceCode: "d1",
          userCode: "WXYZ-1234",
          verificationUri: `${API}/device`,
          verificationUriComplete: `${API}/device?code=WXYZ-1234`,
          interval: 2,
          expiresIn: 300,
        }),
      [`POST ${API}/api/v1/cli/device/poll`]: [
        () => json(200, { status: "pending" }),
        () => json(200, { status: "slow_down" }),
        () => json(200, { status: "approved", apiKey: "ak_live_1" }),
      ],
    });
    const s = await store();
    const auth = new AuthManager(API, s, { env: {}, fetch, now: c.now });
    const client = new ApiClient({ baseUrl: API, client: TEST_CLIENT, fetch, tokens: auth });
    let code = "";
    const r = await login({
      client,
      auth,
      onPrompt: (p) => {
        code = p.userCode;
      },
      sleep: c.sleep,
      now: c.now,
    });
    expect(r.flow).toBe("fallback");
    expect(code).toBe("WXYZ-1234");
    expect(c.sleeps).toEqual([2000, 2000, 7000]);
    expect(
      calls
        .filter((x) => x.url.endsWith("/cli/device/poll"))
        .every((x) => x.body?.toString() === '{"deviceCode":"d1"}'),
    ).toBe(true);
    expect((await s.load(new URL(API).origin))?.creds).toEqual({
      kind: "api_key",
      apiKey: "ak_live_1",
    });
    expect(await auth.getToken()).toBe("ak_live_1");
  });

  it("reports a denied fallback login", async () => {
    const c = clock();
    const { fetch } = mockFetch({
      [`POST ${API}/api/v1/cli/device/start`]: () =>
        json(200, {
          deviceCode: "d",
          userCode: "U",
          verificationUri: "u",
          verificationUriComplete: "u",
          interval: 1,
          expiresIn: 60,
        }),
      [`POST ${API}/api/v1/cli/device/poll`]: () => json(200, { status: "denied" }),
    });
    const s = await store();
    const auth = new AuthManager(API, s, { env: {}, fetch, now: c.now });
    const client = new ApiClient({ baseUrl: API, client: TEST_CLIENT, fetch, tokens: auth });
    await expect(
      login({
        client,
        auth,
        onPrompt: () => {},
        sleep: c.sleep,
        now: c.now,
        config: { ...config, deviceGrant: false },
      }),
    ).rejects.toMatchObject({ reason: "denied" });
  });
});

describe("token refresh and API errors", () => {
  it("refreshes an access token that is about to expire and keeps the rotated refresh token", async () => {
    const c = clock(2_000_000 - 30_000);
    const { fetch, calls } = mockFetch({
      [`POST ${CLERK}/oauth/token`]: () =>
        json(200, { access_token: "new-access", refresh_token: "refresh-2", expires_in: 3600 }),
    });
    const s = await store();
    await s.save(API, oauthCreds());
    const auth = new AuthManager(API, s, { env: {}, fetch, now: c.now });
    expect(await auth.getToken()).toBe("new-access");
    expect(formBody(calls[0]!)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "refresh-1",
      client_id: "cli_client",
    });
    const saved = (await s.load(API))!.creds as OAuthCredentials;
    expect(saved).toMatchObject({
      accessToken: "new-access",
      refreshToken: "refresh-2",
      expiresAt: c.now() + 3_600_000,
    });
    // Still valid now: no further refresh.
    expect(await auth.getToken()).toBe("new-access");
    expect(calls).toHaveLength(1);
  });

  it("deletes stored credentials when the refresh token is rejected", async () => {
    const c = clock(3_000_000);
    const { fetch } = mockFetch({
      [`POST ${CLERK}/oauth/token`]: () => json(400, { error: "invalid_grant" }),
    });
    const s = await store();
    await s.save(API, oauthCreds());
    const auth = new AuthManager(API, s, { env: {}, fetch, now: c.now });
    expect(await auth.getToken()).toBeNull();
    expect(await s.load(API)).toBeNull();
  });

  it("sends the bearer token and client header; retries once after 401 with a refreshed token", async () => {
    const c = clock(1_000_000);
    const { fetch, calls } = mockFetch({
      [`GET ${API}/api/v1/me`]: [
        () => json(401, { error: { code: "unauthorized", message: "token revoked" } }),
        () =>
          json(200, {
            id: "u1",
            username: "jdoe",
            displayName: null,
            avatarUrl: null,
            reputation: 3,
            role: "user",
            canVote: true,
            tosAcceptedAt: null,
          }),
      ],
      [`POST ${CLERK}/oauth/token`]: () => json(200, { access_token: "fresh", expires_in: 3600 }),
    });
    const s = await store();
    await s.save(API, oauthCreds({ expiresAt: 9_000_000 }));
    const auth = new AuthManager(API, s, { env: {}, fetch, now: c.now });
    const client = new ApiClient({ baseUrl: API, client: TEST_CLIENT, fetch, tokens: auth });
    const me = await client.get<{ username: string }>("/me");
    expect(me.username).toBe("jdoe");
    const meCalls = calls.filter((r) => r.url.endsWith("/api/v1/me"));
    expect(meCalls.map((r) => r.headers.authorization)).toEqual([
      "Bearer old-access",
      "Bearer fresh",
    ]);
    expect(meCalls[0]!.headers["x-traces-client"]).toBe(
      `cli/${TEST_CLIENT.version} redact/${REDACTOR_VERSION.replace(/^redact@/, "")}`,
    );
  });

  it("maps 401 without a refresh path to UnauthorizedError and missing creds to NotLoggedInError", async () => {
    const { fetch } = mockFetch({
      [`GET ${API}/api/v1/me`]: () =>
        json(401, { error: { code: "unauthorized", message: "nope" } }),
    });
    const s = await store();
    const auth = new AuthManager(API, s, { env: {}, fetch });
    const client = new ApiClient({ baseUrl: API, client: TEST_CLIENT, fetch, tokens: auth });
    await expect(client.get("/me")).rejects.toBeInstanceOf(NotLoggedInError);
    await s.save(API, { kind: "api_key", apiKey: "ak" });
    const err = (await client.get("/me").catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(err.message).toMatch(/Run `traces login` again/);

    // With TRACES_TOKEN, `traces login` wouldn't help: the hint says to replace the key.
    const envAuth = new AuthManager(API, s, { env: { TRACES_TOKEN: "ak_env" }, fetch });
    const envClient = new ApiClient({ baseUrl: API, client: TEST_CLIENT, fetch, tokens: envAuth });
    const envErr = (await envClient.get("/me").catch((e: unknown) => e)) as Error;
    expect(envErr).toBeInstanceOf(UnauthorizedError);
    expect(envErr.message).toMatch(/TRACES_TOKEN/);
    expect(envErr.message).not.toMatch(/traces login/);
  });

  it("explains 426 upgrade_required", async () => {
    const { fetch } = mockFetch({
      [`GET ${API}/api/v1/me`]: () =>
        json(426, {
          error: { code: "upgrade_required", message: "redactor 0.1.0 has a known bug" },
        }),
    });
    const auth = new AuthManager(API, await store(), { env: { TRACES_TOKEN: "env-key" }, fetch });
    const client = new ApiClient({ baseUrl: API, client: TEST_CLIENT, fetch, tokens: auth });
    const err = (await client.get("/me").catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UpgradeRequiredError);
    expect(err.message).toContain("redactor 0.1.0 has a known bug");
    expect(err.message).toContain("@traces-host/cli@latest");
  });

  it("TRACES_TOKEN overrides stored credentials", async () => {
    const s = await store();
    await s.save(API, { kind: "api_key", apiKey: "stored" });
    const auth = new AuthManager(API, s, { env: { TRACES_TOKEN: "from-env" } });
    expect(await auth.getToken()).toBe("from-env");
    expect((await auth.status()).source).toBe("env");
  });

  it("logout revokes OAuth tokens (best effort) and deletes them", async () => {
    const { fetch, calls } = mockFetch({
      [`POST ${CLERK}/oauth/token/revoke`]: () => new Response("", { status: 200 }),
    });
    const s = await store();
    await s.save(API, oauthCreds());
    const auth = new AuthManager(API, s, { env: {}, fetch });
    const r = await auth.logout();
    expect(r).toEqual({ hadCredentials: true, revoked: true, kind: "oauth" });
    expect(calls.map((x) => formBody(x).token_type_hint)).toEqual([
      "refresh_token",
      "access_token",
    ]);
    expect(await s.load(API)).toBeNull();
  });
});

describe("plain http API URLs", () => {
  it("accepts http only for loopback hosts", () => {
    for (const url of [
      "http://localhost:3000",
      "http://LOCALHOST",
      "http://app.localhost:3000/",
      "http://127.0.0.1:3000",
      "http://127.1.2.3",
      "http://127.1",
      "http://[::1]:3000",
    ])
      expect(() => normalizeBaseUrl(url), url).not.toThrow();
    expect(normalizeBaseUrl("http://127.1:3000/")).toBe("http://127.0.0.1:3000");
    for (const url of [
      "http://traces.host",
      "http://192.168.1.10:3000",
      "http://10.0.0.1",
      "http://localhost.evil.test",
      "http://127.0.0.1.nip.io",
      "http://[::ffff:127.0.0.1]",
      "http://0.0.0.0",
    ])
      expect(() => normalizeBaseUrl(url), url).toThrow(/plain http/);
    expect(normalizeBaseUrl("https://traces.host/")).toBe("https://traces.host");
  });

  it("allows any http host only when explicitly asked", () => {
    expect(normalizeBaseUrl("http://dev.example:8080", { allowInsecureHttp: true })).toBe(
      "http://dev.example:8080",
    );
    expect(() => new ApiClient({ baseUrl: "http://dev.example", client: TEST_CLIENT })).toThrow(
      /plain http/,
    );
    expect(
      new ApiClient({ baseUrl: "http://dev.example", client: TEST_CLIENT, allowInsecureHttp: true })
        .baseUrl,
    ).toBe("http://dev.example");
  });

  it("createContext honours TRACES_ALLOW_INSECURE_HTTP=1 and nothing else", async () => {
    const dir = await tempDir();
    const paths = {
      configDir: dir,
      stateDir: dir,
      cacheDir: dir,
      redactConfig: `${dir}/redact.toml`,
      credentials: `${dir}/credentials.json`,
      uploadsState: `${dir}/uploads.json`,
      summaryCache: `${dir}/summaries.json`,
      modelsDir: `${dir}/models`,
    };
    const make = (env: Record<string, string>) =>
      createContext({ client: TEST_CLIENT, api: "http://dev.example", env, paths, keyring: null });
    expect(() => make({})).toThrow(/plain http/);
    expect(() => make({ TRACES_ALLOW_INSECURE_HTTP: "true" })).toThrow(/plain http/);
    expect(make({ TRACES_ALLOW_INSECURE_HTTP: "1" }).client.baseUrl).toBe("http://dev.example");
    expect(isLoopbackHost("localhost")).toBe(true);
  });
});
