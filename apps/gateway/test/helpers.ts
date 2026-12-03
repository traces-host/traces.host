/**
 * Test harness: a PGlite-backed runtime (core-server's createTestContext), a scripted fake
 * upstream `fetch`, and a client that mints tokens and signs requests like the agent does.
 * Nothing binds a port or touches the network.
 */
import { mintToken, sessionKey, signedHeaders } from "@traces-host/agent-protocol";
import { schema, silentLogger } from "@traces-host/core-server";
import { createTestContext, createUser, type TestContext } from "@traces-host/core-server/testing";
import { type GatewayConfig, gatewayConfig } from "../src/config.js";
import { createGateway, type Gateway, type GatewayRuntime } from "../src/gateway.js";

export const SECRET = "test-agent-token-secret-0123456789abcdef";
export const CLIENT_VERSION = "1.2.0";
export const MIN_VERSION = "1.0.0";

export interface UpstreamCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal: AbortSignal;
}

export type UpstreamHandler = (call: UpstreamCall) => Response | Promise<Response>;

/** Fake upstream: records every call; `handler` decides the response. */
export class FakeUpstream {
  calls: UpstreamCall[] = [];
  handler: UpstreamHandler = () => new Response("no handler", { status: 500 });

  fetch: typeof fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const call: UpstreamCall = {
      url: String(input),
      headers,
      body: JSON.parse(String(init?.body ?? "{}")),
      signal: init?.signal ?? new AbortController().signal,
    };
    this.calls.push(call);
    if (call.signal.aborted) throw abortError();
    return this.handler(call);
  };

  /** The decrypted key each call used (x-api-key or bearer). */
  keysUsed(): string[] {
    return this.calls.map(
      (c) => c.headers["x-api-key"] ?? c.headers.authorization?.replace(/^Bearer /, "") ?? "",
    );
  }
}

export function abortError(): Error {
  return new DOMException("The operation was aborted.", "AbortError");
}

const enc = new TextEncoder();

/** A streaming Response: sends `chunks`, then closes (or stays open until aborted). */
export function streamResponse(
  chunks: string[],
  opts: {
    signal?: AbortSignal;
    hang?: boolean;
    status?: number;
    headers?: Record<string, string>;
    contentType?: string;
  } = {},
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      if (!opts.hang) controller.close();
      opts.signal?.addEventListener("abort", () => {
        try {
          controller.error(abortError());
        } catch {
          // already closed
        }
      });
    },
  });
  return new Response(body, {
    status: opts.status ?? 200,
    headers: { "content-type": opts.contentType ?? "text/event-stream", ...opts.headers },
  });
}

/** Splits a string into fixed-size pieces so parsers see events cut mid-line. */
export function pieces(s: string, size = 37): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

export function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const USAGE: Usage = { input: 1000, output: 200, cacheRead: 10_000, cacheWrite: 400 };
/** USAGE priced at 3 / 15 / 0.3 / 3.75 USD per 1M tokens, in micro-USD. */
export const USAGE_COST = 1000 * 3 + 200 * 15 + 10_000 * 0.3 + 400 * 3.75;

export function anthropicMessageStart(u: Usage = USAGE): string {
  return sseEvent("message_start", {
    type: "message_start",
    message: {
      id: "msg_upstream",
      type: "message",
      role: "assistant",
      model: "claude-up",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: u.input,
        cache_creation_input_tokens: u.cacheWrite,
        cache_read_input_tokens: u.cacheRead,
        output_tokens: 1,
      },
    },
  });
}

export function anthropicSse(u: Usage = USAGE, text = "Hello there"): string {
  return [
    anthropicMessageStart(u),
    sseEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    sseEvent("ping", { type: "ping" }),
    sseEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    }),
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: u.output },
    }),
    sseEvent("message_stop", { type: "message_stop" }),
  ].join("");
}

export function chatSse(chunks: unknown[]): string {
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
}

/** Parses an Anthropic SSE response body into `{event, data}` pairs. */
export function parseSse(text: string): Array<{ event: string; data: Record<string, unknown> }> {
  return text
    .split("\n\n")
    .filter((b) => b.trim())
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))!.slice(7);
      const data = JSON.parse(lines.find((l) => l.startsWith("data: "))!.slice(6));
      return { event, data };
    });
}

export interface Harness {
  t: TestContext;
  gw: Gateway;
  upstream: FakeUpstream;
  admin: { userId: string; role: "admin" };
  user: schema.UserRow;
  /** Signed request as the agent would send it. */
  call(path: string, opts?: CallOptions): Promise<Response>;
  infer(body: Record<string, unknown>, opts?: CallOptions): Promise<Response>;
  usageRows(): Promise<schema.InferenceUsageRow[]>;
  close(): Promise<void>;
}

export interface CallOptions {
  method?: string;
  body?: string;
  session?: string;
  token?: string;
  signingSecret?: string;
  clientVersion?: string | null;
  signedAt?: Date;
  headers?: Record<string, string>;
  /** Mutates headers after signing (tamper tests). */
  tamper?: (h: Record<string, string>) => void;
  signal?: AbortSignal;
  /** Sent instead of `body` (which is still what gets signed), e.g. a body that never ends. */
  bodyStream?: ReadableStream<Uint8Array>;
}

export async function createHarness(
  config: Partial<GatewayConfig> = {},
  opts: {
    /** Wraps the PGlite runtime the gateway uses (e.g. to make usage writes fail). */
    runtime?: (base: GatewayRuntime) => GatewayRuntime;
  } = {},
): Promise<Harness> {
  const t = await createTestContext();
  const adminRow = await createUser(t, "root", { admin: true });
  const user = await createUser(t, "alice");
  const admin = { userId: adminRow.id, role: "admin" as const };
  const upstream = new FakeUpstream();
  let ids = 0;
  const gw = createGateway({
    runtime: opts.runtime ? opts.runtime(t.services.inference) : t.services.inference,
    clock: t.clock,
    fetch: upstream.fetch,
    config: gatewayConfig({ tokenSecret: SECRET, minAgentVersion: MIN_VERSION, ...config }),
    logger: silentLogger,
    random: () => 0.5,
    newMessageId: () => `msg_test_${++ids}`,
  });

  async function call(path: string, o: CallOptions = {}): Promise<Response> {
    const method = o.method ?? "GET";
    const body = o.body ?? "";
    const minted = await mintToken(SECRET, user.id, { now: t.clock.now() });
    const token = o.token ?? minted.token;
    const headers = await signedHeaders({
      token,
      signingSecret: o.signingSecret ?? minted.signingSecret,
      clientVersion: o.clientVersion ?? CLIENT_VERSION,
      method,
      pathAndQuery: path,
      session: o.session ?? "",
      body,
      now: o.signedAt ?? t.clock.now(),
    });
    if (o.clientVersion === null) delete headers["x-tc-client"];
    Object.assign(headers, o.headers);
    o.tamper?.(headers);
    return gw.handle(
      new Request(`http://gateway.test${path}`, {
        method,
        headers,
        body: method === "GET" ? undefined : (o.bodyStream ?? body),
        ...(o.bodyStream ? { duplex: "half" } : {}),
      } as RequestInit),
      { signal: o.signal },
    );
  }

  return {
    t,
    gw,
    upstream,
    admin,
    user,
    call,
    infer: (body, o = {}) =>
      call("/tc/1/infer", { ...o, method: "POST", body: JSON.stringify(body) }),
    usageRows: () => t.db.select().from(schema.inferenceUsage),
    async close() {
      await gw.close();
      await t.close();
    },
  };
}

export const session = (id: string) => sessionKey(id);
