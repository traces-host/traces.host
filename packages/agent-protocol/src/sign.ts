/**
 * Per-request signatures (docs/plans/AGENT_PLAN.md §3). The agent signs every gateway request with the
 * signing secret it got alongside its token; static headers copied into another tool don't work.
 */
import { b64urlEncode, hmacSha256, sha256Hex, timingSafeEqual } from "./encoding.js";
import { HEADERS } from "./types.js";

export const SIGNATURE_MAX_SKEW_SEC = 300;
export const AGENT_NAME = "traces-code";

export interface SignInput {
  method: string;
  /** Path plus query string, e.g. `/tc/1/infer`. */
  pathAndQuery: string;
  /** `x-tc-session` value (empty string when the request isn't tied to a session). */
  session: string;
  body: string | Uint8Array;
  /** Unix seconds. */
  ts: number;
}

export async function canonicalString(input: SignInput): Promise<string> {
  const bodyHash = await sha256Hex(input.body);
  return [
    "tc1",
    String(input.ts),
    input.method.toUpperCase(),
    input.pathAndQuery,
    input.session,
    bodyHash,
  ].join("\n");
}

export async function signRequest(signingSecret: string, input: SignInput): Promise<string> {
  return b64urlEncode(await hmacSha256(signingSecret, await canonicalString(input)));
}

export type VerifySignatureResult =
  | { ok: true }
  | { ok: false; reason: "missing" | "stale" | "bad_signature" };

export async function verifySignature(
  signingSecret: string,
  input: Omit<SignInput, "ts"> & {
    ts: string | null | undefined;
    signature: string | null | undefined;
  },
  opts: { now?: Date } = {},
): Promise<VerifySignatureResult> {
  if (!input.signature || !input.ts) return { ok: false, reason: "missing" };
  if (!/^\d{1,12}$/.test(input.ts)) return { ok: false, reason: "stale" };
  const ts = Number(input.ts);
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSec - ts) > SIGNATURE_MAX_SKEW_SEC) return { ok: false, reason: "stale" };
  const expected = await signRequest(signingSecret, { ...input, ts });
  return timingSafeEqual(input.signature, expected)
    ? { ok: true }
    : { ok: false, reason: "bad_signature" };
}

/** `x-tc-session` (and the trace's `sourceKeyHash`): sha256hex("traces-code:" + sessionID). */
export function sessionKey(sessionId: string): Promise<string> {
  return sha256Hex(`${AGENT_NAME}:${sessionId}`);
}

/** Builds the full header set for a gateway request. */
export async function signedHeaders(args: {
  token: string;
  signingSecret: string;
  clientVersion: string;
  method: string;
  pathAndQuery: string;
  session: string;
  body: string | Uint8Array;
  now?: Date;
}): Promise<Record<string, string>> {
  const ts = Math.floor((args.now ?? new Date()).getTime() / 1000);
  const signature = await signRequest(args.signingSecret, {
    method: args.method,
    pathAndQuery: args.pathAndQuery,
    session: args.session,
    body: args.body,
    ts,
  });
  return {
    authorization: `Bearer ${args.token}`,
    [HEADERS.client]: `${AGENT_NAME}/${args.clientVersion}`,
    [HEADERS.session]: args.session,
    [HEADERS.timestamp]: String(ts),
    [HEADERS.signature]: signature,
  };
}

/** Parses `traces-code/<semver>` (with optional `-pre` and `+build`) from the client header; null when absent or malformed. */
export function parseAgentClient(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = /^traces-code\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/.exec(
    value.trim(),
  );
  return m ? m[1]! : null;
}
