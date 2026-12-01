import type { ApiError, ErrorCode } from "@traces-host/api-contract";

/** HTTP status for each api-contract error code. */
export const ERROR_STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  upgrade_required: 426,
  rate_limited: 429,
  internal: 500,
  service_unavailable: 503,
};

/**
 * Typed application error. Services throw these; route handlers turn them into
 * `{ error: { code, message, details } }` responses with `status`.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    opts: { status?: number; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "AppError";
    this.code = code;
    this.status = opts.status ?? ERROR_STATUS[code];
    this.details = opts.details;
  }

  toJSON(): ApiError {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export const isAppError = (e: unknown): e is AppError => e instanceof AppError;

export const badRequest = (message: string, details?: unknown) =>
  new AppError("bad_request", message, { details });
export const unauthorized = (message = "Sign in required") => new AppError("unauthorized", message);
export const forbidden = (message = "Forbidden", details?: unknown) =>
  new AppError("forbidden", message, { details });
export const notFound = (what = "Resource") => new AppError("not_found", `${what} not found`);
export const conflict = (message: string, details?: unknown) =>
  new AppError("conflict", message, { details });
export const payloadTooLarge = (message: string, details?: unknown) =>
  new AppError("payload_too_large", message, { details });
export const rateLimited = (retryAfterMs: number) =>
  new AppError("rate_limited", "Too many requests, slow down", { details: { retryAfterMs } });

/** Maps any thrown value to an HTTP status + api-contract error body (unknown errors become 500s). */
export function toApiError(err: unknown): { status: number; body: ApiError } {
  if (isAppError(err)) return { status: err.status, body: err.toJSON() };
  return { status: 500, body: { error: { code: "internal", message: "Internal server error" } } };
}
