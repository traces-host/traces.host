import { createHash } from "node:crypto";
import type { TestContext } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { GET as authorize } from "@/app/oauth/authorize/route";
import { POST as token } from "@/app/oauth/token/route";
import { CODE_TTL_MS, resetRedeemedCodesForTesting } from "@/server/oauth";
import { BASE, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk, signOut } from "../mocks/clerk-server";

const CLIENT = {
  ERRORS_OAUTH_CLIENT_ID: "traces-errors",
  ERRORS_OAUTH_CLIENT_SECRET: "client-secret-0123456789abcdef0123456789",
  ERRORS_OAUTH_REDIRECT_URI: "https://errors.test/oauth/callback",
};
const VERIFIER = "verifier-0123456789abcdef0123456789abcdef0123456789";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  resetRedeemedCodesForTesting();
  for (const [k, v] of Object.entries(CLIENT)) vi.stubEnv(k, v);
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function authorizeUrl(overrides: Record<string, string | null> = {}): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT.ERRORS_OAUTH_CLIENT_ID,
    redirect_uri: CLIENT.ERRORS_OAUTH_REDIRECT_URI,
    state: "state-123",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
  });
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null) q.delete(k);
    else q.set(k, v);
  }
  return `${BASE}/oauth/authorize?${q}`;
}

async function getCode(): Promise<string> {
  const res = await authorize(new Request(authorizeUrl()));
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get("location")!);
  expect(location.origin + location.pathname).toBe(CLIENT.ERRORS_OAUTH_REDIRECT_URI);
  expect(location.searchParams.get("state")).toBe("state-123");
  return location.searchParams.get("code")!;
}

function tokenForm(fields: Record<string, string>): URLSearchParams {
  return new URLSearchParams({
    grant_type: "authorization_code",
    client_id: CLIENT.ERRORS_OAUTH_CLIENT_ID,
    client_secret: CLIENT.ERRORS_OAUTH_CLIENT_SECRET,
    redirect_uri: CLIENT.ERRORS_OAUTH_REDIRECT_URI,
    code_verifier: VERIFIER,
    ...fields,
  });
}

function exchange(fields: Record<string, string>): Promise<Response> {
  return token(
    new Request(`${BASE}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: tokenForm(fields),
    }),
  );
}

/** A form-encoded token request streamed in `chunks` without content-length; counts pulls. */
function chunkedExchange(chunks: Uint8Array[]) {
  const state = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= chunks.length) return controller.close();
      controller.enqueue(chunks[state.pulled++]!);
    },
  });
  const req = new Request(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    duplex: "half",
  } as RequestInit);
  expect(req.headers.get("content-length")).toBeNull();
  return { res: token(req), state };
}

describe("GET /oauth/authorize", () => {
  it("answers 404 while the client isn't configured or is malformed", async () => {
    for (const [k, v] of [
      ["ERRORS_OAUTH_CLIENT_SECRET", ""],
      ["ERRORS_OAUTH_CLIENT_SECRET", "too-short"],
      ["ERRORS_OAUTH_REDIRECT_URI", "https:///oauth/callback"],
      ["ERRORS_OAUTH_CLIENT_ID", ""],
    ] as const) {
      vi.stubEnv(k, v);
      expect((await authorize(new Request(authorizeUrl()))).status).toBe(404);
      expect((await exchange({ code: "x" })).status).toBe(404);
      vi.stubEnv(k, CLIENT[k]);
    }
  });

  it("refuses an unknown client or redirect URI without redirecting", async () => {
    await userAndSignIn(t, "boss", "session_token", { admin: true });
    const cases: Record<string, string | null>[] = [
      { client_id: "other" },
      { redirect_uri: "https://evil.test/oauth/callback" },
      { redirect_uri: `${CLIENT.ERRORS_OAUTH_REDIRECT_URI}/x` },
      { state: null },
    ];
    for (const bad of cases) {
      const res = await authorize(new Request(authorizeUrl(bad)));
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("requires PKCE S256", async () => {
    await userAndSignIn(t, "boss", "session_token", { admin: true });
    const cases: Record<string, string | null>[] = [
      { code_challenge_method: "plain" },
      { code_challenge: null },
      { code_challenge: "short" },
    ];
    for (const bad of cases) {
      const res = await authorize(new Request(authorizeUrl(bad)));
      const location = new URL(res.headers.get("location")!);
      expect(location.searchParams.get("error")).toBe("invalid_request");
      expect(location.searchParams.get("code")).toBeNull();
    }
  });

  it("sends signed-out visitors to sign-in and back", async () => {
    signOut();
    const res = await authorize(new Request(authorizeUrl()));
    expect(res.status).toBe(303);
    const location = res.headers.get("location")!;
    expect(location.startsWith("/sign-in?redirect_url=")).toBe(true);
    const back = decodeURIComponent(location.slice("/sign-in?redirect_url=".length));
    expect(back).toBe(authorizeUrl().replace(BASE, "https://traces.test"));
  });

  it("denies non-admins and API-key callers", async () => {
    await userAndSignIn(t, "pleb", "session_token");
    const res = await authorize(new Request(authorizeUrl()));
    const location = new URL(res.headers.get("location")!);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("state-123");
    expect(location.searchParams.get("code")).toBeNull();

    await userAndSignIn(t, "keyboss", "api_key", { admin: true });
    const viaKey = await authorize(new Request(authorizeUrl()));
    expect(viaKey.headers.get("location")).toMatch(/^\/sign-in/);
  });

  it("issues a code to admins, including ADMIN_GITHUB_IDS ones", async () => {
    const user = await userAndSignIn(t, "gh-admin", "session_token");
    vi.stubEnv("ADMIN_GITHUB_IDS", user.githubId!);
    const code = await getCode();
    expect(code).toMatch(/^[\w-]+\.[\w-]+$/);
  });
});

describe("POST /oauth/token", () => {
  it("exchanges a code for the admin's identity, once", async () => {
    const admin = await userAndSignIn(t, "boss", "session_token", { admin: true });
    const code = await getCode();
    signOut(); // server-to-server: no session
    const res = await exchange({ code });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({
      user: { id: admin.id, username: "boss", avatarUrl: admin.avatarUrl },
    });
    const replay = await exchange({ code });
    expect(replay.status).toBe(400);
    expect((await replay.json()).error).toBe("invalid_grant");
  });

  it("checks the client secret, the verifier and the redirect URI", async () => {
    await userAndSignIn(t, "boss", "session_token", { admin: true });
    expect((await exchange({ code: await getCode(), client_secret: "wrong" })).status).toBe(401);
    expect(
      (await (await exchange({ code: await getCode(), code_verifier: `${VERIFIER}x` })).json())
        .error_description,
    ).toBe("PKCE verification failed");
    expect(
      (
        await (
          await exchange({ code: await getCode(), redirect_uri: "https://evil.test/cb" })
        ).json()
      ).error_description,
    ).toBe("redirect URI mismatch");
    expect((await exchange({ code: "forged.code" })).status).toBe(400);
    expect((await exchange({ code: await getCode(), grant_type: "password" })).status).toBe(400);
    const notForm = await token(
      new Request(`${BASE}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(notForm.status).toBe(400);
  });

  it("rejects an expired code", async () => {
    await userAndSignIn(t, "boss", "session_token", { admin: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    const code = await getCode();
    vi.setSystemTime(Date.now() + CODE_TTL_MS + 1);
    const res = await exchange({ code });
    expect((await res.json()).error_description).toBe("invalid or expired code");
  });

  it("re-checks the role: a demoted or banned admin gets nothing", async () => {
    const admin = await userAndSignIn(t, "boss", "session_token", { admin: true });
    const code = await getCode();
    // Demoted between authorize and token (Clerk metadata → users.role).
    await t.services.users.upsertFromClerk({
      type: "user.updated",
      data: { id: "clerk_boss", username: "boss", public_metadata: { role: "user" } },
    });
    expect((await (await exchange({ code })).json()).error_description).toBe("not an admin");

    const other = await userAndSignIn(t, "boss2", "session_token", { admin: true });
    const code2 = await getCode();
    await t.services.moderation.ban(other.id, { userId: admin.id, role: "admin" }, "test");
    expect((await (await exchange({ code: code2 })).json()).error_description).toBe("not an admin");
  });

  it("refuses a token request body above 16 KiB, chunked or declared", async () => {
    await userAndSignIn(t, "boss", "session_token", { admin: true });
    // 1,000 chunks of 16 KiB (16 MB) offered without content-length; reading stops near 16 KiB.
    const chunk = new TextEncoder().encode("a".repeat(16 * 1024));
    const { res, state } = chunkedExchange(Array.from({ length: 1000 }, () => chunk));
    const refused = await res;
    expect(refused.status).toBe(413);
    expect(refused.headers.get("cache-control")).toBe("private, no-store");
    expect(await refused.json()).toEqual({
      error: "invalid_request",
      error_description: "request body too large",
    });
    expect(state.pulled).toBeLessThan(5);

    const declared = await exchange({ code: await getCode(), padding: "x".repeat(16 * 1024) });
    expect(declared.status).toBe(413);
    expect((await declared.json()).error).toBe("invalid_request");
  });

  it("still exchanges a code sent as a chunked body", async () => {
    const admin = await userAndSignIn(t, "boss", "session_token", { admin: true });
    const bytes = new TextEncoder().encode(tokenForm({ code: await getCode() }).toString());
    const half = Math.floor(bytes.length / 2);
    const { res, state } = chunkedExchange([bytes.subarray(0, half), bytes.subarray(half)]);
    const ok = await res;
    expect(ok.status).toBe(200);
    expect((await ok.json()).user.id).toBe(admin.id);
    expect(state.pulled).toBe(2);
  });
});
