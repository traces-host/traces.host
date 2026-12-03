import type { TestContext } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { adminAction } from "@/app/admin/actions";
import { GET as cliConfig } from "@/app/api/v1/cli/config/route";
import { POST as createCollection } from "@/app/api/v1/collections/route";
import { GET as me } from "@/app/api/v1/me/route";
import { POST as acceptTerms } from "@/app/api/v1/me/terms/route";
import { IDLE } from "@/server/actions";
import { call, createUser, setup, teardown, userAndSignIn } from "../helpers";
import {
  CLI_OAUTH,
  clerkUsers,
  resetClerk,
  signInAs,
  signInWithOAuth,
  signInWithOrgKey,
} from "../mocks/clerk-server";

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
  vi.unstubAllEnvs();
});

describe("authentication", () => {
  it("rejects anonymous requests to /me with 401", async () => {
    const r = await call(me, "/api/v1/me");
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe("unauthorized");
  });

  it.each(["session_token", "oauth_token", "api_key"] as const)(
    "accepts a %s",
    async (tokenType) => {
      await userAndSignIn(t, "octocat", tokenType, { acceptedTerms: false });
      const r = await call(me, "/api/v1/me");
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({
        username: "octocat",
        role: "user",
        tosAcceptedAt: null,
        termsAccepted: false,
      });
      expect(typeof r.body.canVote).toBe("boolean");
    },
  );

  it("accepts OAuth tokens only from the traces CLI's OAuth app, with the profile scope", async () => {
    await createUser(t, "octocat");
    signInWithOAuth("clerk_octocat", CLI_OAUTH);
    expect((await call(me, "/api/v1/me")).status).toBe(200);
    signInWithOAuth("clerk_octocat", { ...CLI_OAUTH, clientId: "oauth_other_app" });
    expect((await call(me, "/api/v1/me")).status).toBe(401);
    signInWithOAuth("clerk_octocat", { ...CLI_OAUTH, scopes: ["email"] });
    expect((await call(me, "/api/v1/me")).status).toBe(401);
    signInWithOAuth("clerk_octocat", { clientId: null, scopes: null });
    expect((await call(me, "/api/v1/me")).status).toBe(401);
  });

  it("rejects every OAuth token while CLERK_OAUTH_CLIENT_ID is unset", async () => {
    await createUser(t, "octocat");
    vi.stubEnv("CLERK_OAUTH_CLIENT_ID", "");
    signInWithOAuth("clerk_octocat", { ...CLI_OAUTH, clientId: "" });
    expect((await call(me, "/api/v1/me")).status).toBe(401);
    signInWithOAuth("clerk_octocat", CLI_OAUTH);
    expect((await call(me, "/api/v1/me")).status).toBe(401);
    // API keys (the fallback device flow) still work.
    signInAs("clerk_octocat", "api_key");
    expect((await call(me, "/api/v1/me")).status).toBe(200);
  });

  it("does not accept organization-scoped API keys", async () => {
    signInWithOrgKey("org_123");
    expect((await call(me, "/api/v1/me")).status).toBe(401);
  });

  it("returns 403 for banned users", async () => {
    const admin = await createUser(t, "admin", { admin: true });
    const u = await userAndSignIn(t, "spammer");
    await t.services.moderation.ban(u.id, { userId: admin.id, role: "admin" }, "spam");
    const r = await call(me, "/api/v1/me");
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("forbidden");
  });

  it("creates the local user from Clerk when the webhook has not arrived yet", async () => {
    clerkUsers.set("clerk_late", {
      id: "clerk_late",
      username: "latecomer",
      first_name: "Late",
      image_url: "https://img.test/late.png",
      external_accounts: [
        { provider: "oauth_github", provider_user_id: "424242", username: "latecomer" },
      ],
      public_metadata: {},
    });
    signInAs("clerk_late", "oauth_token");
    const r = await call(me, "/api/v1/me");
    expect(r.status).toBe(200);
    expect(r.body.username).toBe("latecomer");
    expect(await t.services.users.getByClerkId("clerk_late")).not.toBeNull();
  });

  it("grants admin through ADMIN_GITHUB_IDS", async () => {
    const u = await userAndSignIn(t, "boss");
    vi.stubEnv("ADMIN_GITHUB_IDS", `1, ${u.githubId}`);
    const r = await call(me, "/api/v1/me");
    expect(r.body.role).toBe("admin");
  });

  it.each(["oauth_token", "api_key"] as const)(
    "still reports an admin's real role on /me with a %s",
    async (tokenType) => {
      await userAndSignIn(t, "root", tokenType, { admin: true });
      const r = await call(me, "/api/v1/me");
      expect(r.status).toBe(200);
      expect(r.body.role).toBe("admin");
    },
  );

  it("blocks cross-site cookie mutations but not bearer-token ones", async () => {
    await userAndSignIn(t, "octocat", "session_token");
    const crossSite = await call(createCollection, "/api/v1/collections", {
      method: "POST",
      body: { title: "x" },
      headers: { "sec-fetch-site": "cross-site", origin: "https://evil.test" },
    });
    expect(crossSite.status).toBe(403);
    const sameOrigin = await call(createCollection, "/api/v1/collections", {
      method: "POST",
      body: { title: "x" },
      headers: { "sec-fetch-site": "same-origin", origin: "https://traces.test" },
    });
    expect(sameOrigin.status).toBe(201);

    signInAs("clerk_octocat", "api_key");
    const bearer = await call(createCollection, "/api/v1/collections", {
      method: "POST",
      body: { title: "y" },
      headers: { origin: "https://elsewhere.test" },
    });
    expect(bearer.status).toBe(201);
  });
});

describe("admin actions", () => {
  const ban = (username: string) => {
    const f = new FormData();
    f.set("op", "ban");
    f.set("username", username);
    f.set("note", "spam");
    return adminAction(IDLE, f);
  };

  it.each(["oauth_token", "api_key"] as const)("refuse an admin's %s", async (tokenType) => {
    await userAndSignIn(t, "root", tokenType, { admin: true });
    const target = await createUser(t, "spammer");
    expect(await ban("spammer")).toEqual({
      status: "error",
      error: "This action requires a browser session",
    });
    expect((await t.services.users.getById(target.id))?.bannedAt).toBeNull();
  });

  it("refuse a bearer token even when ADMIN_GITHUB_IDS grants admin", async () => {
    const u = await userAndSignIn(t, "boss", "api_key");
    vi.stubEnv("ADMIN_GITHUB_IDS", u.githubId ?? "");
    await createUser(t, "spammer");
    expect(await ban("spammer")).toMatchObject({ status: "error" });
  });

  it("accept an admin's browser session and refuse a non-admin's", async () => {
    await userAndSignIn(t, "member");
    const target = await createUser(t, "spammer");
    expect(await ban("spammer")).toEqual({ status: "error", error: "Admin only" });

    await userAndSignIn(t, "root", "session_token", { admin: true });
    expect(await ban("spammer")).toMatchObject({ status: "ok" });
    expect((await t.services.users.getById(target.id))?.bannedAt).not.toBeNull();
  });
});

describe("client version gate", () => {
  it("answers 426 to outdated CLIs with the minimum versions", async () => {
    await userAndSignIn(t, "octocat", "oauth_token");
    const r = await call(me, "/api/v1/me", {
      headers: { "x-traces-client": "cli/0.1.9 redact/0.1.0" },
    });
    expect(r.status).toBe(426);
    expect(r.body.error.code).toBe("upgrade_required");
    expect(r.body.error.details).toEqual({ minCliVersion: "0.2.0", minRedactorVersion: "0.1.0" });
  });

  it("rejects an outdated redactor even with a current CLI", async () => {
    vi.stubEnv("MIN_REDACTOR_VERSION", "1.0.0");
    const r = await call(me, "/api/v1/me", {
      headers: { "x-traces-client": "cli/0.2.0 redact/0.9.0" },
    });
    expect(r.status).toBe(426);
  });

  it("lets current clients and browsers through", async () => {
    await userAndSignIn(t, "octocat", "oauth_token");
    const current = await call(me, "/api/v1/me", {
      headers: { "x-traces-client": "cli/0.2.0 redact/0.1.0" },
    });
    expect(current.status).toBe(200);
    const browser = await call(me, "/api/v1/me");
    expect(browser.status).toBe(200);
  });
});

describe("POST /me/terms", () => {
  it("records acceptance of the current version and refuses stale ones", async () => {
    await userAndSignIn(t, "octocat", "api_key", { acceptedTerms: false });
    const before = await call(me, "/api/v1/me");
    expect(before.body.termsAccepted).toBe(false);
    const version = before.body.termsVersion as string;

    const stale = await call(acceptTerms, "/api/v1/me/terms", {
      method: "POST",
      body: { version: "1999-01-01" },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toMatchObject({ reason: "terms_outdated" });

    const ok = await call(acceptTerms, "/api/v1/me/terms", { method: "POST", body: { version } });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ termsAccepted: true, tosVersion: version });
    expect(typeof ok.body.tosAcceptedAt).toBe("string");
  });

  it("rejects banned users", async () => {
    const u = await userAndSignIn(t, "octocat", "api_key", { acceptedTerms: false });
    const admin = await createUser(t, "root", { admin: true });
    await t.services.moderation.ban(u.id, { userId: admin.id, role: "admin" }, "abuse");
    const r = await call(acceptTerms, "/api/v1/me/terms", {
      method: "POST",
      body: { version: "x" },
    });
    expect(r.status).toBe(403);
  });
});

describe("GET /cli/config", () => {
  it("is public, cacheable and skips the version gate", async () => {
    const r = await call(cliConfig, "/api/v1/cli/config", {
      headers: { "x-traces-client": "cli/0.0.1 redact/0.0.1" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      clerkFrontendApi: "https://clerk.traces.test",
      oauthClientId: "oauth_client_test",
      deviceGrant: false,
      minCliVersion: "0.2.0",
      minRedactorVersion: "0.1.0",
    });
    expect(r.body.maxUploadBytes).toBeGreaterThan(0);
    expect(r.headers.get("cache-control")).toContain("max-age");
  });

  it("reports the device grant switch", async () => {
    vi.stubEnv("CLERK_DEVICE_GRANT", "true");
    const r = await call(cliConfig, "/api/v1/cli/config");
    expect(r.body.deviceGrant).toBe(true);
  });
});
