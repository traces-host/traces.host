/**
 * Public contract of @traces-host/agent-core: the runtime-agnostic part of Traces Code that the
 * OpenCode fork's TracesPlugin (apps/agent overlay) drives. No Effect, no OpenCode imports; the
 * plugin passes plain JSON in and gets plain values back. See docs/AGENT_PLAN.md §6.
 */
import type { Catalog, UsageResponse } from "@traces-host/agent-protocol";

export interface AgentLogger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface AgentCoreOptions {
  /** traces.host origin, e.g. https://traces.host (no trailing slash). */
  apiUrl: string;
  /** Traces Code version (semver); sent as `traces-code/<v>` to web and the gateway. */
  clientVersion: string;
  /** Traces Code state dir; the sync state file (`traces-sync.json`, mode 0600) lives here. */
  stateDir: string;
  /** NER model cache. Default: the traces CLI's (~/.cache/traces/models), so models are shared. */
  modelCacheDir?: string;
  /** redact.toml path. Default: the traces CLI's (~/.config/traces/redact.toml), so lists match. */
  redactConfigPath?: string;
  /** Returns the stored traces.host API key, or null when signed out. */
  getApiKey(): Promise<string | null>;
  /** Called when traces.host rejects the key (401), so the host can clear it and ask to sign in. */
  onUnauthorized?(): void;
  /**
   * Asked once before a NER model download. Resolve false to continue without NER (uploads then
   * carry the `ner_disabled` flag). Absent: never download.
   */
  confirmModelDownload?(info: { model: string; bytes: number }): Promise<boolean>;
  /** Every sync state change, for status lines and toasts. */
  onStatus?(event: SyncEvent): void;
  /** Loads a session tree for upload. Null when the session no longer exists. */
  loadSession: SessionLoader;
  logger?: AgentLogger;
  fetch?: typeof fetch;
  now?(): Date;
}

export interface AgentCore {
  readonly auth: AuthClient;
  readonly gateway: GatewayClient;
  readonly sync: SyncEngine;
  /** Flushes state and stops timers. Pending syncs resume on the next start. */
  dispose(): Promise<void>;
}

// ------------------------------------------------------------------ auth

export interface DeviceLogin {
  /** Code the user confirms in the browser, e.g. "ABCD-EFGH". */
  userCode: string;
  /** Page to open (already includes the code). */
  verificationUrl: string;
  expiresAt: Date;
  /** Polls until approved, denied or expired. Resolves with the new traces.host API key. */
  wait(signal?: AbortSignal): Promise<{ apiKey: string }>;
}

export interface AuthClient {
  startDeviceLogin(): Promise<DeviceLogin>;
  /** The signed-in account, or null when signed out or the key was rejected. */
  whoami(): Promise<{ username: string } | null>;
}

// ------------------------------------------------------------------ gateway

export interface GatewayClient {
  /**
   * Headers for a signed gateway request: authorization, x-tc-client, x-tc-session, x-tc-ts,
   * x-tc-sig. Fetches or refreshes the gateway token as needed (5 minutes before expiry).
   * `url` may be any URL on the gateway origin; only its path and query are signed.
   */
  sign(input: {
    method: string;
    url: string;
    sessionId: string | null;
    body: string | Uint8Array;
  }): Promise<Record<string, string>>;
  /** Absolute URL of the infer endpoint (the gateway origin comes from the token response). */
  inferUrl(): Promise<string>;
  /** The model catalog (cached in memory for 10 minutes, stale-while-revalidate). */
  catalog(): Promise<Catalog>;
  usage(): Promise<UsageResponse>;
  /** Drops the cached token and catalog (after logout or account switch). */
  reset(): void;
}

// ------------------------------------------------------------------ sync

/** One OpenCode session as `Schema.encodeSync(SessionTransfer.Data)` produces it (plain JSON). */
export interface SessionTransferJson {
  info: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
}

export interface SessionBundle {
  root: SessionTransferJson;
  /** Every descendant session (subagents) at any depth; each `info.parentID` names its parent. */
  descendants: SessionTransferJson[];
  /** Traces Code version that recorded the session. */
  agentVersion: string;
  /** Project root, for identity hints and `/workspace/project` path generalization. */
  projectRoot: string | null;
}

export type SessionLoader = (sessionId: string) => Promise<SessionBundle | null>;

export type SyncState =
  /** Nothing to do yet (no turn finished since start). */
  | "idle"
  /** A turn ended; waiting for the debounce / minimum interval. */
  | "scheduled"
  | "syncing"
  | "synced"
  /** Redaction verification found something it couldn't make safe; nothing was uploaded. */
  | "blocked"
  /** A transient failure; retrying with backoff. */
  | "retrying"
  /** The owner deleted the trace on the website; this session no longer syncs. */
  | "detached"
  | "signed_out";

export interface SyncSessionStatus {
  sessionId: string;
  state: SyncState;
  traceId: string | null;
  /** Owner-facing draft URL on traces.host. */
  traceUrl: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  riskFlags: Array<{ code: string; severity: "info" | "warn" | "high"; message: string }>;
}

export interface SyncEvent {
  sessionId: string;
  status: SyncSessionStatus;
  previous: SyncState | null;
}

export interface SyncEngine {
  /** A root session finished a turn (succeeded, failed or interrupted). Debounced and coalesced. */
  turnEnded(sessionId: string): void;
  /** Syncs now, skipping the debounce and minimum interval. Resolves with the final status. */
  syncNow(sessionId: string): Promise<SyncSessionStatus>;
  status(sessionId: string): SyncSessionStatus | null;
  list(): SyncSessionStatus[];
  /** Re-queues sessions a previous run left scheduled, syncing or retrying. */
  resume(): void;
}
