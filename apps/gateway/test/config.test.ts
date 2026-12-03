import { describe, expect, it } from "vitest";
import { DEFAULT_GATEWAY_CONFIG, loadGatewayEnv } from "../src/config.js";

const KEY = Buffer.alloc(32, 3).toString("base64");

describe("loadGatewayEnv", () => {
  it("needs no bucket variables and applies defaults", () => {
    const env = loadGatewayEnv({
      DATABASE_URL: "postgres://localhost/traces",
      AGENT_TOKEN_SECRET: "a".repeat(32),
      SECRETS_ENCRYPTION_KEY: KEY,
    });
    expect(env.port).toBe(8080);
    expect(env.logLevel).toBe("info");
    expect(env.gateway).toEqual({
      ...DEFAULT_GATEWAY_CONFIG,
      tokenSecret: "a".repeat(32),
      minAgentVersion: "0.0.0",
    });
    expect(env.secretBox.open(env.secretBox.seal("x"))).toBe("x");
  });

  it("reads optional variables", () => {
    const env = loadGatewayEnv({
      DATABASE_URL: "postgres://localhost/traces",
      AGENT_TOKEN_SECRET: "a".repeat(40),
      SECRETS_ENCRYPTION_KEY: KEY,
      MIN_AGENT_VERSION: "0.3.1",
      PORT: "9000",
      LOG_LEVEL: "debug",
      GATEWAY_USER_REQUESTS_PER_MINUTE: "30",
    });
    expect(env).toMatchObject({ port: 9000, logLevel: "debug" });
    expect(env.gateway.minAgentVersion).toBe("0.3.1");
    expect(env.gateway.userRequestsPerMinute).toBe(30);
    expect(DEFAULT_GATEWAY_CONFIG.userRequestsPerMinute).toBeNull();
  });

  it("lists every invalid variable at once", () => {
    expect(() =>
      loadGatewayEnv({
        AGENT_TOKEN_SECRET: "short",
        SECRETS_ENCRYPTION_KEY: "dG9vIHNob3J0",
        MIN_AGENT_VERSION: "1.0",
        PORT: "http",
        LOG_LEVEL: "loud",
        GATEWAY_USER_REQUESTS_PER_MINUTE: "0",
      }),
    ).toThrow(
      /DATABASE_URL[\s\S]*AGENT_TOKEN_SECRET[\s\S]*SECRETS_ENCRYPTION_KEY[\s\S]*MIN_AGENT_VERSION[\s\S]*PORT[\s\S]*GATEWAY_USER_REQUESTS_PER_MINUTE[\s\S]*LOG_LEVEL/,
    );
  });
});
