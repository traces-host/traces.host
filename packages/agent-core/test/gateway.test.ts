import { sessionKey, verifySignature } from "@traces-host/agent-protocol";
import { describe, expect, it, vi } from "vitest";
import { GatewayError, UnauthorizedError, UpgradeRequiredError } from "../src/errors.js";
import { CATALOG_TTL_MS, Gateway } from "../src/gateway.js";
import { silentLogger } from "../src/util.js";
import { deferred, FakeServer, jsonResponse, makeApi, T0 } from "./helpers.js";

const GW = "https://gw.traces.test";
const CATALOG = {
  models: [
    {
      id: "tc-sonnet",
      name: "Sonnet",
      description: null,
      contextWindow: 200000,
      maxOutputTokens: 64000,
      reasoning: true,
      vision: true,
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    },
  ],
  defaultModel: "tc-sonnet",
  enabled: true,
};

function setup(opts: { tokenTtlMs?: number } = {}) {
  let now = T0;
  let minted = 0;
  const server = new FakeServer();
  server.on("POST /api/v1/agent/token", () => {
    minted++;
    return jsonResponse(200, {
      token: `tc1.token${minted}.mac`,
      signingSecret: `secret-${minted}`,
      expiresAt: new Date(now + (opts.tokenTtlMs ?? 3600_000)).toISOString(),
      gatewayUrl: `${GW}/`,
    });
  });
  server.on("GET /tc/1/catalog", () => jsonResponse(200, CATALOG));
  server.on("GET /tc/1/usage", () =>
    jsonResponse(200, {
      enabled: true,
      blocked: false,
      windows: [{ kind: "5h", limitUsd: 5, spentUsd: 1.25, resetsAt: null }],
      credit: {
        balanceUsd: 2.5,
        debtUsd: 0,
        nextExpiry: { usd: 1, at: "2026-03-20T00:00:00.000Z" },
      },
    }),
  );
  let unauthorized = 0;
  const api = makeApi(server, { now: () => now, onUnauthorized: () => unauthorized++ });
  const gateway = new Gateway({
    api,
    clientVersion: "1.2.3",
    fetch: server.fetch,
    now: () => now,
    logger: silentLogger,
  });
  return {
    server,
    gateway,
    minted: () => minted,
    unauthorized: () => unauthorized,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
  };
}

describe("Gateway tokens", () => {
  it("fetches one token for concurrent callers and caches it", async () => {
    const s = setup();
    await Promise.all([s.gateway.inferUrl(), s.gateway.inferUrl(), s.gateway.inferUrl()]);
    await s.gateway.inferUrl();
    expect(s.minted()).toBe(1);
    expect(s.server.requests[0]?.headers.authorization).toBe("Bearer th_key_123");
    expect(await s.gateway.inferUrl()).toBe(`${GW}/tc/1/infer`);
  });

  it("refreshes the token 5 minutes before it expires", async () => {
    const s = setup();
    await s.gateway.inferUrl();
    s.advance(54 * 60_000);
    await s.gateway.inferUrl();
    expect(s.minted()).toBe(1);
    s.advance(60_001);
    await s.gateway.inferUrl();
    expect(s.minted()).toBe(2);
  });

  it("keeps using a still-valid token when an early refresh fails", async () => {
    const s = setup();
    await s.gateway.inferUrl();
    s.advance(56 * 60_000);
    s.server.on("POST /api/v1/agent/token", () =>
      jsonResponse(503, { error: { code: "internal", message: "down" } }),
    );
    const headers = await s.gateway.sign({
      method: "GET",
      url: `${GW}/x`,
      sessionId: null,
      body: "",
    });
    expect(headers.authorization).toBe("Bearer tc1.token1.mac");
  });

  it("surfaces a rejected key as UnauthorizedError and calls onUnauthorized", async () => {
    const s = setup();
    s.server.on("POST /api/v1/agent/token", () =>
      jsonResponse(401, { error: { code: "unauthorized", message: "bad key" } }),
    );
    await expect(s.gateway.inferUrl()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(s.unauthorized()).toBe(1);
  });

  it("reset() drops the cached token", async () => {
    const s = setup();
    await s.gateway.inferUrl();
    s.gateway.reset();
    await s.gateway.inferUrl();
    expect(s.minted()).toBe(2);
  });
});

describe("Gateway signing", () => {
  it("produces headers that verify with agent-protocol's verifySignature", async () => {
    const s = setup();
    const body = JSON.stringify({ model: "tc-sonnet", messages: [], stream: true });
    const headers = await s.gateway.sign({
      method: "post",
      url: `${GW}/tc/1/infer?beta=1`,
      sessionId: "ses_abc",
      body,
    });
    const session = await sessionKey("ses_abc");
    expect(headers).toMatchObject({
      authorization: "Bearer tc1.token1.mac",
      "x-tc-client": "traces-code/1.2.3",
      "x-tc-session": session,
      "x-tc-ts": String(Math.floor(T0 / 1000)),
    });
    const verified = await verifySignature(
      "secret-1",
      {
        method: "POST",
        pathAndQuery: "/tc/1/infer?beta=1",
        session,
        body,
        ts: headers["x-tc-ts"],
        signature: headers["x-tc-sig"],
      },
      { now: new Date(T0) },
    );
    expect(verified).toEqual({ ok: true });
    // A different body must not verify.
    const tampered = await verifySignature(
      "secret-1",
      {
        method: "POST",
        pathAndQuery: "/tc/1/infer?beta=1",
        session,
        body: `${body} `,
        ts: headers["x-tc-ts"],
        signature: headers["x-tc-sig"],
      },
      { now: new Date(T0) },
    );
    expect(tampered.ok).toBe(false);
  });

  it("signs an empty session for requests without one and accepts relative URLs", async () => {
    const s = setup();
    const bytes = new TextEncoder().encode("{}");
    const headers = await s.gateway.sign({
      method: "GET",
      url: "/tc/1/usage",
      sessionId: null,
      body: bytes,
    });
    expect(headers["x-tc-session"]).toBe("");
    const verified = await verifySignature(
      "secret-1",
      {
        method: "GET",
        pathAndQuery: "/tc/1/usage",
        session: "",
        body: bytes,
        ts: headers["x-tc-ts"],
        signature: headers["x-tc-sig"],
      },
      { now: new Date(T0) },
    );
    expect(verified.ok).toBe(true);
  });
});

describe("Gateway catalog and usage", () => {
  it("signs catalog requests and caches the catalog for 10 minutes", async () => {
    const s = setup();
    expect(await s.gateway.catalog()).toEqual(CATALOG);
    const req = s.server.requests.find((r) => r.path === "/tc/1/catalog")!;
    const verified = await verifySignature(
      "secret-1",
      {
        method: "GET",
        pathAndQuery: "/tc/1/catalog",
        session: "",
        body: "",
        ts: req.headers["x-tc-ts"],
        signature: req.headers["x-tc-sig"],
      },
      { now: new Date(T0) },
    );
    expect(verified.ok).toBe(true);
    s.advance(CATALOG_TTL_MS - 1);
    await s.gateway.catalog();
    expect(s.server.count("GET /tc/1/catalog")).toBe(1);
  });

  it("serves a stale catalog immediately and revalidates in the background", async () => {
    const s = setup();
    await s.gateway.catalog();
    s.advance(CATALOG_TTL_MS + 1);
    const updated = { ...CATALOG, defaultModel: "tc-opus" };
    const gate = deferred<void>();
    s.server.on("GET /tc/1/catalog", async () => {
      await gate.promise;
      return jsonResponse(200, updated);
    });
    expect((await s.gateway.catalog()).defaultModel).toBe("tc-sonnet");
    // A second stale read doesn't start another fetch.
    expect((await s.gateway.catalog()).defaultModel).toBe("tc-sonnet");
    gate.resolve();
    // Revalidation finishes after a few async hops (WebCrypto signing included); poll for it
    // instead of counting ticks so the test holds under parallel load.
    await vi.waitFor(async () => {
      expect((await s.gateway.catalog()).defaultModel).toBe("tc-opus");
    });
    expect(s.server.count("GET /tc/1/catalog")).toBe(2);
  });

  it("keeps serving the stale catalog when revalidation fails", async () => {
    const s = setup();
    await s.gateway.catalog();
    s.advance(CATALOG_TTL_MS + 1);
    s.server.on("GET /tc/1/catalog", () =>
      jsonResponse(503, {
        type: "error",
        error: { type: "overloaded_error", message: "no capacity" },
        tc: { code: "no_capacity" },
      }),
    );
    expect(await s.gateway.catalog()).toEqual(CATALOG);
    await new Promise((r) => setTimeout(r, 0));
    expect(await s.gateway.catalog()).toEqual(CATALOG);
  });

  it("fails the first catalog load with the gateway's error", async () => {
    const s = setup();
    s.server.on("GET /tc/1/catalog", () =>
      jsonResponse(503, {
        type: "error",
        error: { type: "overloaded_error", message: "Inference is switched off" },
        tc: { code: "inference_disabled" },
      }),
    );
    const err = (await s.gateway.catalog().catch((e: unknown) => e)) as GatewayError;
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.code).toBe("inference_disabled");
    expect(err.message).toBe("Inference is switched off");
  });

  it("re-mints the token once when the gateway answers 401", async () => {
    const s = setup();
    let calls = 0;
    s.server.on("GET /tc/1/catalog", () => {
      calls++;
      return calls === 1
        ? jsonResponse(401, {
            type: "error",
            error: { type: "authentication_error", message: "bad signature" },
            tc: { code: "bad_signature" },
          })
        : jsonResponse(200, CATALOG);
    });
    expect(await s.gateway.catalog()).toEqual(CATALOG);
    expect(s.minted()).toBe(2);
  });

  it("explains a 426 from the gateway as an outdated client", async () => {
    const s = setup();
    s.server.on("GET /tc/1/usage", () =>
      jsonResponse(426, {
        type: "error",
        error: { type: "invalid_request_error", message: "Update required" },
        tc: { code: "client_outdated", minVersion: "2.0.0" },
      }),
    );
    const err = await s.gateway.usage().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpgradeRequiredError);
    expect((err as Error).message).toContain("Update Traces Code");
  });

  it("returns usage and reset() drops the catalog", async () => {
    const s = setup();
    const usage = await s.gateway.usage();
    expect(usage.windows[0]?.spentUsd).toBe(1.25);
    expect(usage.credit).toEqual({
      balanceUsd: 2.5,
      debtUsd: 0,
      nextExpiry: { usd: 1, at: "2026-03-20T00:00:00.000Z" },
    });
    await s.gateway.catalog();
    s.gateway.reset();
    await s.gateway.catalog();
    expect(s.server.count("GET /tc/1/catalog")).toBe(2);
  });

  it("reports no credit when the gateway predates credit or sends a malformed one", async () => {
    const s = setup();
    const none = { balanceUsd: 0, debtUsd: 0, nextExpiry: null };
    s.server.on("GET /tc/1/usage", () =>
      jsonResponse(200, { enabled: true, blocked: false, windows: [] }),
    );
    expect((await s.gateway.usage()).credit).toEqual(none);
    s.server.on("GET /tc/1/usage", () =>
      jsonResponse(200, {
        enabled: true,
        blocked: false,
        windows: [],
        credit: { balanceUsd: "3", debtUsd: 0, nextExpiry: null },
      }),
    );
    expect((await s.gateway.usage()).credit).toEqual(none);
    s.server.on("GET /tc/1/usage", () =>
      jsonResponse(200, {
        enabled: true,
        blocked: false,
        windows: [],
        credit: { balanceUsd: 3, debtUsd: 0.5, nextExpiry: { usd: "1" } },
      }),
    );
    expect((await s.gateway.usage()).credit).toEqual({
      balanceUsd: 3,
      debtUsd: 0.5,
      nextExpiry: null,
    });
  });
});
