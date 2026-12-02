import type { ClientIdentity } from "../identity.js";

export class TracesError extends Error {
  override name = "TracesError";
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export class ApiRequestError extends TracesError {
  override name = "ApiRequestError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export class NotLoggedInError extends TracesError {
  override name = "NotLoggedInError";
  constructor() {
    super("You're not logged in. Run `traces login` (or set TRACES_TOKEN for CI).");
  }
}

export class UnauthorizedError extends ApiRequestError {
  override name = "UnauthorizedError";
  /** `fromEnv`: the rejected token came from TRACES_TOKEN, which `traces login` can't replace. */
  constructor(serverMessage?: string, opts: { fromEnv?: boolean } = {}) {
    const why = serverMessage ? ` (${serverMessage})` : "";
    super(
      401,
      "unauthorized",
      opts.fromEnv
        ? `The API key in TRACES_TOKEN is invalid, expired or was revoked${why}. Create a new key in Settings → CLI & API tokens and update TRACES_TOKEN.`
        : `Your login is missing, expired or was revoked${why}. Run \`traces login\` again to sign in.`,
    );
  }
}

export class UpgradeRequiredError extends ApiRequestError {
  override name = "UpgradeRequiredError";
  constructor(host: string, client: ClientIdentity, serverMessage?: string, details?: unknown) {
    super(
      426,
      "upgrade_required",
      `This version of the traces CLI (${client.version}) is no longer accepted by ${host}` +
        `${serverMessage ? `: ${serverMessage}` : ""}.\n` +
        `Upgrade with \`npm install -g ${client.packageName}@latest\` or run \`npx ${client.packageName}@latest\`.`,
      details,
    );
  }
}

export class NetworkError extends TracesError {
  override name = "NetworkError";
  constructor(url: string, cause: unknown) {
    const c = cause as { cause?: { code?: string; message?: string }; message?: string };
    const reason = c?.cause?.code ?? c?.cause?.message ?? c?.message ?? String(cause);
    let host = url;
    try {
      host = new URL(url).origin;
    } catch {}
    super(`Could not reach ${host} (${reason}).`);
  }
}

/** `details.reason` of an API error body, when present. */
export function errorReason(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const reason = (details as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : undefined;
}

/** 403 `terms_required`: publishing needs the current Terms of Service accepted first. */
export class TermsRequiredError extends ApiRequestError {
  override name = "TermsRequiredError";
  constructor(origin: string, details?: unknown) {
    super(
      403,
      "forbidden",
      "Publishing requires accepting the current traces.host Terms of Service and Disclaimer " +
        "and having read the Privacy notice; nothing was published.\n" +
        `Accept them at ${origin}/settings/account, or publish again from the CLI and accept ` +
        "when asked.",
      details,
    );
  }
}

/** An action needs the user's explicit consent first (e.g. the one-time upload disclaimer). */
export class ConsentRequiredError extends TracesError {
  override name = "ConsentRequiredError";
  constructor(
    readonly consent: "disclaimer",
    message = "Accept the traces.host disclaimer before uploading (use at your own risk; published traces are CC0-1.0).",
  ) {
    super(message);
  }
}
