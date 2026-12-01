import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

export interface TracesCliPaths {
  /** ~/.config/traces/redact.toml (shared with the traces CLI so deny/allow lists match). */
  redactConfig: string;
  /** ~/.cache/traces/models (shared with the traces CLI so NER models download once). */
  modelsDir: string;
}

/**
 * The traces CLI's XDG locations (same rules as packages/cli/src/paths.ts):
 * `TRACES_CONFIG_DIR` / `TRACES_CACHE_DIR` override, then `XDG_*_HOME` (absolute only), then ~.
 */
export function tracesCliPaths(
  env: Env = process.env,
  home: string = env.HOME || homedir(),
): TracesCliPaths {
  const xdg = (name: string, fallback: string) => {
    const v = env[name];
    return v?.startsWith("/") ? v : fallback;
  };
  const configDir =
    env.TRACES_CONFIG_DIR || join(xdg("XDG_CONFIG_HOME", join(home, ".config")), "traces");
  const cacheDir =
    env.TRACES_CACHE_DIR || join(xdg("XDG_CACHE_HOME", join(home, ".cache")), "traces");
  return {
    redactConfig: join(configDir, "redact.toml"),
    modelsDir: join(cacheDir, "models"),
  };
}
