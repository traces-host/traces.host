import { API_PREFIX, ApiError, CLIENT_HEADER } from "@traces-host/api-contract";
import type { z } from "zod";
import { type ClientIdentity, clientHeaderValue } from "../identity.js";
import { debug } from "../util/log.js";
import {
  ApiRequestError,
  errorReason,
  NetworkError,
  NotLoggedInError,
  TermsRequiredError,
  UnauthorizedError,
  UpgradeRequiredError,
} from "./errors.js";

export type FetchLike = typeof fetch;

/** Supplies bearer tokens; implemented by AuthManager. */
export interface TokenProvider {
  getToken(): Promise<string | null>;
  /** Called once after a 401. Returns a fresh token, or null when refreshing isn't possible. */
  refreshAfterUnauthorized(): Promise<string | null>;
  /** True when the token comes from TRACES_TOKEN (so the 401 hint can say so). */
  usesEnvToken?(): boolean;
}

export interface RequestOptions<T> {
  body?: unknown;
  schema?: z.ZodType<T>;
  /** Send the bearer token (default true). */
  auth?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  query?: Record<string, string | number | boolean | undefined>;
}

export interface ApiClientOptions {
  baseUrl: string;
  /** Accept a plain `http://` URL for a non-loopback host (`TRACES_ALLOW_INSECURE_HTTP=1`). */
  allowInsecureHttp?: boolean;
  /** Sent in `x-traces-client`; also names the version in upgrade errors. */
  client: ClientIdentity;
  fetch?: FetchLike;
  tokens?: TokenProvider | null;
}

/**
 * Hosts where plain http never leaves the machine: `localhost`, `*.localhost`, `127.0.0.0/8` and
 * `[::1]`. The WHATWG parser has already normalised the hostname (lower case, dotted IPv4).
 */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  );
}

export interface NormalizeBaseUrlOptions {
  /** Accept `http://` for any host. Off by default: the API token would travel in clear text. */
  allowInsecureHttp?: boolean;
}

export function normalizeBaseUrl(url: string, opts: NormalizeBaseUrlOptions = {}): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ApiRequestError(0, "bad_request", `Invalid API URL: ${url}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new ApiRequestError(0, "bad_request", `API URL must be http(s): ${url}`);
  }
  if (u.protocol === "http:" && !opts.allowInsecureHttp && !isLoopbackHost(u.hostname)) {
    throw new ApiRequestError(
      0,
      "bad_request",
      `Refusing to send your traces.host token over plain http to ${u.host}. Use https, or set ` +
        "TRACES_ALLOW_INSECURE_HTTP=1 if you really mean it (http is always allowed for localhost).",
    );
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

export class ApiClient {
  readonly baseUrl: string;
  readonly fetch: FetchLike;
  readonly tokens: TokenProvider | null;
  readonly client: ClientIdentity;

  constructor(opts: ApiClientOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl, { allowInsecureHttp: opts.allowInsecureHttp });
    this.client = opts.client;
    this.fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.tokens = opts.tokens ?? null;
  }

  get origin(): string {
    return new URL(this.baseUrl).origin;
  }

  /** Website URL for a path (the API and the site share an origin). */
  webUrl(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  url(path: string, query?: RequestOptions<unknown>["query"]): string {
    const u = new URL(`${this.baseUrl}${API_PREFIX}${path}`);
    for (const [k, v] of Object.entries(query ?? {}))
      if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  async get<T>(path: string, opts: Omit<RequestOptions<T>, "body"> = {}): Promise<T> {
    return this.request("GET", path, opts);
  }

  async post<T>(
    path: string,
    body: unknown,
    opts: Omit<RequestOptions<T>, "body"> = {},
  ): Promise<T> {
    return this.request("POST", path, { ...opts, body });
  }

  async request<T>(method: string, path: string, opts: RequestOptions<T> = {}): Promise<T> {
    const wantAuth = opts.auth !== false;
    let token: string | null = null;
    if (wantAuth) {
      token = (await this.tokens?.getToken()) ?? null;
      if (!token) throw new NotLoggedInError();
    }
    let res = await this.#send(method, path, opts, token);
    if (res.status === 401 && wantAuth && this.tokens) {
      const fresh = await this.tokens.refreshAfterUnauthorized();
      if (fresh) res = await this.#send(method, path, opts, fresh);
    }
    return this.#handle(res, opts.schema);
  }

  async #send(
    method: string,
    path: string,
    opts: RequestOptions<unknown>,
    token: string | null,
  ): Promise<Response> {
    const url = this.url(path, opts.query);
    const headers: Record<string, string> = {
      accept: "application/json",
      [CLIENT_HEADER]: clientHeaderValue(this.client),
    };
    if (token) headers.authorization = `Bearer ${token}`;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const signals = [opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 30_000)].filter(
      (s): s is AbortSignal => Boolean(s),
    );
    debug(method, url);
    try {
      return await this.fetch(url, { method, headers, body, signal: AbortSignal.any(signals) });
    } catch (err) {
      if ((err as Error)?.name === "AbortError" && opts.signal?.aborted) throw err;
      throw new NetworkError(url, err);
    }
  }

  async #handle<T>(res: Response, schema?: z.ZodType<T>): Promise<T> {
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) {
      const parsed = ApiError.safeParse(json);
      const msg = parsed.success ? parsed.data.error.message : undefined;
      const code = parsed.success ? parsed.data.error.code : `http_${res.status}`;
      const details = parsed.success ? parsed.data.error.details : undefined;
      if (res.status === 426 || code === "upgrade_required")
        throw new UpgradeRequiredError(new URL(this.baseUrl).host, this.client, msg, details);
      if (res.status === 401)
        throw new UnauthorizedError(msg, { fromEnv: this.tokens?.usesEnvToken?.() ?? false });
      if (res.status === 403 && errorReason(details) === "terms_required")
        throw new TermsRequiredError(this.origin, details);
      throw new ApiRequestError(
        res.status,
        code,
        msg ??
          `Request failed with HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`,
        details,
      );
    }
    if (!schema) return json as T;
    const r = schema.safeParse(json);
    if (!r.success) {
      debug("response validation failed:", r.error.message);
      throw new ApiRequestError(res.status, "bad_response", "Unexpected response from the server.");
    }
    return r.data;
  }
}
