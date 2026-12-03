/**
 * Request authentication (docs/plans/AGENT_PLAN.md §3), in two steps so the gateway can refuse a
 * request before reading its body (PRODUCTION_READINESS_PLAN.md G4): `authHeaders` (bearer
 * token, client version gate, session header), then `verifyBody` (body read, capped and with a
 * deadline, and the per-request HMAC signature). Stateless: no database or Clerk call; banned or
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

/** A request whose token, client version and session header checked out; body not read yet. */
export interface AuthHeaders {
  ok: true;
  userId: string;
  /** Token id, for log correlation without logging the token. */
  jti: string;
  clientVersion: string;
  /** `x-tc-session` ("" when the request isn't tied to a session). */
  session: string;
  /** The bearer token, kept to derive the signing secret in `verifyBody`. */
  token: string;
}

export interface AuthOk extends Omit<AuthHeaders, "token"> {
  body: Uint8Array;
}

type Fail = { ok: false; response: Response };
export type AuthResult = AuthOk | Fail;

const SESSION_RE = /^[0-9a-f]{64}$/;

/**
 * The checks that need no body: bearer token, client version, session header. The gateway runs
 * them before it spends anything on the request (PRODUCTION_READINESS_PLAN.md G4).
 */
export async function authHeaders(
  request: Request,
  config: GatewayConfig,
  now: Date,
): Promise<AuthHeaders | Fail> {
  const fail = (response: Response): Fail => ({ ok: false, response });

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

  return {
    ok: true,
    userId: verified.payload.sub,
    jti: verified.payload.jti,
    clientVersion,
    session,
    token,
  };
}

/**
 * Reads the body (capped at `maxBodyBytes`, within `bodyTimeoutMs`) and checks the request
 * signature over it.
 */
export async function verifyBody(
  request: Request,
  url: URL,
  config: GatewayConfig,
  headers: AuthHeaders,
  now: () => Date,
): Promise<AuthResult> {
  const fail = (response: Response): Fail => ({ ok: false, response });
  const body = await readBody(request, config.maxBodyBytes, config.bodyTimeoutMs);
  if (body === "too_large") {
    return fail(errorResponse("bad_request", "Request body is too large", {}, 413));
  }
  if (body === "timeout") {
    return fail(errorResponse("bad_request", "Request body took too long to arrive", {}, 408));
  }

  const signature = await verifySignature(
    await deriveSigningSecret(config.tokenSecret, headers.token),
    {
      method: request.method,
      pathAndQuery: url.pathname + url.search,
      session: headers.session,
      body,
      ts: request.headers.get(HEADERS.timestamp),
      signature: request.headers.get(HEADERS.signature),
    },
    // Read after the body arrived: a slow upload doesn't make a fresh signature look stale.
    { now: now() },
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

  const { token: _token, ...rest } = headers;
  return { ...rest, body };
}

/** Both steps, for requests without real work behind them (catalog, usage). */
export async function authenticate(
  request: Request,
  url: URL,
  config: GatewayConfig,
  now: () => Date,
): Promise<AuthResult> {
  const headers = await authHeaders(request, config, now());
  if (!headers.ok) return headers;
  return verifyBody(request, url, config, headers, now);
}

/**
 * Reads the body, giving up as soon as it passes `max` bytes ("too_large") or takes longer than
 * `timeoutMs` ("timeout").
 */
export async function readBody(
  request: Request,
  max: number,
  timeoutMs: number,
): Promise<Uint8Array | "too_large" | "timeout"> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) {
    request.body?.cancel().catch(() => {});
    return "too_large";
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    for (;;) {
      const r = await Promise.race([reader.read(), deadline]);
      if (r === "timeout") {
        reader.cancel().catch(() => {});
        return "timeout";
      }
      if (r.done) break;
      size += r.value.byteLength;
      if (size > max) {
        reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(r.value);
    }
  } finally {
    clearTimeout(timer);
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
}
