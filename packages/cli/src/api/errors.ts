import { CLI_VERSION, NPM_PACKAGE } from "../version.js";

export class CliError extends Error {
  override name = "CliError";
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export class ApiRequestError extends CliError {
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

export class NotLoggedInError extends CliError {
  override name = "NotLoggedInError";
  constructor() {
    super("You're not logged in. Run `traces login` (or set TRACES_TOKEN for CI).");
  }
}

export class UnauthorizedError extends ApiRequestError {
  override name = "UnauthorizedError";
  constructor(serverMessage?: string) {
    super(
      401,
      "unauthorized",
      `Your login is missing, expired or was revoked${serverMessage ? ` (${serverMessage})` : ""}. Run \`traces login\`.`,
    );
  }
}

export class UpgradeRequiredError extends ApiRequestError {
  override name = "UpgradeRequiredError";
  constructor(host: string, serverMessage?: string, details?: unknown) {
    super(
      426,
      "upgrade_required",
      `This version of the traces CLI (${CLI_VERSION}) is no longer accepted by ${host}` +
        `${serverMessage ? `: ${serverMessage}` : ""}.\n` +
        `Upgrade with \`npm install -g ${NPM_PACKAGE}@latest\` or run \`npx ${NPM_PACKAGE}@latest\`.`,
      details,
    );
  }
}

export class NetworkError extends CliError {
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
