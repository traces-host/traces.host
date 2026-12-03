import { describe, expect, it } from "vitest";
import { publicAppUrl } from "../../src/server/app-url";
import { webEnv } from "../../src/server/env";

describe("webEnv MIN_AGENT_VERSION", () => {
  it("defaults to 0.0.0 and trims the value", () => {
    expect(webEnv({}).MIN_AGENT_VERSION).toBe("0.0.0");
    expect(webEnv({ MIN_AGENT_VERSION: " 0.3.1 " }).MIN_AGENT_VERSION).toBe("0.3.1");
  });

  it("rejects a value the gateway would refuse to start with", () => {
    expect(() => webEnv({ MIN_AGENT_VERSION: "1.0" })).toThrow(
      /MIN_AGENT_VERSION: must be a semver/,
    );
  });
});

// docs/plans/BETA_READINESS_PLAN.md §I11
describe("webEnv version minimums", () => {
  it("checks MIN_CLI_VERSION and MIN_REDACTOR_VERSION as semver", () => {
    expect(webEnv({}).MIN_CLI_VERSION).toBe("0.0.0");
    expect(webEnv({ MIN_CLI_VERSION: " 0.2.1 ", MIN_REDACTOR_VERSION: "0.1.0" })).toMatchObject({
      MIN_CLI_VERSION: "0.2.1",
      MIN_REDACTOR_VERSION: "0.1.0",
    });
    expect(() => webEnv({ MIN_CLI_VERSION: "latest" })).toThrow(
      /MIN_CLI_VERSION: must be a semver/,
    );
    expect(() => webEnv({ MIN_REDACTOR_VERSION: "0.1" })).toThrow(
      /MIN_REDACTOR_VERSION: must be a semver/,
    );
  });
});

describe("webEnv Clerk keys and APP_URL", () => {
  const LIVE = {
    APP_URL: "https://traces.host",
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsudHJhY2VzLmhvc3Qk",
    CLERK_SECRET_KEY: "sk_live_abc",
    CLERK_WEBHOOK_SIGNING_SECRET: "whsec_abc",
  };
  const TEST_KEYS = {
    ...LIVE,
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk",
    CLERK_SECRET_KEY: "sk_test_abc",
  };

  it("accepts the CI build job's dummy values (no Railway, localhost, test keys)", () => {
    const env = webEnv({
      APP_URL: "http://localhost:3000",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_ZXhhbXBsZS5jbGVyay5hY2NvdW50cy5kZXYk",
      CLERK_SECRET_KEY: "sk_test_dummy",
      NEXT_TELEMETRY_DISABLED: "1",
    });
    expect(env.APP_URL).toBe("http://localhost:3000");
    // Unset off Railway: local development and tests.
    expect(webEnv({}).APP_URL).toBe("http://localhost:3000");
  });

  it("rejects keys in the wrong variable, without echoing them", () => {
    let message = "";
    try {
      webEnv({
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "sk_live_secret-value",
        CLERK_SECRET_KEY: "pk_live_x",
        CLERK_WEBHOOK_SIGNING_SECRET: "sk_live_y",
      });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(
      /NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: must start with pk_test_ or pk_live_/,
    );
    expect(message).toMatch(/CLERK_SECRET_KEY: must start with sk_test_ or sk_live_/);
    expect(message).toMatch(/CLERK_WEBHOOK_SIGNING_SECRET: must start with whsec_/);
    expect(message).not.toContain("secret-value");
  });

  it("on Railway, requires a public APP_URL and every Clerk key", () => {
    const staging = { RAILWAY_ENVIRONMENT: "staging", RAILWAY_ENVIRONMENT_NAME: "staging" };
    expect(webEnv({ ...staging, ...TEST_KEYS }).APP_URL).toBe("https://traces.host");
    expect(() => webEnv({ ...staging, ...TEST_KEYS, APP_URL: undefined })).toThrow(
      /APP_URL: must be set on Railway/,
    );
    expect(() => webEnv({ ...staging, ...TEST_KEYS, APP_URL: "http://localhost:3000" })).toThrow(
      /APP_URL: must be the public origin on Railway, not localhost/,
    );
    expect(() => webEnv({ ...staging, ...TEST_KEYS, APP_URL: "http://127.0.0.1:3000" })).toThrow(
      /APP_URL/,
    );
    expect(() => webEnv({ ...staging, ...TEST_KEYS, CLERK_WEBHOOK_SIGNING_SECRET: " " })).toThrow(
      /CLERK_WEBHOOK_SIGNING_SECRET: must be set on Railway/,
    );
    // RAILWAY_ENVIRONMENT_NAME alone also counts as Railway.
    expect(() =>
      webEnv({ RAILWAY_ENVIRONMENT_NAME: "staging", ...TEST_KEYS, APP_URL: undefined }),
    ).toThrow(/APP_URL/);
  });

  it("requires live Clerk keys only in production", () => {
    const production = {
      RAILWAY_ENVIRONMENT: "production",
      RAILWAY_ENVIRONMENT_NAME: "production",
    };
    expect(webEnv({ ...production, ...LIVE }).APP_URL).toBe("https://traces.host");
    expect(() => webEnv({ ...production, ...TEST_KEYS })).toThrow(
      /NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: must be a live key[\s\S]*CLERK_SECRET_KEY: must be a live key/,
    );
    expect(() => webEnv({ ...production, ...LIVE, CLERK_SECRET_KEY: "sk_test_abc" })).toThrow(
      /CLERK_SECRET_KEY: must be a live key/,
    );
    // Staging (and any other environment) may use test keys.
    expect(() =>
      webEnv({ RAILWAY_ENVIRONMENT: "staging", RAILWAY_ENVIRONMENT_NAME: "staging", ...TEST_KEYS }),
    ).not.toThrow();
  });
});

describe("publicAppUrl", () => {
  it("normalizes APP_URL and falls back to localhost without throwing", () => {
    expect(publicAppUrl({ APP_URL: "https://traces.host/" })).toBe("https://traces.host");
    expect(publicAppUrl({ APP_URL: " https://traces.host " })).toBe("https://traces.host");
    expect(publicAppUrl({})).toBe("http://localhost:3000");
    expect(publicAppUrl({ APP_URL: "not a url" })).toBe("http://localhost:3000");
    expect(publicAppUrl({ APP_URL: "ftp://traces.host" })).toBe("http://localhost:3000");
  });
});
