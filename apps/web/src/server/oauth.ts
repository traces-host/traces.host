import "server-only";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { webEnv } from "./env";

/**
 * traces.host as an OAuth 2.0 server for the error tracker (docs/plans/BETA_READINESS_PLAN.md
 * I3): authorization code + PKCE (S256), one registered confidential client. Codes are
 * stateless: an HMAC-signed payload under a key derived from the client secret, so no table.
 * A redeemed code id is remembered in this process until it expires (web runs one replica,
 * decision 8; with more, a code could be redeemed once per replica within its 60 s).
 */
export const CODE_TTL_MS = 60_000;

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface CodePayload {
  v: 1;
  /** Local user id. */
  uid: string;
  /** PKCE code challenge (S256). */
  cc: string;
  /** Redirect URI the code was issued for. */
  ru: string;
  cid: string;
  /** Expiry, ms since epoch. */
  exp: number;
  /** Random code id, for replay detection. */
  jti: string;
}

export const MIN_CLIENT_SECRET_BYTES = 32;

/** An absolute http(s) URL with a real host (not `https:///…` from an unattached domain). */
function validRedirectUri(raw: string): boolean {
  if (!/^https?:\/\/[^/]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    return (u.protocol === "https:" || u.protocol === "http:") && !!u.hostname && !u.hash;
  } catch {
    return false;
  }
}

/**
 * The tracker's client, or null (routes answer 404) when any of ERRORS_OAUTH_CLIENT_ID,
 * ERRORS_OAUTH_CLIENT_SECRET (32+ bytes) and ERRORS_OAUTH_REDIRECT_URI is unset or malformed.
 */
export function errorsOAuthClient(): OAuthClient | null {
  const env = webEnv();
  const clientId = env.ERRORS_OAUTH_CLIENT_ID;
  const clientSecret = env.ERRORS_OAUTH_CLIENT_SECRET;
  const redirectUri = env.ERRORS_OAUTH_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) return null;
  if (new TextEncoder().encode(clientSecret).length < MIN_CLIENT_SECRET_BYTES) return null;
  if (!validRedirectUri(redirectUri)) return null;
  return { clientId, clientSecret, redirectUri };
}

export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function codeKey(client: OAuthClient): Buffer {
  // Separate key for code signing, so the secret itself never signs anything.
  return createHmac("sha256", client.clientSecret).update("traces-oauth-code-key.v1").digest();
}

function sign(client: OAuthClient, payload: string): string {
  return createHmac("sha256", codeKey(client)).update(payload).digest("base64url");
}

export const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function issueCode(
  client: OAuthClient,
  input: { userId: string; codeChallenge: string; redirectUri: string },
  nowMs: number,
): string {
  const data: CodePayload = {
    v: 1,
    uid: input.userId,
    cc: input.codeChallenge,
    ru: input.redirectUri,
    cid: client.clientId,
    exp: nowMs + CODE_TTL_MS,
    jti: randomBytes(16).toString("base64url"),
  };
  const payload = Buffer.from(JSON.stringify(data), "utf8").toString("base64url");
  return `${payload}.${sign(client, payload)}`;
}

/** The code's payload when its signature is valid and it hasn't expired. */
export function verifyCode(client: OAuthClient, code: string, nowMs: number): CodePayload | null {
  const dot = code.indexOf(".");
  if (dot <= 0 || code.length > 2_000) return null;
  const payload = code.slice(0, dot);
  if (!safeEqual(code.slice(dot + 1), sign(client, payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as CodePayload;
    if (data.v !== 1 || typeof data.exp !== "number" || data.exp <= nowMs) return null;
    if (typeof data.uid !== "string" || typeof data.jti !== "string") return null;
    return data;
  } catch {
    return null;
  }
}

/** RFC 7636 S256 check. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!CODE_VERIFIER.test(verifier)) return false;
  return safeEqual(createHash("sha256").update(verifier).digest("base64url"), challenge);
}

const redeemed = new Map<string, number>();

/** Records a code id as used; false when it was used before. */
export function redeemOnce(jti: string, exp: number, nowMs: number): boolean {
  for (const [id, until] of redeemed) if (until <= nowMs) redeemed.delete(id);
  if (redeemed.has(jti)) return false;
  redeemed.set(jti, exp);
  return true;
}

export function resetRedeemedCodesForTesting(): void {
  redeemed.clear();
}
