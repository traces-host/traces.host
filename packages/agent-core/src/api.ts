/** Minimal traces.host REST client (bearer API key, `x-traces-client`, api-contract errors). */
import { API_PREFIX, ApiError as ApiErrorBody, CLIENT_HEADER } from "@traces-host/api-contract";
import { REDACTOR_VERSION } from "@traces-host/redact";
import {
  ApiError,
  NetworkError,
  NotSignedInError,
  UnauthorizedError,
  UpgradeRequiredError,
} from "./errors.js";
import type { AgentLogger } from "./types.js";
import { parseRetryAfter, stripTrailingSlash } from "./util.js";
import { AGENT_ID } from "./version.js";

/** "redact@0.2.0" → "0.2.0" */
export function bareVersion(tagged: string): string {
  const at = tagged.lastIndexOf("@");
  return at >= 0 ? tagged.slice(at + 1) : tagged;
}

/** `x-traces-client`: `traces-code/<version> redact/<version>`. */
export function clientHeaderValue(clientVersion: string): string {
  return `${AGENT_ID}/${clientVersion} redact/${bareVersion(REDACTOR_VERSION)}`;
}

/** The part of a zod schema the client uses (api-contract's schemas satisfy it). */
export interface SchemaLike<T> {
  safeParse(
    value: unknown,
  ): { success: true; data: T } | { success: false; error: { message: string } };
}

export interface TracesApiOptions {
  apiUrl: string;
  clientVersion: string;
  getApiKey(): Promise<string | null>;
  onUnauthorized?(): void;
  fetch: typeof fetch;
  logger: AgentLogger;
  now(): number;
}

export interface RequestOptions<T> {
  body?: unknown;
  schema?: SchemaLike<T>;
  /** Send the bearer API key (default true). */
  auth?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class TracesApi {
  readonly apiUrl: string;

  constructor(private readonly opts: TracesApiOptions) {
    this.apiUrl = stripTrailingSlash(opts.apiUrl);
  }

  get clientVersion(): string {
    return this.opts.clientVersion;
  }

  get fetch(): typeof fetch {
    return this.opts.fetch;
  }

  /** `path` is relative to `/api/v1` unless it already starts with `/api/`. */
  url(path: string): string {
    return `${this.apiUrl}${path.startsWith("/api/") ? "" : API_PREFIX}${path}`;
  }

  /** Owner-facing website URL. */
  webUrl(path: string): string {
    return `${this.apiUrl}${path}`;
  }

  get<T>(path: string, opts: Omit<RequestOptions<T>, "body"> = {}): Promise<T> {
    return this.request("GET", path, opts);
  }

  post<T>(path: string, body: unknown, opts: Omit<RequestOptions<T>, "body"> = {}): Promise<T> {
    return this.request("POST", path, { ...opts, body });
  }

  async request<T>(method: string, path: string, opts: RequestOptions<T> = {}): Promise<T> {
    const wantAuth = opts.auth !== false;
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": `${AGENT_ID}/${this.opts.clientVersion}`,
      [CLIENT_HEADER]: clientHeaderValue(this.opts.clientVersion),
    };
    if (wantAuth) {
      const key = await this.opts.getApiKey();
      if (!key) throw new NotSignedInError();
      headers.authorization = `Bearer ${key}`;
    }
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const url = this.url(path);
    const signals = [opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 30_000)].filter(
      (s): s is AbortSignal => Boolean(s),
    );
    this.opts.logger.debug("traces.host request", { method, path });
    let res: Response;
    try {
      res = await this.opts.fetch(url, { method, headers, body, signal: AbortSignal.any(signals) });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      throw new NetworkError(url, err);
    }
    return this.#handle(res, wantAuth, opts.schema);
  }

  async #handle<T>(res: Response, sentAuth: boolean, schema?: SchemaLike<T>): Promise<T> {
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) throw this.errorFor(res, json, sentAuth);
    if (!schema) return json as T;
    const r = schema.safeParse(json);
    if (!r.success) {
      this.opts.logger.debug("response validation failed", { error: r.error.message });
      throw new ApiError(res.status, "bad_response", "Unexpected response from traces.host.");
    }
    return r.data;
  }

  /** Maps an error response to an ApiError subclass (calls onUnauthorized on a 401). */
  errorFor(res: Response, json: unknown, sentAuth: boolean): ApiError {
    const parsed = ApiErrorBody.safeParse(json);
    const msg = parsed.success ? parsed.data.error.message : undefined;
    const code = parsed.success ? parsed.data.error.code : `http_${res.status}`;
    const details = parsed.success ? parsed.data.error.details : undefined;
    if (res.status === 426 || code === "upgrade_required")
      return new UpgradeRequiredError(
        this.opts.clientVersion,
        new URL(this.apiUrl).host,
        msg,
        details,
      );
    if (res.status === 401) {
      if (sentAuth) {
        try {
          this.opts.onUnauthorized?.();
        } catch (err) {
          this.opts.logger.warn("onUnauthorized threw", { error: String(err) });
        }
      }
      return new UnauthorizedError(msg);
    }
    const retryable =
      res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
    return new ApiError(
      res.status,
      code,
      msg ?? `traces.host request failed with HTTP ${res.status}`,
      {
        retryable,
        retryAfterMs:
          res.status === 429 || res.status === 503
            ? parseRetryAfter(res.headers.get("retry-after"), this.opts.now())
            : null,
        details,
      },
    );
  }
}
