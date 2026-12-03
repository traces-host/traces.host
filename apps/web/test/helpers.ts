/**
 * Route-handler test helpers: a PGlite-backed core-server context injected into the web app,
 * plus a tiny request builder. Everything runs in memory.
 */
import { gunzipSync } from "node:zlib";
import {
  createTestContext,
  createUser,
  makeTrace,
  type TestContext,
  uploadTrace,
} from "@traces-host/core-server/testing";
import { setServicesForTesting } from "@/server/context";
import { localIpBuckets } from "@/server/http";
import { signInAs, type TokenType } from "./mocks/clerk-server";

export const BASE = "https://traces.test";

type Handler<P> = (req: Request, ctx: { params: Promise<P> }) => Promise<Response>;

export interface CallOptions<P> {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  params?: P;
}

/** Parsed JSON response body; loosely typed so assertions can drill into it. */
// biome-ignore lint/suspicious/noExplicitAny: test assertions inspect arbitrary JSON shapes
type JsonBody = any;

/** Invokes a Next route handler the way the framework does (params as a Promise). */
export async function call<P = Record<string, never>>(
  handler: Handler<P>,
  path: string,
  opts: CallOptions<P> = {},
): Promise<{ status: number; headers: Headers; body: JsonBody }> {
  const headers = new Headers(opts.headers);
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers.set("content-type", "application/json");
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  }
  const req = new Request(`${BASE}${path}`, { method: opts.method ?? "GET", headers, body });
  const res = await handler(req, { params: Promise.resolve((opts.params ?? {}) as P) });
  // Decode `content-encoding: gzip` the way fetch does in a browser.
  const raw = Buffer.from(await res.arrayBuffer());
  const text = (res.headers.get("content-encoding") === "gzip" ? gunzipSync(raw) : raw).toString(
    "utf8",
  );
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

export async function setup(
  opts: Parameters<typeof createTestContext>[0] = {},
): Promise<TestContext> {
  const t = await createTestContext(opts);
  setServicesForTesting(t.services);
  // Each test gets full per-IP buckets, like the fresh database behind the Postgres limiter.
  localIpBuckets.clear();
  return t;
}

export async function teardown(t: TestContext | undefined): Promise<void> {
  setServicesForTesting(null);
  await t?.close();
}

/** Creates a local user (through the Clerk webhook path) and signs in as them. */
export async function userAndSignIn(
  t: TestContext,
  username: string,
  tokenType: TokenType = "session_token",
  opts: Parameters<typeof createUser>[2] = {},
) {
  const user = await createUser(t, username, opts);
  signInAs(`clerk_${username}`, tokenType);
  return user;
}

/** Uploads and processes a trace for `userId`; returns the trace id. */
export async function seedTrace(
  t: TestContext,
  userId: string,
  opts: { publish?: boolean; title?: string; agent?: "claude-code" | "codex" } = {},
): Promise<string> {
  const r = await uploadTrace(t, userId, makeTrace({ title: opts.title, agent: opts.agent }), {
    publish: opts.publish,
    agent: opts.agent,
  });
  return r.traceId;
}

export { createUser, makeTrace };
