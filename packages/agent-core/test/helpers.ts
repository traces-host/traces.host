import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TracesApi } from "../src/api.js";
import type { SyncClock } from "../src/sync.js";
import type { SessionBundle } from "../src/types.js";
import { silentLogger } from "../src/util.js";

export const T0 = Date.parse("2026-03-01T12:00:00.000Z");

/** Manual clock + timer queue for deterministic sync tests. */
export class FakeClock implements SyncClock {
  t = T0;
  #seq = 0;
  timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.#seq;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  /** Fires due timers in order; `settle` runs after each one (e.g. engine.whenIdle()). */
  async advance(ms: number, settle: () => Promise<void> = async () => {}): Promise<void> {
    const end = this.t + ms;
    while (true) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.timers)
        if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
      await settle();
    }
    this.t = end;
    await settle();
  }

  pending(): number[] {
    return [...this.timers.values()].map((t) => t.at - this.t).sort((a, b) => a - b);
  }
}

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

export async function tempDir(prefix: string): Promise<{ dir: string; cleanup(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** A tiny V2 session whose user messages can be appended to simulate new turns. */
export function makeSession(id: string, prompts: string[]): SessionBundle {
  const created = T0 - 60_000;
  return {
    agentVersion: "0.1.0",
    projectRoot: null,
    root: {
      info: {
        id,
        projectID: "prj_test",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created, updated: created },
        title: `Session ${id}`,
        location: { directory: "/work/project" },
      },
      messages: prompts.flatMap((text, i) => [
        { id: `msg_${i}u`, type: "user", text, time: { created: created + i * 1000 } },
        {
          id: `msg_${i}a`,
          type: "assistant",
          agent: "build",
          model: { id: "tc-test", providerID: "traces" },
          content: [{ type: "text", text: `Answer ${i}` }],
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: created + i * 1000 + 500, completed: created + i * 1000 + 900 },
        },
      ]),
    },
    descendants: [],
  };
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
