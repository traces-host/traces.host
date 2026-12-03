import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { LOGIN_COOKIE, SESSION_COOKIE } from "../src/auth.js";
import { errorsConfig, loadErrorsEnv, parseIngestKeys } from "../src/config.js";
import { issues } from "../src/db/schema.js";
import { CSP } from "../src/http.js";
import {
  BASE,
  cookieFrom,
  errorEvent,
  type Harness,
  harness,
  SIGN_IN_ENV,
  TRACES,
} from "./helpers.js";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const ADMIN = {
  id: "usr_admin",
  username: "octo",
  avatarUrl: "https://avatars.githubusercontent.com/u/1",
};

/** Runs /login → traces.host (faked) → /oauth/callback and returns the session cookie. */
async function signIn(hh: Harness): Promise<string> {
  const login = await hh.request("/login");
  expect(login.status).toBe(303);
  const location = new URL(login.headers.get("location")!);
  const loginCookie = cookieFrom(login, LOGIN_COOKIE)!;
  const state = location.searchParams.get("state")!;
  const challenge = location.searchParams.get("code_challenge")!;
  hh.respond = (call) => {
    if (call.url !== `${TRACES}/oauth/token`) return new Response(null, { status: 204 });
    const form = new URLSearchParams(call.body);
    const verifier = form.get("code_verifier") ?? "";
    const ok =
      form.get("code") === "the-code" &&
      form.get("client_secret") === SIGN_IN_ENV.ERRORS_OAUTH_CLIENT_SECRET &&
      form.get("redirect_uri") === `${BASE}/oauth/callback` &&
      createHash("sha256").update(verifier).digest("base64url") === challenge;
    return ok
      ? Response.json({ user: ADMIN })
      : Response.json({ error: "invalid_grant" }, { status: 400 });
  };
  const cb = await hh.request(`/oauth/callback?code=the-code&state=${state}`, {
    headers: { cookie: `${LOGIN_COOKIE}=${loginCookie}` },
  });
  expect(cb.status).toBe(303);
  expect(cb.headers.get("location")).toBe("/");
  const session = cookieFrom(cb, SESSION_COOKIE);
  expect(session).toBeTruthy();
  return session!;
}

function csrfFrom(html: string): string {
  return /name="_csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
}

describe("sign-in", () => {
  it("starts with state, PKCE S256 and a short signed cookie", async () => {
    h = await harness();
    const res = await h.request("/login");
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${TRACES}/oauth/authorize`);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      response_type: "code",
      client_id: "traces-errors",
      redirect_uri: `${BASE}/oauth/callback`,
      code_challenge_method: "S256",
    });
    expect(location.searchParams.get("state")).toMatch(/^[\w-]{40,}$/);
    expect(location.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    const setCookie = res.headers.getSetCookie()[0]!;
    expect(setCookie).toMatch(/^__Host-errors_login=/);
    expect(setCookie).toContain("HttpOnly; Secure; SameSite=Lax");
    expect(setCookie).toContain("Max-Age=600");
  });

  it("signs in through the callback and shows the issue list", async () => {
    h = await harness();
    await h.ingest([errorEvent({ message: "<script>alert(1)</script>" })]);
    const session = await signIn(h);
    const tokenCall = h.calls.find((c) => c.url.endsWith("/oauth/token"))!;
    expect(new Headers(tokenCall.init?.headers).get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const page = await h.request("/", { headers: { cookie: `${SESSION_COOKIE}=${session}` } });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(CSP);
    const body = await page.text();
    expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(body).not.toContain("<script>");
    expect(body).toContain("octo");
    expect(body).toContain('src="https://avatars.githubusercontent.com/u/1"');
  });

  it("refuses a callback with a wrong state, a denied sign-in or a rejected code", async () => {
    h = await harness();
    const login = await h.request("/login");
    const loginCookie = cookieFrom(login, LOGIN_COOKIE)!;
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const cookie = { cookie: `${LOGIN_COOKIE}=${loginCookie}` };

    const wrong = await h.request("/oauth/callback?code=x&state=forged", { headers: cookie });
    expect(wrong.status).toBe(400);
    const noCookie = await h.request(`/oauth/callback?code=x&state=${state}`);
    expect(noCookie.status).toBe(400);
    const denied = await h.request(`/oauth/callback?error=access_denied&state=${state}`, {
      headers: cookie,
    });
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("admins only");

    h.respond = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const rejected = await h.request(`/oauth/callback?code=x&state=${state}`, { headers: cookie });
    expect(rejected.status).toBe(403);
    expect(cookieFrom(rejected, SESSION_COOKIE)).toBeNull();

    // The login cookie expires after 10 minutes.
    h.advance(11 * 60_000);
    h.respond = () => Response.json({ user: ADMIN });
    const late = await h.request(`/oauth/callback?code=x&state=${state}`, { headers: cookie });
    expect(late.status).toBe(400);
  });

  it("sends signed-out and expired sessions to sign-in, and rejects forged cookies", async () => {
    h = await harness();
    expect((await h.request("/")).status).toBe(401);
    expect(await (await h.request("/issues/1")).text()).toContain("Sign in with traces.host");
    const session = await signIn(h);
    const [payload] = session.split(".");
    const forged = `${payload}.AAAA`;
    expect(
      (await h.request("/", { headers: { cookie: `${SESSION_COOKIE}=${forged}` } })).status,
    ).toBe(401);
    h.advance(12 * 3_600_000 + 1);
    expect(
      (await h.request("/", { headers: { cookie: `${SESSION_COOKIE}=${session}` } })).status,
    ).toBe(401);
  });

  it("answers 503 naming what is missing when sign-in isn't configured, ingest still works", async () => {
    h = await harness({ ERRORS_SESSION_TTL_HOURS: "", ERRORS_SESSION_SECRET: "short" });
    const res = await h.request("/");
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).toContain("ERRORS_SESSION_TTL_HOURS");
    expect(text).toContain("ERRORS_SESSION_SECRET");
    expect((await h.request("/login")).status).toBe(503);
    expect((await h.ingest([errorEvent()])).status).toBe(202);
  });
});

describe("issue pages and status changes", () => {
  it("resolves, ignores and reopens with a CSRF token, and refuses without one", async () => {
    h = await harness();
    await h.ingest([errorEvent()]);
    const [issue] = await h.db.select().from(issues);
    const session = await signIn(h);
    const cookie = `${SESSION_COOKIE}=${session}`;
    const detail = await h.request(`/issues/${issue!.id}`, { headers: { cookie } });
    expect(detail.status).toBe(200);
    const html = await detail.text();
    expect(html).toContain("TypeError");
    expect(html).toContain("GET (apps/web/.next/server/app/api/v1/traces/route.js)");
    const csrf = csrfFrom(html);
    expect(csrf).not.toBe("");

    const post = (body: Record<string, string>, headers: Record<string, string> = {}) =>
      h!.request(`/issues/${issue!.id}/status`, {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body: new URLSearchParams(body).toString(),
      });

    expect((await post({ status: "resolved" })).status).toBe(403);
    expect((await post({ status: "resolved", _csrf: "forged" })).status).toBe(403);
    expect(
      (await post({ status: "resolved", _csrf: csrf }, { "sec-fetch-site": "cross-site" })).status,
    ).toBe(403);
    expect(
      (await post({ status: "resolved", _csrf: csrf }, { origin: "https://evil.test" })).status,
    ).toBe(403);
    // A session cookie alone (no token) can't change anything, and no session can't either.
    const anon = await h.request(`/issues/${issue!.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `status=resolved&_csrf=${csrf}`,
    });
    expect(anon.status).toBe(403);

    const ok = await post(
      { status: "resolved", _csrf: csrf },
      { "sec-fetch-site": "same-origin", origin: BASE },
    );
    expect(ok.status).toBe(303);
    const [resolved] = await h.db.select().from(issues);
    expect(resolved).toMatchObject({ status: "resolved", resolvedInRelease: "abc123" });

    expect((await post({ status: "ignored", _csrf: csrf })).status).toBe(303);
    expect((await post({ status: "unresolved", _csrf: csrf })).status).toBe(303);
    expect((await post({ status: "bogus", _csrf: csrf })).status).toBe(404);
    const [final] = await h.db.select().from(issues);
    expect(final).toMatchObject({ status: "unresolved", resolvedAt: null });
  });

  it("filters the list by status, service, environment and release", async () => {
    h = await harness();
    await h.ingest([errorEvent({ fn: "a", environment: "staging", release: "r1" })]);
    await h.ingest([errorEvent({ fn: "b", environment: "production", release: "r2" })]);
    const session = await signIn(h);
    const cookie = `${SESSION_COOKIE}=${session}`;
    const get = async (q: string) => (await h!.request(`/${q}`, { headers: { cookie } })).text();
    const all = await get("");
    expect(all).toContain("a (apps/web/.next");
    expect(all).toContain("b (apps/web/.next");
    const staging = await get("?environment=staging");
    expect(staging).toContain("a (apps/web/.next");
    expect(staging).not.toContain("b (apps/web/.next");
    const r2 = await get("?release=r2&sort=count");
    expect(r2).not.toContain("a (apps/web/.next");
    expect(await get("?status=resolved")).toContain("No issues match.");
    expect(await get("?service=worker")).toContain("No issues match.");
  });

  it("signs out with a CSRF token", async () => {
    h = await harness();
    const session = await signIn(h);
    const cookie = `${SESSION_COOKIE}=${session}`;
    const csrf = csrfFrom(await (await h.request("/", { headers: { cookie } })).text());
    const res = await h.request("/logout", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: `_csrf=${csrf}`,
    });
    expect(res.status).toBe(303);
    expect(res.headers.getSetCookie()[0]).toMatch(/^__Host-errors_session=; .*Max-Age=0/);
  });
});

describe("configuration", () => {
  it("parses ingest keys and rejects malformed ones", () => {
    const problems: string[] = [];
    const keys = parseIngestKeys(
      `web:${"a".repeat(32)}, worker:${"b".repeat(32)},BAD:${"c".repeat(32)},gateway:short,web:${"d".repeat(32)}`,
      problems,
    );
    expect(keys.map((k) => k.service)).toEqual(["web", "worker"]);
    expect(problems).toHaveLength(3);
  });

  it("needs only DATABASE_URL to start; defaults keep everything and alert nowhere", () => {
    const env = loadErrorsEnv({ DATABASE_URL: "postgres://x/y" });
    expect(env.port).toBe(8080);
    expect(env.config).toMatchObject({
      ingestKeys: [],
      alertWebhookUrl: null,
      alertMaxPerServicePerHour: null,
      alertMutedServices: [],
      eventRetentionDays: null,
      signIn: null,
      ingestMaxBytes: 256 * 1024,
      ingestBurst: 300,
      ingestRatePerMin: 60,
    });
    // An unattached domain (`https://` + empty) counts as unset, not as an error.
    expect(errorsConfig({ ERRORS_PUBLIC_URL: "https://" }).signInProblems).toContain(
      "ERRORS_PUBLIC_URL",
    );
    expect(() =>
      loadErrorsEnv({
        DATABASE_URL: "",
        ERRORS_EVENT_RETENTION_DAYS: "-1",
        ERRORS_ALERT_WEBHOOK_URL: "http://plain.test",
      }),
    ).toThrow(/DATABASE_URL[\s\S]*ERRORS_EVENT_RETENTION_DAYS[\s\S]*ERRORS_ALERT_WEBHOOK_URL/);
  });
});
