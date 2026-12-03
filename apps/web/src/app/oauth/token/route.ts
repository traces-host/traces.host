import { isAppError } from "@traces-host/core-server";
import { effectiveRole } from "@/server/auth";
import { getServices } from "@/server/context";
import { reportError } from "@/server/error-sink";
import { NO_STORE, readBodyText } from "@/server/http";
import { errorsOAuthClient, pkceMatches, redeemOnce, safeEqual, verifyCode } from "@/server/oauth";

/**
 * Most bytes read from a token request (docs/plans/PRODUCTION_READINESS_PLAN.md §W12). The form
 * holds a grant type, a code, a PKCE verifier, a redirect URI and the client credentials, together
 * far below this; the endpoint is anonymous, so a larger or endless body is refused.
 */
const TOKEN_MAX_BODY_BYTES = 16 * 1024;

/**
 * OAuth 2.0 token endpoint for the error tracker (docs/plans/BETA_READINESS_PLAN.md I3). Called
 * server-to-server, so no cookies and no same-origin check; the client authenticates with its
 * secret in the form body (client_secret_post). It re-reads the user and re-checks the admin
 * role, and returns who signed in. The tracker keeps its own session, so no access token is
 * issued. 404 while the client isn't configured.
 */
function oauthError(status: number, error: string, description?: string): Response {
  return Response.json(
    { error, ...(description ? { error_description: description } : {}) },
    { status, headers: { ...NO_STORE, pragma: "no-cache" } },
  );
}

export async function POST(req: Request): Promise<Response> {
  const client = errorsOAuthClient();
  if (!client) return new Response("Not found", { status: 404, headers: NO_STORE });
  const type = req.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded")) {
    return oauthError(400, "invalid_request", "form-encoded body required");
  }
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await readBodyText(req, TOKEN_MAX_BODY_BYTES));
  } catch (err) {
    if (isAppError(err) && err.code === "payload_too_large") {
      return oauthError(413, "invalid_request", "request body too large");
    }
    return oauthError(400, "invalid_request");
  }
  if (form.get("grant_type") !== "authorization_code") {
    return oauthError(400, "unsupported_grant_type");
  }
  const clientId = form.get("client_id") ?? "";
  const secret = form.get("client_secret") ?? "";
  if (!safeEqual(clientId, client.clientId) || !safeEqual(secret, client.clientSecret)) {
    return oauthError(401, "invalid_client");
  }

  const now = Date.now();
  const code = verifyCode(client, form.get("code") ?? "", now);
  if (!code) return oauthError(400, "invalid_grant", "invalid or expired code");
  // Any redemption attempt uses the code up, a failed one included.
  if (!redeemOnce(code.jti, code.exp, now)) {
    return oauthError(400, "invalid_grant", "code already used");
  }
  const redirectUri = form.get("redirect_uri") ?? "";
  if (
    code.cid !== client.clientId ||
    code.ru !== redirectUri ||
    redirectUri !== client.redirectUri
  ) {
    return oauthError(400, "invalid_grant", "redirect URI mismatch");
  }
  if (!pkceMatches(form.get("code_verifier") ?? "", code.cc)) {
    return oauthError(400, "invalid_grant", "PKCE verification failed");
  }

  try {
    const user = await (await getServices()).users.getById(code.uid);
    if (!user || user.bannedAt || effectiveRole(user) !== "admin") {
      return oauthError(400, "invalid_grant", "not an admin");
    }
    return Response.json(
      { user: { id: user.id, username: user.username, avatarUrl: user.avatarUrl } },
      { headers: { ...NO_STORE, pragma: "no-cache" } },
    );
  } catch (err) {
    reportError(err, {
      label: "[oauth] token exchange failed",
      method: "POST",
      path: "/oauth/token",
    });
    return oauthError(500, "server_error");
  }
}
