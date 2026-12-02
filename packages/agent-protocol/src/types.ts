/**
 * Shapes shared by the agent, the gateway and web. Not a public API: there are no docs, and the
 * paths and headers may change with any agent release (MIN_AGENT_VERSION gates old clients).
 */

export const HEADERS = {
  client: "x-tc-client",
  session: "x-tc-session",
  timestamp: "x-tc-ts",
  signature: "x-tc-sig",
} as const;

export const GATEWAY_PATHS = {
  catalog: "/tc/1/catalog",
  infer: "/tc/1/infer",
  usage: "/tc/1/usage",
  health: "/healthz",
} as const;

/** Web route the agent calls (with its traces.host API key) to get a gateway token. */
export const TOKEN_ROUTE = "/api/v1/agent/token";

/** Largest request body the gateway accepts (Anthropic Messages JSON, images included). */
export const MAX_INFER_BODY_BYTES = 32 * 1024 * 1024;

export interface TokenResponse {
  token: string;
  signingSecret: string;
  /** ISO timestamp. */
  expiresAt: string;
  /** Gateway origin, e.g. https://gw.traces.host (no trailing slash). */
  gatewayUrl: string;
}

export interface CatalogModel {
  id: string;
  name: string;
  description: string | null;
  contextWindow: number;
  maxOutputTokens: number;
  reasoning: boolean;
  vision: boolean;
  /** USD per 1M tokens, for display; the gateway charges with its own copy. */
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface Catalog {
  models: CatalogModel[];
  defaultModel: string | null;
  /** False when admins switched inference off; the agent shows a notice instead of models. */
  enabled: boolean;
}

export type UsageWindowKind = "5h" | "week";

export const WINDOW_DURATION_MS: Record<UsageWindowKind, number> = {
  "5h": 5 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
};

export interface UsageWindow {
  kind: UsageWindowKind;
  /** null = unlimited. */
  limitUsd: number | null;
  spentUsd: number;
  /** ISO timestamp when the active window resets; null when no window is active. */
  resetsAt: string | null;
}

/** Credit earned by publishing Traces Code traces; spent before the windows (docs/plans/AGENT_PLAN.md §9). */
export interface UsageCredit {
  /** Spendable (unexpired) credit, USD. */
  balanceUsd: number;
  /** Clawbacks the balance couldn't cover, USD; repaid from future credit first. */
  debtUsd: number;
  /** The soonest-expiring credit, or null when there is none. */
  nextExpiry: { usd: number; at: string } | null;
}

export interface UsageResponse {
  enabled: boolean;
  blocked: boolean;
  windows: UsageWindow[];
  credit: UsageCredit;
}

export type GatewayErrorCode =
  | "unauthorized"
  | "bad_signature"
  | "client_outdated"
  | "inference_disabled"
  | "blocked"
  | "limit_reached"
  | "too_many_concurrent"
  | "model_not_found"
  | "no_capacity"
  | "upstream_error"
  | "bad_request"
  | "not_found";

export const GATEWAY_ERROR_STATUS: Record<GatewayErrorCode, number> = {
  unauthorized: 401,
  bad_signature: 401,
  client_outdated: 426,
  inference_disabled: 503,
  blocked: 403,
  limit_reached: 429,
  too_many_concurrent: 429,
  model_not_found: 404,
  no_capacity: 503,
  upstream_error: 502,
  bad_request: 400,
  not_found: 404,
};

/** Anthropic error `type` used in the envelope, so the agent's Anthropic client shows the message. */
export const ANTHROPIC_ERROR_TYPE: Record<GatewayErrorCode, string> = {
  unauthorized: "authentication_error",
  bad_signature: "authentication_error",
  client_outdated: "invalid_request_error",
  inference_disabled: "overloaded_error",
  blocked: "permission_error",
  limit_reached: "rate_limit_error",
  too_many_concurrent: "rate_limit_error",
  model_not_found: "not_found_error",
  no_capacity: "overloaded_error",
  upstream_error: "api_error",
  bad_request: "invalid_request_error",
  not_found: "not_found_error",
};

/** Error body: the Anthropic envelope plus our own details under `tc`. */
export interface GatewayErrorBody {
  type: "error";
  error: { type: string; message: string };
  tc: {
    code: GatewayErrorCode;
    window?: UsageWindowKind;
    resetsAt?: string;
    minVersion?: string;
  };
}

export function gatewayError(
  code: GatewayErrorCode,
  message: string,
  extra: Omit<GatewayErrorBody["tc"], "code"> = {},
): { status: number; body: GatewayErrorBody } {
  return {
    status: GATEWAY_ERROR_STATUS[code],
    body: {
      type: "error",
      error: { type: ANTHROPIC_ERROR_TYPE[code], message },
      tc: { code, ...extra },
    },
  };
}

export function isGatewayErrorBody(v: unknown): v is GatewayErrorBody {
  if (!v || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  return b.type === "error" && typeof b.tc === "object" && b.tc !== null;
}

/** micro-USD (integer) → USD. */
export const microsToUsd = (micros: number): number => micros / 1_000_000;
/** USD → micro-USD, rounded. */
export const usdToMicros = (usd: number): number => Math.round(usd * 1_000_000);
