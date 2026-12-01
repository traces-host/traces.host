import { TOKEN_ROUTE, verifyToken } from "@traces-host/agent-protocol";
import { RATE_LIMITS, schema } from "@traces-host/core-server";
import { gzipTrace, sourceKey, type TestContext } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { POST as mintToken } from "@/app/api/v1/agent/token/route";
import { GET as me } from "@/app/api/v1/me/route";
import { POST as createUpload } from "@/app/api/v1/uploads/route";
import { call, makeTrace, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk, signOut } from "../mocks/clerk-server";

const SECRET = "s".repeat(48);
const GATEWAY = "https://gw.traces.test";

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
  vi.unstubAllEnvs();
});

function configure() {
  vi.stubEnv("AGENT_TOKEN_SECRET", SECRET);
  vi.stubEnv("GATEWAY_URL", `${GATEWAY}/`);
}

describe("POST /api/v1/agent/token", () => {
  it("is the route the agent protocol names", () => {
    expect(TOKEN_ROUTE).toBe("/api/v1/agent/token");
  });

  it("requires a signed-in user", async () => {
    configure();
    signOut();
    const r = await call(mintToken, TOKEN_ROUTE, { method: "POST" });
    expect(r.status).toBe(401);
  });

  it("answers 503 until the secret and gateway URL are configured", async () => {
    await userAndSignIn(t, "octocat", "api_key");
    const none = await call(mintToken, TOKEN_ROUTE, { method: "POST" });
    expect(none.status).toBe(503);
    expect(none.body.error.code).toBe("service_unavailable");
    expect(none.body.error.message).toMatch(/not configured/);

    vi.stubEnv("AGENT_TOKEN_SECRET", SECRET);
    const noGateway = await call(mintToken, TOKEN_ROUTE, { method: "POST" });
    expect(noGateway.status).toBe(503);

    vi.stubEnv("AGENT_TOKEN_SECRET", "");
    vi.stubEnv("GATEWAY_URL", GATEWAY);
    const noSecret = await call(mintToken, TOKEN_ROUTE, { method: "POST" });
    expect(noSecret.status).toBe(503);
  });

  it("mints a verifiable, uncacheable token for the user", async () => {
    configure();
    const user = await userAndSignIn(t, "octocat", "api_key");
    const r = await call(mintToken, TOKEN_ROUTE, {
      method: "POST",
      headers: { "x-traces-client": "traces-code/0.1.0" },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(r.body).sort()).toEqual(
      ["expiresAt", "gatewayUrl", "signingSecret", "token"].sort(),
    );
    expect(r.body.gatewayUrl).toBe(GATEWAY);
    expect(r.body.token).toMatch(/^tc1\./);
    expect(r.body.signingSecret).toMatch(/^[A-Za-z0-9_-]+$/);
    const v = await verifyToken(SECRET, r.body.token);
    expect(v).toMatchObject({ ok: true, payload: { sub: user.id, v: 1 } });
    if (v.ok) expect(new Date(r.body.expiresAt).getTime()).toBe(v.payload.exp * 1000);
    expect((await verifyToken("x".repeat(48), r.body.token)).ok).toBe(false);
  });

  it("rate-limits mints per user", async () => {
    configure();
    const user = await userAndSignIn(t, "octocat", "api_key");
    await t.services.rateLimit.consume(
      `agent-token:${user.id}`,
      RATE_LIMITS.agentToken.capacity,
      RATE_LIMITS.agentToken,
    );
    const r = await call(mintToken, TOKEN_ROUTE, { method: "POST" });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBeTruthy();
  });

  it("rejects a secret shorter than 32 bytes as a configuration error", async () => {
    vi.stubEnv("AGENT_TOKEN_SECRET", "too-short");
    vi.stubEnv("GATEWAY_URL", GATEWAY);
    await userAndSignIn(t, "octocat", "api_key");
    const r = await call(mintToken, TOKEN_ROUTE, { method: "POST" });
    expect(r.status).toBe(500);
  });
});

describe("Traces Code version gate", () => {
  it("answers 426 to outdated agents with the minimum versions", async () => {
    vi.stubEnv("MIN_AGENT_VERSION", "0.3.0");
    configure();
    await userAndSignIn(t, "octocat", "api_key");
    const r = await call(mintToken, TOKEN_ROUTE, {
      method: "POST",
      headers: { "x-traces-client": "traces-code/0.2.9 redact/0.1.0" },
    });
    expect(r.status).toBe(426);
    expect(r.body.error.code).toBe("upgrade_required");
    expect(r.body.error.message).toMatch(/Traces Code/);
    expect(r.body.error.details).toEqual({ minAgentVersion: "0.3.0", minRedactorVersion: "0.1.0" });

    const outdatedRedactor = await call(me, "/api/v1/me", {
      headers: { "x-traces-client": "traces-code/0.3.0 redact/0.0.9" },
    });
    expect(outdatedRedactor.status).toBe(426);
  });

  it("lets current agents through and never applies the CLI minimum to them", async () => {
    vi.stubEnv("MIN_AGENT_VERSION", "0.3.0");
    vi.stubEnv("MIN_CLI_VERSION", "9.0.0");
    await userAndSignIn(t, "octocat", "api_key");
    const r = await call(me, "/api/v1/me", {
      headers: { "x-traces-client": "traces-code/0.3.0 redact/0.1.0" },
    });
    expect(r.status).toBe(200);
  });

  it("treats prerelease and development builds as their release, like the gateway", async () => {
    vi.stubEnv("MIN_AGENT_VERSION", "0.3.0");
    await userAndSignIn(t, "octocat", "api_key");
    for (const v of ["0.3.0-local", "0.3.0-beta.1", "0.3.0+abc"]) {
      const r = await call(me, "/api/v1/me", {
        headers: { "x-traces-client": `traces-code/${v}` },
      });
      expect(r.status).toBe(200);
    }
    const older = await call(me, "/api/v1/me", {
      headers: { "x-traces-client": "traces-code/0.2.9-local" },
    });
    expect(older.status).toBe(426);
    const malformed = await call(me, "/api/v1/me", {
      headers: { "x-traces-client": "traces-code/local" },
    });
    expect(malformed.status).toBe(426);
  });

  it("lets source runs (0.0.0-local) through the default minimum", async () => {
    await userAndSignIn(t, "octocat", "api_key");
    const r = await call(me, "/api/v1/me", {
      headers: { "x-traces-client": "traces-code/0.0.0-local" },
    });
    expect(r.status).toBe(200);
  });

  it("defaults MIN_AGENT_VERSION to 0.0.0", async () => {
    await userAndSignIn(t, "octocat", "api_key");
    const r = await call(me, "/api/v1/me", { headers: { "x-traces-client": "traces-code/0.0.1" } });
    expect(r.status).toBe(200);
  });
});

describe("Traces Code uploads", () => {
  it("come from the traces CLI and use its per-user and per-IP buckets", async () => {
    const user = await userAndSignIn(t, "octocat", "api_key");
    const { body: gz, sha256 } = gzipTrace(makeTrace({ agent: "traces-code" }));
    const r = await call(createUpload, "/api/v1/uploads", {
      method: "POST",
      headers: { "x-traces-client": "cli/0.3.0 redact/0.3.2", "x-forwarded-for": "203.0.113.7" },
      body: {
        agent: "traces-code",
        sourceKeyHash: sourceKey("traces-code:ses_root"),
        sizeBytes: gz.length,
        sha256,
      },
    });
    expect(r.status).toBe(201);
    const keys = (await t.db.select().from(schema.rateLimits)).map((b) => b.key).sort();
    expect(keys).toEqual([`ip:upload:203.0.113.7`, `upload:${user.id}`].sort());
  });
});
