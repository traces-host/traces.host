import type { AgentId, LocalAgentId, Trace } from "@traces-host/format";

/** Environment used to locate agent data. Defaults to the real process env / home dir. */
export interface DiscoverEnv {
  home: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
}

export interface DiscoverOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  agents?: AgentId[];
}

/** A cheap pointer to a local session (no full parse). */
export interface SessionRef {
  agent: LocalAgentId;
  /** Agent-native session id. */
  sessionId: string;
  /** File (or SQLite db) holding the session. */
  path: string;
  /** Working directory of the session, when known cheaply. Local only; never uploaded. */
  projectPath: string | null;
  mtimeMs: number;
  sizeBytes: number;
  /** Adapter-specific data (e.g. related subagent files, db row ids). */
  extra?: Record<string, unknown>;
}

export interface SessionSummary {
  ref: SessionRef;
  /** First user prompt line (unredacted, local display only). */
  title: string;
  startedAt: string | null;
  updatedAt: string | null;
  messageCount: number;
  model: string | null;
  totalTokens: number | null;
}

export interface ParseResult {
  /** Unredacted canonical trace. Must go through @traces-host/redact before leaving the machine. */
  trace: Trace;
  warnings: string[];
  /** Stable key `${agent}:${sessionId}` (hashed by the CLI before upload). */
  sessionKey: string;
  /** Project root/cwd, passed to the redactor as an identity hint. */
  projectRoot: string | null;
  /**
   * Every other working directory the session (or its subagents) ran in, such as a worktree
   * outside the project. Passed to the redactor as `IdentityHints.extraRoots`.
   */
  extraRoots?: string[];
}

export interface AgentAdapter {
  agent: LocalAgentId;
  discover(env: DiscoverEnv): AsyncIterable<SessionRef>;
  summarize(ref: SessionRef): Promise<SessionSummary>;
  parse(ref: SessionRef): Promise<ParseResult>;
}
