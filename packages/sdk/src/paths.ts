import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

export interface Paths {
  configDir: string;
  stateDir: string;
  cacheDir: string;
  /** ~/.config/traces/redact.toml */
  redactConfig: string;
  /** ~/.config/traces/credentials.json (fallback when the OS keychain is unavailable) */
  credentials: string;
  /** ~/.local/state/traces/uploads.json */
  uploadsState: string;
  /** ~/.cache/traces/summaries.json */
  summaryCache: string;
  /** ~/.cache/traces/models (NER weights) */
  modelsDir: string;
}

/**
 * XDG-style locations (also used on macOS, where these are the conventional CLI paths).
 * `TRACES_CONFIG_DIR` / `TRACES_STATE_DIR` / `TRACES_CACHE_DIR` override each directory.
 */
export function resolvePaths(env: Env = process.env, home: string = env.HOME || homedir()): Paths {
  const xdg = (name: string, fallback: string) => {
    const v = env[name];
    return v?.startsWith("/") ? v : fallback;
  };
  const configDir =
    env.TRACES_CONFIG_DIR || join(xdg("XDG_CONFIG_HOME", join(home, ".config")), "traces");
  const stateDir =
    env.TRACES_STATE_DIR || join(xdg("XDG_STATE_HOME", join(home, ".local", "state")), "traces");
  const cacheDir =
    env.TRACES_CACHE_DIR || join(xdg("XDG_CACHE_HOME", join(home, ".cache")), "traces");
  return {
    configDir,
    stateDir,
    cacheDir,
    redactConfig: join(configDir, "redact.toml"),
    credentials: join(configDir, "credentials.json"),
    uploadsState: join(stateDir, "uploads.json"),
    summaryCache: join(cacheDir, "summaries.json"),
    modelsDir: join(cacheDir, "models"),
  };
}
