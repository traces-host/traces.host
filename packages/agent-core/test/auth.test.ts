import { describe, expect, it } from "vitest";
import { createAuthClient } from "../src/auth.js";
import { DeviceLoginError } from "../src/errors.js";
import { apiError, FakeServer, jsonResponse, makeApi, T0 } from "./helpers.js";

const START = {
  deviceCode: "dev_secret_code",
  userCode: "BCDF-GHJK",
  verificationUri: "https://traces.test/cli/device",
  verificationUriComplete: "https://traces.test/cli/device?code=BCDF-GHJK",
  interval: 5,
  expiresIn: 900,
};

function setup(polls: Array<() => Response>, opts: { key?: string | null } = {}) {
  let now = T0;
  const sleeps: number[] = [];
  let logins = 0;
  const identities: string[] = [];
  let unauthorized = 0;
  const server = new FakeServer()
    .on("POST /api/v1/cli/device/start", () => jsonResponse(201, START))
    .on("POST /api/v1/cli/device/poll", () => {
      const next = polls.shift();
      if (!next) throw new Error("unexpected poll");
      return next();
    })
    .on("GET /api/v1/me", () =>
      jsonResponse(200, {
        id: "u_1",
        username: "octo-dev",
        displayName: null,
        avatarUrl: null,
        reputation: 0,
        role: "user",
        canVote: false,
        tosAcceptedAt: null,
      }),
    );
  const auth = createAuthClient({
    api: makeApi(server, { now: () => now, onUnauthorized: () => unauthorized++, key: opts.key }),
    now: () => now,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason;
      sleeps.push(ms);
      now += ms;
    },
    onLogin: () => logins++,
    onIdentity: (u) => identities.push(u),
  });
  return {
    server,
    auth,
    sleeps,
    logins: () => logins,
    identities,
    unauthorized: () => unauthorized,
  };
}

describe("device login", () => {
  it("starts the fallback device flow identifying as Traces Code and polls until approved", async () => {
    const s = setup([
      () => jsonResponse(200, { status: "pending" }),
      () => jsonResponse(200, { status: "slow_down" }),
      () => jsonResponse(200, { status: "approved", apiKey: "th_new_key" }),
    ]);
    const login = await s.auth.startDeviceLogin();
    expect(login.userCode).toBe("BCDF-GHJK");
    expect(login.verificationUrl).toBe(START.verificationUriComplete);
    expect(login.expiresAt.getTime()).toBe(T0 + 900_000);

    const start = s.server.requests[0]!;
    expect(start.headers.authorization).toBeUndefined();
    expect(start.headers["x-traces-client"]).toMatch(/^traces-code\/1\.2\.3 redact\//);
    expect(start.headers["user-agent"]).toBe("traces-code/1.2.3");
    expect(start.json).toEqual({});

    expect(await login.wait()).toEqual({ apiKey: "th_new_key" });
    expect(s.sleeps).toEqual([5000, 5000, 10000]);
    expect(s.server.requests.filter((r) => r.path.endsWith("/poll")).map((r) => r.json)).toEqual([
      { deviceCode: "dev_secret_code" },
      { deviceCode: "dev_secret_code" },
      { deviceCode: "dev_secret_code" },
    ]);
    expect(s.logins()).toBe(1);
  });

  it("keeps polling through rate limits and server errors", async () => {
    const s = setup([
      () => apiError(429, "rate_limited", "slow"),
      () => apiError(502, "internal", "bad gateway"),
      () => jsonResponse(200, { status: "approved", apiKey: "th_k" }),
    ]);
    const login = await s.auth.startDeviceLogin();
    expect(await login.wait()).toEqual({ apiKey: "th_k" });
    expect(s.sleeps).toEqual([5000, 10000, 10000]);
  });

  it("rejects with 'denied' when the request is denied", async () => {
    const s = setup([() => jsonResponse(200, { status: "denied" })]);
    const login = await s.auth.startDeviceLogin();
    const err = await login.wait().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceLoginError);
    expect((err as DeviceLoginError).code).toBe("denied");
    expect(s.logins()).toBe(0);
  });

  it("rejects with 'expired' when the server or the clock says the code expired", async () => {
    const s = setup([() => jsonResponse(200, { status: "expired" })]);
    const err = await (await s.auth.startDeviceLogin()).wait().catch((e: unknown) => e);
    expect((err as DeviceLoginError).code).toBe("expired");

    const pending = Array.from(
      { length: 400 },
      () => () => jsonResponse(200, { status: "pending" }),
    );
    const s2 = setup(pending);
    const err2 = await (await s2.auth.startDeviceLogin()).wait().catch((e: unknown) => e);
    expect((err2 as DeviceLoginError).code).toBe("expired");
    expect(s2.sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(900_000);
  });

  it("rejects with 'cancelled' when the signal aborts", async () => {
    const s = setup([() => jsonResponse(200, { status: "pending" })]);
    const login = await s.auth.startDeviceLogin();
    const ctrl = new AbortController();
    ctrl.abort();
    const err = await login.wait(ctrl.signal).catch((e: unknown) => e);
    expect((err as DeviceLoginError).code).toBe("cancelled");
  });
});

describe("whoami", () => {
  it("returns the username and reports it as an identity hint", async () => {
    const s = setup([]);
    expect(await s.auth.whoami()).toEqual({ username: "octo-dev" });
    expect(s.identities).toEqual(["octo-dev"]);
    expect(s.server.requests[0]?.headers.authorization).toBe("Bearer th_key_123");
  });

  it("returns null when signed out, without calling the server", async () => {
    const s = setup([], { key: null });
    expect(await s.auth.whoami()).toBeNull();
    expect(s.server.requests).toHaveLength(0);
  });

  it("returns null and calls onUnauthorized when the key is rejected", async () => {
    const s = setup([]);
    s.server.on("GET /api/v1/me", () => apiError(401, "unauthorized", "revoked"));
    expect(await s.auth.whoami()).toBeNull();
    expect(s.unauthorized()).toBe(1);
  });
});
