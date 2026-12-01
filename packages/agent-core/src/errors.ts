/** Errors surfaced by agent-core. Messages are written for end users (status lines, toasts). */

export class AgentCoreError extends Error {
  override name = "AgentCoreError";
}

/** No traces.host API key is stored. */
export class NotSignedInError extends AgentCoreError {
  override name = "NotSignedInError";
  constructor() {
    super("Not signed in to traces.host. Sign in to sync sessions and use free inference.");
  }
}

/** An HTTP error from traces.host (or a network failure, `status` 0). */
export class ApiError extends AgentCoreError {
  override name = "ApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly opts: { retryable?: boolean; retryAfterMs?: number | null; details?: unknown } = {},
  ) {
    super(message);
  }
  get retryable(): boolean {
    return this.opts.retryable ?? false;
  }
  get retryAfterMs(): number | null {
    return this.opts.retryAfterMs ?? null;
  }
}

/** traces.host rejected the API key (401). `onUnauthorized` has already been called. */
export class UnauthorizedError extends ApiError {
  override name = "UnauthorizedError";
  constructor(serverMessage?: string) {
    super(
      401,
      "unauthorized",
      `traces.host rejected the saved sign-in${serverMessage ? ` (${serverMessage})` : ""}. Sign in again.`,
    );
  }
}

/** traces.host or the gateway no longer accepts this Traces Code version (426). */
export class UpgradeRequiredError extends ApiError {
  override name = "UpgradeRequiredError";
  constructor(clientVersion: string, host: string, serverMessage?: string, details?: unknown) {
    super(
      426,
      "upgrade_required",
      `This version of Traces Code (${clientVersion}) is no longer accepted by ${host}` +
        `${serverMessage ? `: ${serverMessage}` : ""}. Update Traces Code to keep syncing and using free inference.`,
      { details },
    );
  }
}

/** fetch failed (DNS, connection reset, timeout). Always retryable. */
export class NetworkError extends ApiError {
  override name = "NetworkError";
  constructor(url: string, cause: unknown) {
    const c = cause as { cause?: { code?: string; message?: string }; message?: string };
    const reason = c?.cause?.code ?? c?.cause?.message ?? c?.message ?? String(cause);
    let host = url;
    try {
      host = new URL(url).origin;
    } catch {}
    super(0, "network", `Could not reach ${host} (${reason}).`, { retryable: true });
  }
}

/** The owner deleted (or a moderator removed) the trace: this session stops syncing. */
export class DetachedError extends AgentCoreError {
  override name = "DetachedError";
  constructor(serverMessage?: string) {
    super(
      `The trace for this session was removed on traces.host${serverMessage ? ` (${serverMessage})` : ""}; this session no longer syncs.`,
    );
  }
}

/** redact.toml is invalid. Nothing is uploaded until it is fixed. */
export class RedactConfigError extends AgentCoreError {
  override name = "RedactConfigError";
}

export type DeviceLoginErrorCode = "denied" | "expired" | "cancelled";

export class DeviceLoginError extends AgentCoreError {
  override name = "DeviceLoginError";
  constructor(
    readonly code: DeviceLoginErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** An error response from the inference gateway (`tc.code`, see agent-protocol). */
export class GatewayError extends AgentCoreError {
  override name = "GatewayError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: { window?: string; resetsAt?: string; minVersion?: string } = {},
  ) {
    super(message);
  }
}
