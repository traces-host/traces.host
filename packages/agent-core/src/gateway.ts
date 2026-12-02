/**
 * Gateway client (docs/plans/AGENT_PLAN.md §3): short-lived token from web, per-request signatures,
 * cached catalog, usage.
 */
import {
  type Catalog,
  GATEWAY_PATHS,
  isGatewayErrorBody,
  sessionKey,
  signedHeaders,
  TOKEN_ROUTE,
  type TokenResponse,
  type UsageCredit,
  type UsageResponse,
} from "@traces-host/agent-protocol";
import type { TracesApi } from "./api.js";
import { GatewayError, NetworkError, UpgradeRequiredError } from "./errors.js";
import type { AgentLogger, GatewayClient } from "./types.js";
import { errorMessage, isRecord, stripTrailingSlash } from "./util.js";

/** Refresh the token this long before it expires. */
export const TOKEN_REFRESH_SKEW_MS = 5 * 60_000;
export const CATALOG_TTL_MS = 10 * 60_000;

interface CachedToken {
  token: string;
  signingSecret: string;
  expiresAt: number;
  gatewayUrl: string;
}

export interface GatewayOptions {
  api: TracesApi;
  clientVersion: string;
  fetch: typeof fetch;
  now(): number;
  logger: AgentLogger;
}

function parseToken(v: unknown): CachedToken | null {
  if (!isRecord(v)) return null;
  const t = v as Partial<TokenResponse>;
  if (
    typeof t.token !== "string" ||
    typeof t.signingSecret !== "string" ||
    typeof t.gatewayUrl !== "string" ||
    typeof t.expiresAt !== "string"
  )
    return null;
  const expiresAt = Date.parse(t.expiresAt);
  if (Number.isNaN(expiresAt)) return null;
  try {
    new URL(t.gatewayUrl);
  } catch {
    return null;
  }
  return {
    token: t.token,
    signingSecret: t.signingSecret,
    expiresAt,
    gatewayUrl: stripTrailingSlash(t.gatewayUrl),
  };
}

function isCatalog(v: unknown): v is Catalog {
  return isRecord(v) && Array.isArray(v.models) && typeof v.enabled === "boolean";
}

function isUsage(v: unknown): v is Omit<UsageResponse, "credit"> & { credit?: unknown } {
  return isRecord(v) && Array.isArray(v.windows) && typeof v.enabled === "boolean";
}

const NO_CREDIT: UsageCredit = { balanceUsd: 0, debtUsd: 0, nextExpiry: null };

/** The usage response's credit, or none when the gateway predates credit or sent something else. */
function parseCredit(v: unknown): UsageCredit {
  if (!isRecord(v) || typeof v.balanceUsd !== "number" || typeof v.debtUsd !== "number")
    return NO_CREDIT;
  const next = isRecord(v.nextExpiry) ? v.nextExpiry : null;
  return {
    balanceUsd: v.balanceUsd,
    debtUsd: v.debtUsd,
    nextExpiry:
      next && typeof next.usd === "number" && typeof next.at === "string"
        ? { usd: next.usd, at: next.at }
        : null,
  };
}

export class Gateway implements GatewayClient {
  #token: CachedToken | null = null;
  #tokenFetch: Promise<CachedToken> | null = null;
  #catalog: { value: Catalog; at: number } | null = null;
  #catalogFetch: Promise<Catalog> | null = null;
  /** Bumped by reset() so in-flight fetches started before it don't repopulate the caches. */
  #generation = 0;

  constructor(private readonly opts: GatewayOptions) {}

  /** The current gateway token, fetched or refreshed (single-flight) when within 5 min of expiry. */
  async token(): Promise<CachedToken> {
    const t = this.#token;
    if (t && t.expiresAt - this.opts.now() > TOKEN_REFRESH_SKEW_MS) return t;
    if (!this.#tokenFetch) {
      const generation = this.#generation;
      const p = (async () => {
        const raw = await this.opts.api.post(TOKEN_ROUTE, {}, { timeoutMs: 20_000 });
        const parsed = parseToken(raw);
        if (!parsed)
          throw new GatewayError(0, "bad_response", "Unexpected token response from traces.host.");
        if (generation === this.#generation) this.#token = parsed;
        return parsed;
      })();
      this.#tokenFetch = p;
      p.then(
        () => this.#clearTokenFetch(p),
        () => this.#clearTokenFetch(p),
      );
    }
    try {
      return await this.#tokenFetch;
    } catch (err) {
      // A failed early refresh keeps using the current token while it is still valid.
      if (t && t.expiresAt - this.opts.now() > 30_000) return t;
      throw err;
    }
  }

  #clearTokenFetch(p: Promise<CachedToken>): void {
    if (this.#tokenFetch === p) this.#tokenFetch = null;
  }

  async sign(input: {
    method: string;
    url: string;
    sessionId: string | null;
    body: string | Uint8Array;
  }): Promise<Record<string, string>> {
    const t = await this.token();
    const u = new URL(input.url, `${t.gatewayUrl}/`);
    return signedHeaders({
      token: t.token,
      signingSecret: t.signingSecret,
      clientVersion: this.opts.clientVersion,
      method: input.method,
      pathAndQuery: `${u.pathname}${u.search}`,
      session: input.sessionId ? await sessionKey(input.sessionId) : "",
      body: input.body,
      now: new Date(this.opts.now()),
    });
  }

  async inferUrl(): Promise<string> {
    return `${(await this.token()).gatewayUrl}${GATEWAY_PATHS.infer}`;
  }

  async catalog(): Promise<Catalog> {
    const c = this.#catalog;
    if (c && this.opts.now() - c.at < CATALOG_TTL_MS) return c.value;
    if (c) {
      // Stale: serve it now and revalidate in the background; keep it if that fails.
      this.#refreshCatalog().catch((err) =>
        this.opts.logger.warn("catalog refresh failed; serving the cached catalog", {
          error: errorMessage(err),
        }),
      );
      return c.value;
    }
    return this.#refreshCatalog();
  }

  #refreshCatalog(): Promise<Catalog> {
    if (!this.#catalogFetch) {
      const generation = this.#generation;
      const p = (async () => {
        const raw = await this.#get(GATEWAY_PATHS.catalog);
        if (!isCatalog(raw))
          throw new GatewayError(
            0,
            "bad_response",
            "Unexpected catalog response from the gateway.",
          );
        if (generation === this.#generation) this.#catalog = { value: raw, at: this.opts.now() };
        return raw;
      })();
      this.#catalogFetch = p;
      const clear = () => {
        if (this.#catalogFetch === p) this.#catalogFetch = null;
      };
      p.then(clear, clear);
    }
    return this.#catalogFetch;
  }

  async usage(): Promise<UsageResponse> {
    const raw = await this.#get(GATEWAY_PATHS.usage);
    if (!isUsage(raw))
      throw new GatewayError(0, "bad_response", "Unexpected usage response from the gateway.");
    return { ...raw, credit: parseCredit(raw.credit) };
  }

  reset(): void {
    this.#generation++;
    this.#token = null;
    this.#tokenFetch = null;
    this.#catalog = null;
    this.#catalogFetch = null;
  }

  /** Signed GET; a 401 drops the token and retries once with a fresh one. */
  async #get(path: string, retried = false): Promise<unknown> {
    const t = await this.token();
    const url = `${t.gatewayUrl}${path}`;
    const headers = await this.sign({ method: "GET", url, sessionId: null, body: "" });
    let res: Response;
    try {
      res = await this.opts.fetch(url, {
        method: "GET",
        headers: { ...headers, accept: "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new NetworkError(url, err);
    }
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    if (res.ok) return json;
    if (res.status === 401 && !retried) {
      if (this.#token === t) this.#token = null;
      return this.#get(path, true);
    }
    const tc = isGatewayErrorBody(json) ? json : null;
    const message = tc?.error.message ?? `Gateway request failed with HTTP ${res.status}`;
    if (res.status === 426 || tc?.tc.code === "client_outdated")
      throw new UpgradeRequiredError(
        this.opts.clientVersion,
        new URL(url).host,
        tc?.error.message,
        {
          minVersion: tc?.tc.minVersion,
        },
      );
    throw new GatewayError(res.status, tc?.tc.code ?? `http_${res.status}`, message, {
      ...(tc?.tc.window ? { window: tc.tc.window } : {}),
      ...(tc?.tc.resetsAt ? { resetsAt: tc.tc.resetsAt } : {}),
    });
  }
}
