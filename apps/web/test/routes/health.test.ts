import type { TestContext } from "@traces-host/core-server/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { GET as health } from "@/app/api/health/route";
import { call, setup, teardown } from "../helpers";

let t: TestContext | undefined;
afterEach(async () => {
  await teardown(t);
  t = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/health", () => {
  it("returns 200 when the services are configured", async () => {
    t = await setup();
    const r = await call(health, "/api/health");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    expect(r.headers.get("cache-control")).toBe("private, no-store");
  });

  it("returns 503 without details when the environment is invalid", async () => {
    // No injected services: getServices() builds from env, and loadConfig() rejects it
    // before any connection is attempted.
    vi.stubEnv("DATABASE_URL", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await call(health, "/api/health");
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ ok: false });
  });

  it("returns 503 when a web setting is malformed", async () => {
    t = await setup();
    vi.stubEnv("APP_URL", "not a url");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await call(health, "/api/health");
    expect(r.status).toBe(503);
  });

  it("returns 503 for a test Clerk key in production (§I11)", async () => {
    t = await setup();
    vi.stubEnv("RAILWAY_ENVIRONMENT", "production");
    vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "production");
    vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_live_Y2xlcmsudHJhY2VzLmhvc3Qk");
    vi.stubEnv("CLERK_SECRET_KEY", "sk_live_abc");
    vi.stubEnv("CLERK_WEBHOOK_SIGNING_SECRET", "whsec_abc");
    expect((await call(health, "/api/health")).status).toBe(200);
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_abc");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call(health, "/api/health")).status).toBe(503);
  });
});
