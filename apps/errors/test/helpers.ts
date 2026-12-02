/**
 * Test harness: the tracker's migrations on an in-memory PGlite, a fake `fetch` standing in
 * for the alert webhook and traces.host's token endpoint, and a movable clock. Nothing binds a
 * port or touches the network.
 */
import { PGlite } from "@electric-sql/pglite";
import { silentLogger } from "@traces-host/core-server";
import { rejectDateParams } from "@traces-host/core-server/testing";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { createApp, type ErrorsApp } from "../src/app.js";
import { errorsConfig } from "../src/config.js";
import { type Database, MIGRATIONS_FOLDER, schema } from "../src/db/client.js";

export const BASE = "https://errors.test";
export const TRACES = "https://traces.test";
export const KEYS = {
  web: "web-key-0123456789abcdef0123456789abcdef",
  worker: "worker-key-0123456789abcdef0123456789abcd",
};
export const WEBHOOK = "https://discord.test/api/webhooks/1/abc";

export const SIGN_IN_ENV = {
  ERRORS_PUBLIC_URL: BASE,
  TRACES_URL: TRACES,
  ERRORS_OAUTH_CLIENT_ID: "traces-errors",
  ERRORS_OAUTH_CLIENT_SECRET: "client-secret-0123456789abcdef0123456789",
  ERRORS_SESSION_SECRET: "session-secret-0123456789abcdef012345678",
  ERRORS_SESSION_TTL_HOURS: "12",
};

export interface FetchCall {
  url: string;
  init: RequestInit | undefined;
  body: string;
}

export interface Harness {
  app: ErrorsApp;
  db: Database;
  calls: FetchCall[];
  /** Decides fetch responses; defaults to 204 for the webhook. */
  respond: (call: FetchCall) => Response | Promise<Response>;
  clock: { now: Date };
  advance(ms: number): void;
  request(path: string, init?: RequestInit): Promise<Response>;
  ingest(events: unknown[], key?: string): Promise<Response>;
  close(): Promise<void>;
}

export async function harness(env: Record<string, string> = {}): Promise<Harness> {
  const pg = rejectDateParams(new PGlite());
  const db = drizzle(pg, { schema }) as unknown as Database;
  await migrate(drizzle(pg), { migrationsFolder: MIGRATIONS_FOLDER });
  const problems: string[] = [];
  const config = errorsConfig(
    {
      ERRORS_INGEST_KEYS: `web:${KEYS.web},worker:${KEYS.worker}`,
      ERRORS_ALERT_WEBHOOK_URL: WEBHOOK,
      ...SIGN_IN_ENV,
      ...env,
    },
    problems,
  );
  if (problems.length > 0) throw new Error(problems.join("; "));
  const clock = { now: new Date("2026-12-02T12:00:00.000Z") };
  const h: Harness = {
    app: undefined as unknown as ErrorsApp,
    db,
    calls: [],
    respond: () => new Response(null, { status: 204 }),
    clock,
    advance(ms) {
      clock.now = new Date(clock.now.getTime() + ms);
    },
    request(path, init) {
      return h.app.handle(new Request(`${BASE}${path}`, init));
    },
    ingest(events, key = KEYS.web) {
      return h.request("/api/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ events }),
      });
    },
    async close() {
      await h.app.idle();
      await pg.close();
    },
  };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = { url: String(input), init, body: String(init?.body ?? "") };
    h.calls.push(call);
    return h.respond(call);
  }) as typeof fetch;
  h.app = createApp({ db, config, logger: silentLogger, fetch: fakeFetch, now: () => clock.now });
  return h;
}

/** An event the reporter would send for an error thrown at `fn` in `file`. */
export function errorEvent(
  overrides: {
    type?: string;
    message?: string;
    fn?: string;
    file?: string;
    line?: number;
    release?: string;
    environment?: string;
  } = {},
) {
  const file = overrides.file ?? "/app/apps/web/.next/server/app/api/v1/traces/route.js";
  const fn = overrides.fn ?? "GET";
  const line = overrides.line ?? 10;
  return {
    level: "error",
    message: overrides.message ?? "boom",
    release: overrides.release ?? "abc123",
    environment: overrides.environment ?? "production",
    exception: {
      type: overrides.type ?? "TypeError",
      message: overrides.message ?? "boom",
      stack: `TypeError: ${overrides.message ?? "boom"}\n    at ${fn} (${file}:${line}:5)`,
      frames: [
        { function: fn, file, line, column: 5, inApp: true },
        { function: "run", file: "/app/node_modules/next/dist/x.js", line: 1, inApp: false },
      ],
    },
    context: { reqId: "req-1", method: "GET", path: "/api/v1/traces" },
  };
}

/** Pulls `name=value` for a cookie out of a response's Set-Cookie headers. */
export function cookieFrom(res: Response, name: string): string | null {
  for (const c of res.headers.getSetCookie()) {
    if (c.startsWith(`${name}=`)) return c.slice(name.length + 1).split(";")[0] ?? "";
  }
  return null;
}
