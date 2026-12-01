export type * from "./types.js";

import { join } from "node:path";
import { TracesApi } from "./api.js";
import { createAuthClient } from "./auth.js";
import { Gateway } from "./gateway.js";
import { tracesCliPaths } from "./paths.js";
import { Redactor } from "./redaction.js";
import { STATE_FILE, SyncStateStore } from "./state.js";
import { realClock, SyncEngine } from "./sync.js";
import type { AgentCore, AgentCoreOptions } from "./types.js";
import { Uploader } from "./uploader.js";
import { silentLogger, stripTrailingSlash } from "./util.js";

export {
  AgentCoreError,
  ApiError,
  DetachedError,
  DeviceLoginError,
  type DeviceLoginErrorCode,
  GatewayError,
  NetworkError,
  NotSignedInError,
  RedactConfigError,
  UnauthorizedError,
  UpgradeRequiredError,
} from "./errors.js";
export { AGENT_CORE_VERSION } from "./version.js";

/** Wires the auth client, gateway client and sync engine around one traces.host origin. */
export function createAgentCore(opts: AgentCoreOptions): AgentCore {
  const logger = opts.logger ?? silentLogger;
  const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const now = () => (opts.now ? opts.now().getTime() : Date.now());
  const apiUrl = stripTrailingSlash(opts.apiUrl);
  const cli = tracesCliPaths();
  const store = SyncStateStore.load(join(opts.stateDir, STATE_FILE), logger);

  let gateway: Gateway | null = null;
  let sync: SyncEngine | null = null;
  /** whoami runs at most once per sign-in to learn the username (a redaction identity hint). */
  let identityChecked = false;

  const api = new TracesApi({
    apiUrl,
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

  gateway = new Gateway({ api, clientVersion: opts.clientVersion, fetch: fetchImpl, now, logger });

  const auth = createAuthClient({
    api,
    now,
    onLogin: () => {
      // Possibly another account: forget the cached identity and gateway token. The host stores
      // the new key right after wait() resolves; requeued syncs run after the debounce and find it.
      store.setGithubUsername(null);
      identityChecked = false;
      gateway?.reset();
      sync?.requeueSignedOut();
    },
    onIdentity: (username) => store.setGithubUsername(username),
  });

  const redactor = new Redactor({
    redactConfigPath: opts.redactConfigPath ?? cli.redactConfig,
    modelCacheDir: opts.modelCacheDir ?? cli.modelsDir,
    confirmModelDownload: opts.confirmModelDownload,
    isNerDeclined: (choice) => store.isNerDeclined(choice),
    recordNerDeclined: (choice) => store.recordNerDeclined(choice),
    githubUsername: () => store.githubUsername,
    logger,
  });

  sync = new SyncEngine({
    apiUrl,
    store,
    loadSession: opts.loadSession,
    getApiKey: opts.getApiKey,
    redactor,
    uploader: new Uploader({ api, logger }),
    onStatus: opts.onStatus,
    logger,
    clock: { ...realClock, now },
    ensureIdentity: async () => {
      if (identityChecked || store.githubUsername) return;
      identityChecked = true;
      try {
        await auth.whoami();
      } catch (err) {
        identityChecked = false;
        throw err;
      }
    },
  });

  const engine = sync;
  return {
    auth,
    gateway,
    sync: engine,
    async dispose() {
      await engine.dispose();
    },
  };
}
