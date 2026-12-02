/**
 * Public contract of @traces-host/agent-core: the runtime-agnostic part of Traces Code that the
 * OpenCode fork's TracesPlugin (apps/agent overlay) drives. No Effect, no OpenCode imports; the
 * plugin passes plain values in and gets plain values back. See docs/plans/AGENT_PLAN.md §6.
 *
 * The agent never uploads, redacts or runs NER itself: sessions are uploaded by the user's
 * installed traces CLI, either directly (`traces upload`) or when the user asks from Traces Code
 * (`/traces upload`), which drives that CLI with `TracesCli` (src/cli).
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
  /** Returns the stored traces.host API key, or null when signed out. */
  getApiKey(): Promise<string | null>;
  /** Called when traces.host rejects the key (401), so the host can clear it and ask to sign in. */
  onUnauthorized?(): void;
  logger?: AgentLogger;
  fetch?: typeof fetch;
  now?(): Date;
}

export interface AgentCore {
  readonly auth: AuthClient;
  readonly gateway: GatewayClient;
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
   * `sessionId` is the ROOT session of the request's session tree (see SessionRoots): the
   * gateway records usage per session key, and credit is verified against the trace's root.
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
  /** The usage windows and credit. A gateway that predates credit reports none (all zero). */
  usage(): Promise<UsageResponse>;
  /** Drops the cached token and catalog (after logout or account switch). */
  reset(): void;
}
