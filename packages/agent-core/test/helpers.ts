import { TracesApi } from "../src/api.js";
import { silentLogger } from "../src/util.js";

export const T0 = Date.parse("2026-03-01T12:00:00.000Z");

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array | null;
  text: string;
  json: unknown;
}

export type Handler = (req: RecordedRequest) => Response | Promise<Response>;

/** A fake fetch routing `METHOD /path` (exact, query ignored) or `METHOD *` to handlers. */
export class FakeServer {
  requests: RecordedRequest[] = [];
  routes = new Map<string, Handler>();

  on(route: string, handler: Handler): this {
    this.routes.set(route, handler);
    return this;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    let body: Uint8Array | null = null;
    if (typeof init?.body === "string") body = new TextEncoder().encode(init.body);
    else if (init?.body instanceof Uint8Array) body = init.body;
    const text = body ? new TextDecoder().decode(body) : "";
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    const u = new URL(url);
    const req: RecordedRequest = { method, url, path: u.pathname, headers, body, text, json };
    this.requests.push(req);
    const handler = this.routes.get(`${method} ${u.pathname}`) ?? this.routes.get(`${method} *`);
    if (!handler) return jsonResponse(404, { error: { code: "not_found", message: "no route" } });
    return handler(req);
  };

  count(route: string): number {
    const [method, path] = route.split(" ");
    return this.requests.filter((r) => r.method === method && r.path === path).length;
  }
}

export function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function apiError(status: number, code: string, message: string, headers = {}): Response {
  return jsonResponse(status, { error: { code, message } }, headers);
}

export function makeApi(
  server: FakeServer,
  opts: {
    key?: string | null;
    onUnauthorized?: () => void;
    now?: () => number;
    clientVersion?: string;
  } = {},
): TracesApi {
  return new TracesApi({
    apiUrl: "https://traces.test/",
    clientVersion: opts.clientVersion ?? "1.2.3",
    getApiKey: async () => (opts.key === undefined ? "th_key_123" : opts.key),
    onUnauthorized: opts.onUnauthorized,
    fetch: server.fetch,
    logger: silentLogger,
    now: opts.now ?? (() => T0),
  });
}

export function deferred<T>(): {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
