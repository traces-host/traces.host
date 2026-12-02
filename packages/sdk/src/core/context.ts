import { ApiClient, type FetchLike, normalizeBaseUrl } from "../api/client.js";
import type { ClientIdentity } from "../identity.js";
import { type Env, type Paths, resolvePaths } from "../paths.js";
import { AuthManager } from "./auth.js";
import { loadRedactConfig, type RedactConfig } from "./config.js";
import { CredentialStore, type Keyring, loadNativeKeyring } from "./credentials.js";
import { StateStore } from "./state.js";

export const DEFAULT_API_URL = "https://traces.host";

export interface ContextOptions {
  /** The traces CLI version and package this context reports to traces.host. */
  client: ClientIdentity;
  api?: string;
  env?: Env;
  fetch?: FetchLike;
  keyring?: Keyring | null | (() => Promise<Keyring | null>);
  paths?: Paths;
  now?: () => number;
}

export interface TracesContext {
  apiBase: string;
  env: Env;
  paths: Paths;
  credentials: CredentialStore;
  auth: AuthManager;
  client: ApiClient;
  state: StateStore;
  loadConfig(): Promise<RedactConfig>;
}

export function createContext(opts: ContextOptions): TracesContext {
  const env = opts.env ?? process.env;
  const allowInsecureHttp = env.TRACES_ALLOW_INSECURE_HTTP === "1";
  const apiBase = normalizeBaseUrl(opts.api || env.TRACES_API_URL || DEFAULT_API_URL, {
    allowInsecureHttp,
  });
  const paths = opts.paths ?? resolvePaths(env);
  const credentials = new CredentialStore(paths.credentials, opts.keyring ?? loadNativeKeyring);
  const auth = new AuthManager(apiBase, credentials, { env, fetch: opts.fetch, now: opts.now });
  const client = new ApiClient({
    baseUrl: apiBase,
    allowInsecureHttp,
    client: opts.client,
    fetch: opts.fetch,
    tokens: auth,
  });
  const state = new StateStore(paths.uploadsState);
  return {
    apiBase,
    env,
    paths,
    credentials,
    auth,
    client,
    state,
    loadConfig: () => loadRedactConfig(paths.redactConfig),
  };
}
