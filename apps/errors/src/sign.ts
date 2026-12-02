/** HMAC-signed JSON tokens for the tracker's cookies, and small crypto helpers. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export function b64url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

export function randomToken(bytes = 32): string {
  return b64url(randomBytes(bytes));
}

/** Constant-time string comparison (hashes first, so lengths don't leak either). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function mac(secret: string, purpose: string, payload: string): string {
  return b64url(createHmac("sha256", secret).update(`${purpose}.${payload}`).digest());
}

/**
 * `payload.signature`, both base64url. `purpose` separates token kinds signed with the same
 * secret (a login cookie can never pass as a session).
 */
export function signToken(secret: string, purpose: string, data: object): string {
  const payload = b64url(Buffer.from(JSON.stringify(data), "utf8"));
  return `${payload}.${mac(secret, purpose, payload)}`;
}

/** The token's data if the signature matches and `exp` (ms) is in the future, else null. */
export function verifyToken<T extends { exp: number }>(
  secret: string,
  purpose: string,
  token: string | undefined,
  nowMs: number,
): T | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!safeEqual(sig, mac(secret, purpose, payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as T;
    if (typeof data?.exp !== "number" || data.exp <= nowMs) return null;
    return data;
  } catch {
    return null;
  }
}

/** Keyed digest for derived values such as CSRF tokens. */
export function hmac(secret: string, purpose: string, value: string): string {
  return mac(secret, purpose, value);
}

/** RFC 7636 S256: base64url(sha256(verifier)). */
export function pkceChallenge(verifier: string): string {
  return b64url(createHash("sha256").update(verifier).digest());
}
