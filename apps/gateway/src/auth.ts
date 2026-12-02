/**
 * Request authentication (docs/plans/AGENT_PLAN.md §3): bearer token, client version gate, body read
 * (capped) and the per-request HMAC signature. Stateless: no database or Clerk call; banned or
 * blocked users are caught later by the limits lookup.
 */
import {
  deriveSigningSecret,
  HEADERS,
  meetsMinimumVersion,
  parseAgentClient,
  verifySignature,
  verifyToken,
} from "@traces-host/agent-protocol";
import type { GatewayConfig } from "./config.js";
import { errorResponse } from "./http.js";

export interface AuthOk {
  ok: true;
  userId: string;
  /** Token id, for log correlation without logging the token. */
  jti: string;
  clientVersion: string;
  /** `x-tc-session` ("" when the request isn't tied to a session). */
  session: string;
  body: Uint8Array;
}

export type AuthResult = AuthOk | { ok: false; response: Response };

const SESSION_RE = /^[0-9a-f]{64}$/;

export async function authenticate(
  request: Request,
  url: URL,
  config: GatewayConfig,
  now: Date,
): Promise<AuthResult> {
  const fail = (response: Response): AuthResult => ({ ok: false, response });

  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!m) return fail(errorResponse("unauthorized", "Missing gateway token. Sign in again."));
  const token = m[1]!;
  const verified = await verifyToken(config.tokenSecret, token, { now });
  if (!verified.ok) {
    return fail(
      errorResponse(
        "unauthorized",
        verified.reason === "expired" ? "Gateway token expired" : "Invalid gateway token",
      ),
    );
  }

  // Checked before the signature: a client too old to sign correctly should hear "update".
  const clientVersion = parseAgentClient(request.headers.get(HEADERS.client));
  if (!clientVersion || !meetsMinimumVersion(clientVersion, config.minAgentVersion)) {
    return fail(
      errorResponse(
        "client_outdated",
        `Traces Code ${config.minAgentVersion} or newer is required. Please update.`,
        { minVersion: config.minAgentVersion },
      ),
    );
  }

  const session = request.headers.get(HEADERS.session) ?? "";
  if (session !== "" && !SESSION_RE.test(session)) {
    return fail(errorResponse("bad_request", "Invalid session header"));
  }

  const body = await readBody(request, config.maxBodyBytes);
  if (body === null) {
    return fail(errorResponse("bad_request", "Request body is too large", {}, 413));
  }

  const signature = await verifySignature(
    await deriveSigningSecret(config.tokenSecret, token),
    {
      method: request.method,
      pathAndQuery: url.pathname + url.search,
      session,
      body,
      ts: request.headers.get(HEADERS.timestamp),
      signature: request.headers.get(HEADERS.signature),
    },
    { now },
  );
  if (!signature.ok) {
    const message =
      signature.reason === "stale"
        ? "Request timestamp is too far from server time. Check your clock."
        : signature.reason === "missing"
          ? "Missing request signature"
          : "Bad request signature";
    return fail(errorResponse("bad_signature", message));
  }

  return {
    ok: true,
    userId: verified.payload.sub,
    jti: verified.payload.jti,
    clientVersion,
    session,
    body,
  };
}

/** Reads the body, giving up (null) as soon as it passes `max` bytes. */
export async function readBody(request: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) {
    request.body?.cancel().catch(() => {});
    return null;
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}
