/**
 * Gateway tokens (docs/plans/AGENT_PLAN.md §3).
 *
 * `tc1.<payload>.<mac>`: payload is base64url JSON, mac is HMAC-SHA256(secret, "tc1." + payload).
 * The per-token signing secret is HMAC-SHA256(secret, "sig." + token), so web can hand it to the
 * agent once and the gateway can re-derive it without storing anything.
 */
import { b64urlDecode, b64urlEncode, hmacSha256, timingSafeEqual, utf8 } from "./encoding.js";

export const TOKEN_PREFIX = "tc1";
export const TOKEN_TTL_SEC = 60 * 60;
/** Minimum secret length accepted by mint/verify (bytes of UTF-8). */
export const MIN_TOKEN_SECRET_BYTES = 32;

export interface TokenPayload {
  v: 1;
  /** traces.host user id (`u_…`). */
  sub: string;
  /** Issued at / expires at, unix seconds. */
  iat: number;
  exp: number;
  /** Random id, lets logs correlate requests made with one token without storing it. */
  jti: string;
}

export interface MintedToken {
  token: string;
  signingSecret: string;
  expiresAt: Date;
  payload: TokenPayload;
}

function assertSecret(secret: string): void {
  if (utf8(secret).length < MIN_TOKEN_SECRET_BYTES) {
    throw new Error(`agent token secret must be at least ${MIN_TOKEN_SECRET_BYTES} bytes`);
  }
}

export async function mintToken(
  secret: string,
  userId: string,
  opts: { now?: Date; ttlSec?: number } = {},
): Promise<MintedToken> {
  assertSecret(secret);
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const jti = b64urlEncode(crypto.getRandomValues(new Uint8Array(9)));
  const payload: TokenPayload = {
    v: 1,
    sub: userId,
    iat: nowSec,
    exp: nowSec + (opts.ttlSec ?? TOKEN_TTL_SEC),
    jti,
  };
  const body = `${TOKEN_PREFIX}.${b64urlEncode(utf8(JSON.stringify(payload)))}`;
  const mac = b64urlEncode(await hmacSha256(secret, body));
  const token = `${body}.${mac}`;
  return {
    token,
    signingSecret: await deriveSigningSecret(secret, token),
    expiresAt: new Date(payload.exp * 1000),
    payload,
  };
}

export async function deriveSigningSecret(secret: string, token: string): Promise<string> {
  return b64urlEncode(await hmacSha256(secret, `sig.${token}`));
}

export type VerifyTokenResult =
  | { ok: true; payload: TokenPayload }
  | { ok: false; reason: "malformed" | "bad_mac" | "expired" | "not_yet_valid" };

/** Verifies the MAC and the time window. `skewSec` tolerates clock drift on `iat`. */
export async function verifyToken(
  secret: string,
  token: string,
  opts: { now?: Date; skewSec?: number } = {},
): Promise<VerifyTokenResult> {
  assertSecret(secret);
  if (token.length > 1024) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return { ok: false, reason: "malformed" };
  const [, payloadB64, mac] = parts as [string, string, string];
  const expected = b64urlEncode(await hmacSha256(secret, `${TOKEN_PREFIX}.${payloadB64}`));
  if (!timingSafeEqual(mac, expected)) return { ok: false, reason: "bad_mac" };
  const raw = b64urlDecode(payloadB64);
  if (!raw) return { ok: false, reason: "malformed" };
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!isPayload(payload)) return { ok: false, reason: "malformed" };
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const skew = opts.skewSec ?? 300;
  if (payload.iat > nowSec + skew) return { ok: false, reason: "not_yet_valid" };
  if (payload.exp <= nowSec) return { ok: false, reason: "expired" };
  return { ok: true, payload };
}

function isPayload(v: unknown): v is TokenPayload {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    p.v === 1 &&
    typeof p.sub === "string" &&
    p.sub.length > 0 &&
    p.sub.length <= 64 &&
    Number.isInteger(p.iat) &&
    Number.isInteger(p.exp) &&
    typeof p.jti === "string"
  );
}
