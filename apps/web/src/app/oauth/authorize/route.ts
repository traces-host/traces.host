import { getViewer } from "@/server/auth";
import { webEnv } from "@/server/env";
import { NO_STORE } from "@/server/http";
import { CODE_CHALLENGE, errorsOAuthClient, issueCode } from "@/server/oauth";

/**
 * OAuth 2.0 authorization endpoint for the error tracker (docs/plans/BETA_READINESS_PLAN.md I3).
 * Needs a signed-in browser session; only admins (`effectiveRole`) get a code. There is no
 * consent screen: the only client is our own tracker. 404 while the client isn't configured.
 */
function page(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" },
  });
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { ...NO_STORE, location } });
}

function back(redirectUri: string, params: Record<string, string>): Response {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return redirect(url.toString());
}

export async function GET(req: Request): Promise<Response> {
  const client = errorsOAuthClient();
  if (!client) return page(404, "Not found");
  const q = new URL(req.url).searchParams;

  // A wrong client or redirect URI is never redirected to (RFC 6749 §4.1.2.1).
  if (q.get("client_id") !== client.clientId) return page(400, "Unknown client.");
  if (q.get("redirect_uri") !== client.redirectUri) return page(400, "Redirect URI mismatch.");
  const state = q.get("state") ?? "";
  if (!state || state.length > 512) return page(400, "Missing state.");

  if (q.get("response_type") !== "code") {
    return back(client.redirectUri, { error: "unsupported_response_type", state });
  }
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("code_challenge_method") !== "S256" || !CODE_CHALLENGE.test(challenge)) {
    return back(client.redirectUri, {
      error: "invalid_request",
      error_description: "PKCE with S256 is required",
      state,
    });
  }

  const viewer = await getViewer();
  if (viewer?.via !== "session_token") {
    const here = `${webEnv().APP_URL}/oauth/authorize?${q.toString()}`;
    return redirect(`/sign-in?redirect_url=${encodeURIComponent(here)}`);
  }
  if (viewer.viewer.role !== "admin") {
    return back(client.redirectUri, { error: "access_denied", state });
  }
  const code = issueCode(
    client,
    { userId: viewer.user.id, codeChallenge: challenge, redirectUri: client.redirectUri },
    Date.now(),
  );
  return back(client.redirectUri, { code, state });
}
