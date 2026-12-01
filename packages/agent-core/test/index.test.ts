import { describe, expect, it } from "vitest";
import { createAgentCore } from "../src/index.js";
import { FakeServer, jsonResponse, T0 } from "./helpers.js";

const GW = "https://gw.traces.test";

function server(): FakeServer {
  let minted = 0;
  return new FakeServer()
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
    )
    .on("POST /api/v1/agent/token", () => {
      minted++;
      return jsonResponse(200, {
        token: `tc1.token${minted}.mac`,
        signingSecret: `secret-${minted}`,
        expiresAt: new Date(T0 + 3600_000).toISOString(),
        gatewayUrl: GW,
      });
    });
}

describe("createAgentCore", () => {
  it("exposes the contract surface", async () => {
    const core = createAgentCore({
      apiUrl: "https://traces.test",
      clientVersion: "1.2.3",
      getApiKey: async () => null,
      fetch: server().fetch,
    });
    expect(Object.keys(core).sort()).toEqual(["auth", "gateway"]);
    expect(typeof core.auth.startDeviceLogin).toBe("function");
    expect(typeof core.gateway.sign).toBe("function");
    expect(await core.auth.whoami()).toBeNull();
  });

  it("identifies as traces-code on web requests and drops the gateway token on a 401", async () => {
    const fake = server();
    let rejected = 0;
    const core = createAgentCore({
      apiUrl: "https://traces.test/",
      clientVersion: "1.2.3",
      getApiKey: async () => "th_key_123",
      onUnauthorized: () => rejected++,
      fetch: fake.fetch,
      now: () => new Date(T0),
    });
    expect(await core.auth.whoami()).toEqual({ username: "octo-dev" });
    const me = fake.requests[0]!;
    expect(me.url).toBe("https://traces.test/api/v1/me");
    expect(me.headers["x-traces-client"]).toBe("traces-code/1.2.3");

    expect(await core.gateway.inferUrl()).toBe(`${GW}/tc/1/infer`);
    fake.on("GET /api/v1/me", () =>
      jsonResponse(401, { error: { code: "unauthorized", message: "revoked" } }),
    );
    expect(await core.auth.whoami()).toBeNull();
    expect(rejected).toBe(1);
    await core.gateway.inferUrl();
    expect(fake.count("POST /api/v1/agent/token")).toBe(2);
  });
});
