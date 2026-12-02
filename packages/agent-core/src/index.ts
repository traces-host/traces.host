export type * as CliProtocol from "@traces-host/cli-protocol";
export type * from "./types.js";

import { TracesApi } from "./api.js";
import { createAuthClient } from "./auth.js";
import { Gateway } from "./gateway.js";
import type { AgentCore, AgentCoreOptions } from "./types.js";
import { silentLogger, stripTrailingSlash } from "./util.js";

export {
  CliExitedError,
  CliOutdatedError,
  INSTALL_CLI_COMMAND,
  isNerRequiredError,
  LineQueue,
  type LineTransport,
  type RequestOptions as CliRequestOptions,
  TracesCli,
  TracesCliError,
  type TracesCliOptions,
  UPDATE_CLI_COMMAND,
} from "./cli/client.js";
export * from "./cli/describe.js";
export {
  AgentCoreError,
  ApiError,
  DeviceLoginError,
  type DeviceLoginErrorCode,
  GatewayError,
  NetworkError,
  NotSignedInError,
  UnauthorizedError,
  UpgradeRequiredError,
} from "./errors.js";
export { MAX_SESSION_DEPTH, SessionRoots, type SessionRootsOptions } from "./sessions.js";
export { AGENT_CORE_VERSION } from "./version.js";

/** Wires the auth client and gateway client around one traces.host origin. */
export function createAgentCore(opts: AgentCoreOptions): AgentCore {
  const logger = opts.logger ?? silentLogger;
  const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const now = () => (opts.now ? opts.now().getTime() : Date.now());

  // The gateway is built on the API client, whose 401 handler drops the gateway's token.
  let gateway: Gateway | undefined;
  const api = new TracesApi({
    apiUrl: stripTrailingSlash(opts.apiUrl),
    clientVersion: opts.clientVersion,
    getApiKey: opts.getApiKey,
    onUnauthorized: () => {
      gateway?.reset();
      opts.onUnauthorized?.();
    },
    fetch: fetchImpl,
    logger,
    now,
  });
  const client = new Gateway({
    api,
    clientVersion: opts.clientVersion,
    fetch: fetchImpl,
    now,
    logger,
  });
  gateway = client;

  const auth = createAuthClient({
    api,
    now,
    // Possibly another account: forget the previous account's gateway token and catalog.
    onLogin: () => client.reset(),
  });

  return { auth, gateway: client };
}
