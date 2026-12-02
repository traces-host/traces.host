import { homedir } from "node:os";
import { LOCAL_AGENT_IDS, type LocalAgentId } from "@traces-host/format";
import { claudeCodeAdapter } from "./adapters/claude-code.js";
import { codexAdapter } from "./adapters/codex.js";
import type { AdapterImpl } from "./adapters/common.js";
import { geminiCliAdapter } from "./adapters/gemini-cli.js";
import { opencodeAdapter } from "./adapters/opencode.js";
import { piAdapter } from "./adapters/pi.js";
import { tracesCodeAdapter } from "./adapters/traces-code.js";
import type {
  AgentAdapter,
  DiscoverEnv,
  DiscoverOptions,
  ParseResult,
  SessionRef,
  SessionSummary,
} from "./types.js";
import { statSafe } from "./util/fs.js";

export * from "./types.js";
export {
  maxSessionBytes,
  SESSION_BYTES_CEILING,
  SessionTooLargeError,
} from "./util/fs.js";
export { PARSER_VERSION } from "./version.js";

const impls: Record<LocalAgentId, AdapterImpl> = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
  pi: piAdapter,
  opencode: opencodeAdapter,
  "gemini-cli": geminiCliAdapter,
  "traces-code": tracesCodeAdapter,
};

export const adapters: Record<LocalAgentId, AgentAdapter> = impls;

function resolveEnv(opts: DiscoverOptions): DiscoverEnv {
  return {
    home: opts.home ?? homedir(),
    env: opts.env ?? process.env,
    platform: opts.platform ?? process.platform,
  };
}

/** Agents to scan: all of them, or the ones asked for. */
function selected(opts: DiscoverOptions): LocalAgentId[] {
  return opts.agents?.length
    ? LOCAL_AGENT_IDS.filter((a) => opts.agents!.includes(a))
    : [...LOCAL_AGENT_IDS];
}

/** Discovers local sessions for all (or selected) agents, newest first. */
export async function discoverSessions(opts: DiscoverOptions = {}): Promise<SessionRef[]> {
  const env = resolveEnv(opts);
  const lists = await Promise.all(
    selected(opts).map(async (agent) => {
      const out: SessionRef[] = [];
      try {
        for await (const ref of impls[agent].discover(env)) out.push(ref);
      } catch {
        // A broken agent directory must not hide the other agents' sessions.
      }
      return out;
    }),
  );
  return lists.flat().sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export async function summarizeSession(ref: SessionRef): Promise<SessionSummary> {
  return impls[ref.agent].summarize(ref);
}

export async function parseSession(ref: SessionRef): Promise<ParseResult> {
  return impls[ref.agent].parse(ref);
}

/** Which agents have a data directory on this machine (for `traces doctor`). */
export async function detectAgents(
  opts: DiscoverOptions = {},
): Promise<{ agent: LocalAgentId; path: string; found: boolean }[]> {
  const env = resolveEnv(opts);
  const out: { agent: LocalAgentId; path: string; found: boolean }[] = [];
  for (const agent of selected(opts)) {
    const roots = impls[agent].roots(env);
    let found: string | null = null;
    for (const r of roots) if (!found && (await statSafe(r))) found = r;
    out.push({ agent, path: found ?? roots[0]!, found: found !== null });
  }
  return out;
}
