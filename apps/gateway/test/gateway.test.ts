import type { UsageResponse } from "@traces-host/agent-protocol";
import { mintToken } from "@traces-host/agent-protocol";
import { schema, silentLogger } from "@traces-host/core-server";
import { createUser } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UsageSpool } from "../src/caches.js";
import type { GatewayRuntime } from "../src/gateway.js";
import {
  anthropicMessageStart,
  anthropicSse,
  chatSse,
  createHarness,
  type Harness,
  MIN_VERSION,
  parseSse,
  pieces,
  SECRET,
  session,
  sseEvent,
  streamResponse,
  USAGE,
  USAGE_COST,
} from "./helpers.js";

let h: Harness;

/**
 * Inference switched on with what enabling requires (G3): both default limits and a global cap,
 * all far above what any test spends.
 */
const ENABLED = {
  enabled: true,
  defaultLimit5hUsd: 1000,
  defaultLimitWeekUsd: 1000,
  globalLimitDayUsd: 100_000,
} as const;

interface SeededKey {
  id: string;
  apiKey: string;
}

/** Anthropic provider with `keyCount` keys serving model `claude-x`. Keys sorted by id. */
async function seedAnthropic(
  keyCount = 2,
  providerName = "Anth",
  baseUrl = "https://anth.test/v1",
) {
  const a = h.t.services.inferenceAdmin;
  await a.updateSettings(h.admin, { ...ENABLED, maxConcurrentRequests: 4 });
  const provider = await a.createProvider(h.admin, {
    name: providerName,
    format: "anthropic",
    baseUrl,
    headers: { "x-org": "org-1" },
  });
  const keys: SeededKey[] = [];
  for (let i = 0; i < keyCount; i++) {
    const apiKey = `sk-${providerName.toLowerCase()}-key-${i}`;
    const k = await a.addProviderKey(h.admin, provider.id, { label: `k${i}`, apiKey });
    keys.push({ id: k.id, apiKey });
  }
  keys.sort((x, y) => (x.id < y.id ? -1 : 1));
  const existing = await a.listModels(h.admin);
  if (!existing.some((m) => m.id === "claude-x")) {
    await a.createModel(h.admin, {
      id: "claude-x",
      name: "Claude X",
      enabled: true,
      isDefault: true,
      priceInput: 3,
      priceOutput: 15,
      priceCacheRead: 0.3,
      priceCacheWrite: 3.75,
    });
  }
  await a.upsertRoute(h.admin, {
    modelId: "claude-x",
    providerId: provider.id,
    upstreamModel: "claude-up",
  });
  return { provider, keys };
}

/** OpenAI-compatible provider with one key serving reasoning model `open-x` (1 / 2 / 0.5 / 0 USD). */
async function seedOpenAI() {
  const a = h.t.services.inferenceAdmin;
  await a.updateSettings(h.admin, ENABLED);
  const provider = await a.createProvider(h.admin, {
    name: "OpenAI-ish",
    format: "openai",
    baseUrl: "https://oai.test/v1",
  });
  await a.addProviderKey(h.admin, provider.id, { apiKey: "sk-openai-key-0" });
  await a.createModel(h.admin, {
    id: "open-x",
    name: "Open X",
    enabled: true,
    reasoning: true,
    priceInput: 1,
    priceOutput: 2,
    priceCacheRead: 0.5,
    priceCacheWrite: 0,
  });
  await a.upsertRoute(h.admin, {
    modelId: "open-x",
    providerId: provider.id,
    upstreamModel: "gpt-up",
  });
  return provider;
}

/** A runtime whose usage writes follow `plan`: "fail", "commit-then-fail" or "ok" (default). */
function flaky(plan: Array<"fail" | "commit-then-fail" | "ok">) {
  return (base: GatewayRuntime): GatewayRuntime => ({
    ...base,
    async recordUsage(input) {
      const step = plan.shift() ?? "ok";
      if (step === "fail") throw new Error("database unavailable");
      const out = await base.recordUsage(input);
      if (step === "commit-then-fail") throw new Error("connection lost after commit");
      return out;
    },
  });
}

/**
 * What admitting `inferBody()` on claude-x reserves (BETA_READINESS_PLAN.md G7): its estimated
 * input ("secret prompt text", 18 characters ÷ 4 → 5 tokens) at $3 plus 1024 output tokens at $15.
 */
const RESERVATION = 5 * 3 + 1024 * 15;

const inferBody = (extra: Record<string, unknown> = {}) => ({
  model: "claude-x",
  max_tokens: 1024,
  stream: true,
  messages: [{ role: "user", content: "secret prompt text" }],
  ...extra,
});

/** Default upstream: a complete Anthropic stream, cut into small pieces. */
function okAnthropic() {
  h.upstream.handler = (c) =>
    streamResponse(pieces(anthropicSse()), {
      signal: c.signal,
      headers: { "request-id": "req_upstream", "anthropic-ratelimit-requests-remaining": "9" },
    });
}

async function errorBody(res: Response) {
  return (await res.json()) as {
    type: string;
    error: { type: string; message: string };
    tc: { code: string; window?: string; resetsAt?: string; minVersion?: string };
  };
}

beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.close();
});

describe("routing table", () => {
  it("serves /healthz without auth and a bare 404 everywhere else", async () => {
    const health = await h.gw.handle(new Request("http://gateway.test/healthz"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    for (const [method, path] of [
      ["GET", "/v1/messages"],
      ["POST", "/v1/chat/completions"],
      ["GET", "/tc/1/infer"],
      ["OPTIONS", "/tc/1/infer"],
      ["GET", "/tc/2/catalog"],
    ] as const) {
      const res = await h.gw.handle(new Request(`http://gateway.test${path}`, { method }));
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
      expect([...res.headers.keys()].some((k) => k.startsWith("access-control"))).toBe(false);
    }
  });
});

describe("auth", () => {
  beforeEach(async () => {
    await seedAnthropic(1);
    okAnthropic();
  });

  it("rejects missing and bad tokens", async () => {
    const missing = await h.gw.handle(new Request("http://gateway.test/tc/1/catalog"));
    expect(missing.status).toBe(401);
    expect((await errorBody(missing)).tc.code).toBe("unauthorized");

    const forged = await h.call("/tc/1/catalog", { token: "tc1.e30.bogus" });
    expect(forged.status).toBe(401);
    const body = await errorBody(forged);
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("authentication_error");
    expect(body.tc.code).toBe("unauthorized");
  });

  it("rejects expired tokens", async () => {
    const { mintToken } = await import("@traces-host/agent-protocol");
    const old = await mintToken(SECRET, h.user.id, {
      now: new Date(h.t.clock.now().getTime() - 2 * 3600_000),
    });
    const res = await h.call("/tc/1/catalog", {
      token: old.token,
      signingSecret: old.signingSecret,
    });
    expect(res.status).toBe(401);
    expect((await errorBody(res)).error.message).toMatch(/expired/);
  });

  it("rejects bad and stale signatures", async () => {
    const tampered = await h.infer(inferBody(), {
      tamper: (hd) => {
        hd["x-tc-sig"] = `${hd["x-tc-sig"]!.slice(0, -2)}AA`;
      },
    });
    expect(tampered.status).toBe(401);
    expect((await errorBody(tampered)).tc.code).toBe("bad_signature");

    // Signed for one body, sent with another.
    const { signedHeaders, mintToken } = await import("@traces-host/agent-protocol");
    const minted = await mintToken(SECRET, h.user.id, { now: h.t.clock.now() });
    const headers = await signedHeaders({
      token: minted.token,
      signingSecret: minted.signingSecret,
      clientVersion: "1.2.0",
      method: "POST",
      pathAndQuery: "/tc/1/infer",
      session: "",
      body: JSON.stringify(inferBody()),
      now: h.t.clock.now(),
    });
    const swapped = await h.gw.handle(
      new Request("http://gateway.test/tc/1/infer", {
        method: "POST",
        headers,
        body: JSON.stringify(inferBody({ max_tokens: 99_999 })),
      }),
    );
    expect(swapped.status).toBe(401);
    expect((await errorBody(swapped)).tc.code).toBe("bad_signature");

    const stale = await h.call("/tc/1/catalog", {
      signedAt: new Date(h.t.clock.now().getTime() - 10 * 60_000),
    });
    expect(stale.status).toBe(401);
    const staleBody = await errorBody(stale);
    expect(staleBody.tc.code).toBe("bad_signature");
    expect(staleBody.error.message).toMatch(/clock/);

    const unsigned = await h.call("/tc/1/catalog", {
      tamper: (hd) => {
        delete hd["x-tc-sig"];
      },
    });
    expect((await errorBody(unsigned)).tc.code).toBe("bad_signature");
    expect(h.upstream.calls).toHaveLength(0);
  });

  it("gates old and unknown clients with 426", async () => {
    const old = await h.call("/tc/1/catalog", { clientVersion: "0.9.9" });
    expect(old.status).toBe(426);
    const body = await errorBody(old);
    expect(body.tc).toEqual({ code: "client_outdated", minVersion: MIN_VERSION });

    const oldPre = await h.call("/tc/1/catalog", { clientVersion: "0.9.9-beta.1" });
    expect(oldPre.status).toBe(426);

    const malformed = await h.call("/tc/1/catalog", { clientVersion: "local" });
    expect(malformed.status).toBe(426);

    const missing = await h.call("/tc/1/catalog", { clientVersion: null });
    expect(missing.status).toBe(426);

    const other = await h.call("/tc/1/catalog", {
      headers: { "x-tc-client": "claude-code/9.9.9" },
    });
    expect(other.status).toBe(426);

    expect((await h.call("/tc/1/catalog", { clientVersion: MIN_VERSION })).status).toBe(200);
  });

  it("treats prerelease and development builds of the minimum as that version", async () => {
    for (const clientVersion of [
      `${MIN_VERSION}-beta.1`,
      `${MIN_VERSION}-local`,
      `${MIN_VERSION}+abc`,
    ]) {
      expect((await h.call("/tc/1/catalog", { clientVersion })).status).toBe(200);
    }
  });

  it("rejects malformed session headers and oversized bodies", async () => {
    const bad = await h.infer(inferBody(), { session: "not-a-hash" });
    expect(bad.status).toBe(400);
    expect((await errorBody(bad)).tc.code).toBe("bad_request");

    await h.gw.close();
    const small = await createHarness({ maxBodyBytes: 100 });
    try {
      const res = await small.infer(inferBody({ padding: "x".repeat(200) }));
      expect(res.status).toBe(413);
      expect((await errorBody(res)).tc.code).toBe("bad_request");
    } finally {
      await small.close();
    }
  });
});

describe("catalog and usage", () => {
  it("returns the catalog built from the snapshot", async () => {
    await seedAnthropic(1);
    const res = await h.call("/tc/1/catalog");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({
      enabled: true,
      defaultModel: "claude-x",
      models: [
        {
          id: "claude-x",
          name: "Claude X",
          description: null,
          contextWindow: 200_000,
          maxOutputTokens: 32_000,
          reasoning: false,
          vision: false,
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
      ],
    });
  });

  it("returns the caller's usage windows", async () => {
    await seedAnthropic(1);
    await h.t.services.inferenceAdmin.updateSettings(h.admin, {
      defaultLimit5hUsd: 2,
      defaultLimitWeekUsd: 50,
    });
    okAnthropic();
    await (await h.infer(inferBody())).text();
    await h.gw.idle();
    const res = await h.call("/tc/1/usage");
    expect(res.status).toBe(200);
    const resets = new Date(h.t.clock.now().getTime() + 5 * 3600_000).toISOString();
    expect(await res.json()).toEqual({
      enabled: true,
      blocked: false,
      windows: [
        { kind: "5h", limitUsd: 2, spentUsd: USAGE_COST / 1e6, resetsAt: resets },
        {
          kind: "week",
          limitUsd: 50,
          spentUsd: USAGE_COST / 1e6,
          resetsAt: new Date(h.t.clock.now().getTime() + 7 * 86_400_000).toISOString(),
        },
      ],
      credit: { balanceUsd: 0, debtUsd: 0, nextExpiry: null },
    });
  });

  it("caches the usage answer for 15 s and drops it when the user records usage (G4)", async () => {
    await seedAnthropic(1);
    okAnthropic();
    const spent = async () =>
      ((await (await h.call("/tc/1/usage")).json()) as UsageResponse).windows[0]!.spentUsd;
    expect(await spent()).toBe(0);
    // Spend recorded elsewhere (another replica) shows once the cache expires.
    await h.t.services.inference.recordUsage({
      userId: h.user.id,
      modelId: "claude-x",
      providerId: null,
      keyId: null,
      sessionKey: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 1_000_000,
      status: "ok",
      httpStatus: 200,
      durationMs: 1,
      startedAt: h.t.clock.now(),
    });
    expect(await spent()).toBe(0);
    h.t.clock.advance(15_001);
    expect(await spent()).toBe(1);
    // This replica's own request drops the cached answer at once.
    await (await h.infer(inferBody())).text();
    await h.gw.idle();
    expect(await spent()).toBe(1 + USAGE_COST / 1e6);
  });
});

describe("anthropic passthrough", () => {
  it("streams events unchanged but for the public model id, records usage and charges both windows", async () => {
    const { provider, keys } = await seedAnthropic(1);
    okAnthropic();
    const sess = await session("ses_1");
    const res = await h.infer(
      inferBody({
        mcp_servers: [{ type: "url", url: "https://mcp.example.com/sse", name: "x" }],
        service_tier: "auto",
        max_tokens: 1_000_000,
      }),
      {
        session: sess,
        headers: {
          "anthropic-beta": "interleaved-thinking-2025-05-14,mcp-client-2025-04-04",
          cookie: "a=b",
        },
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("request-id")).toBeNull();
    expect(res.headers.get("anthropic-ratelimit-requests-remaining")).toBeNull();
    // The upstream model id never reaches the agent (PRODUCTION_READINESS_PLAN.md G18).
    expect(await res.text()).toBe(
      anthropicSse().replace('"model":"claude-up"', '"model":"claude-x"'),
    );
    await h.gw.idle();

    expect(h.upstream.calls).toHaveLength(1);
    const call = h.upstream.calls[0]!;
    expect(call.url).toBe("https://anth.test/v1/messages");
    expect(call.body.model).toBe("claude-up");
    expect(call.body.messages).toEqual(inferBody().messages);
    // The sanitizer rebuilt the body: no MCP servers or service tier, max_tokens clamped.
    expect(call.body).not.toHaveProperty("mcp_servers");
    expect(call.body).not.toHaveProperty("service_tier");
    expect(call.body.max_tokens).toBe(32_000);
    // Only allowlisted beta values reach the upstream.
    expect(call.headers).toEqual({
      "content-type": "application/json",
      "x-api-key": keys[0]!.apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "interleaved-thinking-2025-05-14",
      "x-org": "org-1",
    });

    const rows = await h.usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: h.user.id,
      modelId: "claude-x",
      providerId: provider.id,
      keyId: keys[0]!.id,
      sessionKey: sess,
      inputTokens: USAGE.input,
      outputTokens: USAGE.output,
      cacheReadTokens: USAGE.cacheRead,
      cacheWriteTokens: USAGE.cacheWrite,
      costMicros: USAGE_COST,
      estimated: false,
      status: "ok",
      httpStatus: 200,
    });
    const windows = await h.t.db.select().from(schema.inferenceUsageWindows);
    expect(windows.map((w) => [w.kind, w.spentMicros]).sort()).toEqual([
      ["5h", USAGE_COST],
      ["week", USAGE_COST],
    ]);
    expect(h.gw.activeRequests()).toBe(0);
  });

  it("streams from the upstream for a non-streaming request and answers with the assembled message", async () => {
    await seedAnthropic(1);
    h.upstream.handler = (c) =>
      streamResponse(pieces(anthropicSse()), {
        signal: c.signal,
        headers: { server: "upstream-proxy" },
      });
    const res = await h.infer(inferBody({ stream: false }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("server")).toBeNull();
    expect(await res.json()).toEqual({
      id: "msg_upstream",
      type: "message",
      role: "assistant",
      model: "claude-x",
      content: [{ type: "text", text: "Hello there" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: USAGE.input,
        cache_creation_input_tokens: USAGE.cacheWrite,
        cache_read_input_tokens: USAGE.cacheRead,
        output_tokens: USAGE.output,
      },
    });
    // The upstream is always asked to stream (PRODUCTION_READINESS_PLAN.md G14).
    expect(h.upstream.calls[0]!.body.stream).toBe(true);
    await h.gw.idle();
    const [row] = await h.usageRows();
    expect(row).toMatchObject({
      inputTokens: USAGE.input,
      outputTokens: USAGE.output,
      status: "ok",
      estimated: false,
      costMicros: USAGE_COST,
    });
    expect(h.gw.activeRequests()).toBe(0);
  });

  it("answers a non-streaming request whose upstream stalls with upstream_error and bills it", async () => {
    await h.close();
    h = await createHarness({ upstreamIdleTimeoutMs: 30 });
    await seedAnthropic(1);
    h.upstream.handler = (c) =>
      streamResponse([anthropicMessageStart()], { signal: c.signal, hang: true });
    const res = await h.infer(inferBody({ stream: false }));
    expect(res.status).toBe(502);
    const body = await errorBody(res);
    expect(body.tc.code).toBe("upstream_error");
    expect(body.error.message).toBe("Upstream timed out");
    await h.gw.idle();
    expect(h.upstream.calls[0]!.signal.aborted).toBe(true);
    expect((await h.usageRows())[0]).toMatchObject({ status: "error", inputTokens: USAGE.input });
  });

  it("returns non-retryable upstream 4xx errors without failing over", async () => {
    await seedAnthropic(2);
    h.upstream.handler = () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "prompt is too long" },
        }),
        { status: 400 },
      );
    const res = await h.infer(inferBody());
    expect(res.status).toBe(400);
    const body = await errorBody(res);
    expect(body.error.message).toBe("prompt is too long");
    expect(body.tc.code).toBe("bad_request");
    expect(h.upstream.calls).toHaveLength(1);
    await h.gw.idle();
    expect((await h.usageRows())[0]).toMatchObject({ status: "error", httpStatus: 400 });
  });

  it("ends the stream with an error event when the upstream stalls", async () => {
    await h.close();
    h = await createHarness({ upstreamIdleTimeoutMs: 30 });
    await seedAnthropic(1);
    h.upstream.handler = (c) =>
      streamResponse([anthropicMessageStart()], { signal: c.signal, hang: true });
    const res = await h.infer(inferBody());
    const events = parseSse(await res.text());
    expect(events.at(-1)).toEqual({
      event: "error",
      data: { type: "error", error: { type: "api_error", message: "Upstream timed out" } },
    });
    await h.gw.idle();
    expect(h.upstream.calls[0]!.signal.aborted).toBe(true);
    expect((await h.usageRows())[0]).toMatchObject({ status: "error", inputTokens: USAGE.input });
  });
});

describe("openai translation", () => {
  it("translates the request and the SSE stream end to end", async () => {
    await seedOpenAI();
    h.upstream.handler = (c) =>
      streamResponse(
        pieces(
          chatSse([
            {
              id: "chatcmpl-1",
              choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
            },
            { choices: [{ index: 0, delta: { reasoning_content: "Thinking" } }] },
            { choices: [{ index: 0, delta: { content: "Done." } }] },
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_1", function: { name: "bash", arguments: '{"cmd":' } },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  index: 0,
                  delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] },
                },
              ],
            },
            { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
            {
              choices: [],
              usage: {
                prompt_tokens: 1200,
                completion_tokens: 80,
                prompt_tokens_details: { cached_tokens: 1000 },
              },
            },
          ]),
          23,
        ),
        { signal: c.signal },
      );
    const res = await h.infer({
      model: "open-x",
      max_tokens: 24_000,
      stream: true,
      system: "Be terse.",
      thinking: { type: "enabled", budget_tokens: 20_000 },
      messages: [{ role: "user", content: "List files" }],
    });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(events.map((e) => e.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(events[0]!.data.message).toMatchObject({ id: "msg_test_1", model: "open-x" });
    expect(events[8]!.data.content_block).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "bash",
      input: {},
    });
    expect(events[12]!.data).toEqual({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: {
        input_tokens: 200,
        output_tokens: 80,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 0,
      },
    });

    const call = h.upstream.calls[0]!;
    expect(call.url).toBe("https://oai.test/v1/chat/completions");
    expect(call.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer sk-openai-key-0",
    });
    expect(call.body).toEqual({
      model: "gpt-up",
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 24_000,
      reasoning_effort: "high",
      messages: [
        { role: "system", content: "Be terse." },
        { role: "user", content: "List files" },
      ],
    });

    await h.gw.idle();
    const [row] = await h.usageRows();
    expect(row).toMatchObject({
      modelId: "open-x",
      inputTokens: 200,
      outputTokens: 80,
      cacheReadTokens: 1000,
      cacheWriteTokens: 0,
      costMicros: 200 * 1 + 80 * 2 + 1000 * 0.5,
      status: "ok",
    });
  });

  it("translates non-streaming requests by streaming from the upstream", async () => {
    await seedOpenAI();
    h.upstream.handler = (c) =>
      streamResponse(
        pieces(
          chatSse([
            {
              id: "chatcmpl-2",
              choices: [{ index: 0, delta: { role: "assistant", content: "Hi" } }],
            },
            { choices: [{ index: 0, delta: { content: "!" }, finish_reason: "stop" }] },
            { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } },
          ]),
        ),
        { signal: c.signal },
      );
    const res = await h.infer({
      model: "open-x",
      max_tokens: 50,
      messages: [{ role: "user", content: "hey" }],
    });
    expect(await res.json()).toEqual({
      id: "msg_test_1",
      type: "message",
      role: "assistant",
      model: "open-x",
      content: [{ type: "text", text: "Hi!" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: 7,
        output_tokens: 3,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    });
    expect(h.upstream.calls[0]!.body.stream).toBe(true);
    expect(h.upstream.calls[0]!.body.stream_options).toEqual({ include_usage: true });
    await h.gw.idle();
    expect((await h.usageRows())[0]).toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
      costMicros: 13,
    });
  });
});

describe("admission checks", () => {
  beforeEach(async () => {
    await seedAnthropic(1);
    okAnthropic();
  });

  it("rejects unknown or disabled models", async () => {
    const res = await h.infer(inferBody({ model: "nope" }));
    expect(res.status).toBe(404);
    expect((await errorBody(res)).tc.code).toBe("model_not_found");
    await h.t.services.inferenceAdmin.updateModel(h.admin, "claude-x", { enabled: false });
    h.gw.invalidateSnapshot();
    expect((await h.infer(inferBody())).status).toBe(404);
    expect(h.upstream.calls).toHaveLength(0);
  });

  it("treats an enabled model without prices as unavailable (G16)", async () => {
    // A row priced at 0 before the admin service refused it (claude-x is the only model).
    await h.t.db.update(schema.inferenceModels).set({ priceOutput: 0 });
    h.gw.invalidateSnapshot();
    const res = await h.infer(inferBody());
    expect(res.status).toBe(404);
    expect((await errorBody(res)).tc.code).toBe("model_not_found");
    const catalog = (await (await h.call("/tc/1/catalog")).json()) as { models: unknown[] };
    expect(catalog.models).toEqual([]);
    expect(h.upstream.calls).toHaveLength(0);
  });

  it("treats a model without a cache read price as unavailable (G16)", async () => {
    // Free cached tokens would be invisible to every cap.
    await h.t.db.update(schema.inferenceModels).set({ priceCacheRead: 0 });
    h.gw.invalidateSnapshot();
    const res = await h.infer(inferBody());
    expect(res.status).toBe(404);
    expect((await errorBody(res)).tc.code).toBe("model_not_found");
    expect(h.upstream.calls).toHaveLength(0);
  });

  it("serves no Anthropic-format route of a model without a cache write price (G16)", async () => {
    await h.t.db.update(schema.inferenceModels).set({ priceCacheWrite: 0 });
    h.gw.invalidateSnapshot();
    const res = await h.infer(inferBody());
    expect(res.status).toBe(503);
    expect((await errorBody(res)).tc.code).toBe("no_capacity");
    const catalog = (await (await h.call("/tc/1/catalog")).json()) as { models: unknown[] };
    expect(catalog.models).toEqual([]);
    expect(h.upstream.calls).toHaveLength(0);
  });

  it("treats inference enabled without its limits as switched off (G17)", async () => {
    // A settings row enabled before `updateSettings` required the limits.
    for (const set of [
      { defaultLimitWeekMicros: null },
      { globalLimitHourMicros: null, globalLimitDayMicros: null },
    ]) {
      await h.t.db.update(schema.inferenceSettings).set(set);
      h.gw.invalidateSnapshot();
      const res = await h.infer(inferBody());
      expect(res.status).toBe(503);
      expect((await errorBody(res)).tc.code).toBe("inference_disabled");
      await h.t.services.inferenceAdmin.updateSettings(h.admin, ENABLED);
    }
    expect(h.upstream.calls).toHaveLength(0);
    h.gw.invalidateSnapshot();
    expect((await h.infer(inferBody())).status).toBe(200);
  });

  it("rejects requests while inference is switched off", async () => {
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { enabled: false });
    h.gw.invalidateSnapshot();
    const res = await h.infer(inferBody());
    expect(res.status).toBe(503);
    expect((await errorBody(res)).tc.code).toBe("inference_disabled");
  });

  it("rejects blocked and banned users", async () => {
    await h.t.services.inferenceAdmin.setUserLimits(h.admin, "alice", {
      limit5hUsd: null,
      limitWeekUsd: null,
      blocked: true,
    });
    const res = await h.infer(inferBody());
    expect(res.status).toBe(403);
    expect((await errorBody(res)).tc.code).toBe("blocked");
  });

  it("stops a user once a window's limit is spent, with window and reset time", async () => {
    // A request's worst case (RESERVATION, 15 375) fits the 20 000 limit once; it costs 10 500,
    // after which another worst case doesn't fit and the next request is refused.
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { defaultLimit5hUsd: 0.02 });
    h.gw.invalidateSnapshot();
    const first = await h.infer(inferBody());
    expect(first.status).toBe(200);
    await first.text();
    await h.gw.idle();

    const second = await h.infer(inferBody());
    expect(second.status).toBe(429);
    const body = await errorBody(second);
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.tc).toEqual({
      code: "limit_reached",
      window: "5h",
      resetsAt: new Date(h.t.clock.now().getTime() + 5 * 3600_000).toISOString(),
    });

    // Once the window elapses (and the 30 s user cache with it) the user is let back in.
    h.t.clock.advanceHours(5);
    expect((await h.infer(inferBody())).status).toBe(200);
  });

  it("pauses inference while recorded spend is over a global cap, until the window rolls", async () => {
    // Two requests fit under the hourly cap; the third's worst case would pass it.
    await h.t.services.inferenceAdmin.updateSettings(h.admin, {
      globalLimitHourUsd: (2 * USAGE_COST + RESERVATION - 1) / 1e6,
    });
    h.gw.invalidateSnapshot();
    for (let i = 0; i < 2; i++) {
      const res = await h.infer(inferBody());
      expect(res.status).toBe(200);
      await res.text();
      await h.gw.idle();
    }
    const paused = await h.infer(inferBody());
    expect(paused.status).toBe(503);
    const body = await errorBody(paused);
    expect(body.tc.code).toBe("inference_disabled");
    expect(body.error.message).toBe("Free inference is paused right now");
    expect(h.upstream.calls).toHaveLength(2);

    // Credit doesn't get around the cap: it counts all spend.
    await h.t.services.creditAdmin.grant(h.admin, h.user.id, { usd: 5 });
    expect((await h.infer(inferBody())).status).toBe(503);

    // An hour on, the database totals no longer include those requests.
    h.t.clock.advance(3_600_000 + 1);
    expect((await h.infer(inferBody())).status).toBe(200);
  });

  it("counts spend recorded by other replicas once the totals are re-read", async () => {
    await h.t.services.inferenceAdmin.updateSettings(h.admin, {
      globalLimitHourUsd: null,
      globalLimitDayUsd: 1,
    });
    h.gw.invalidateSnapshot();
    expect((await h.infer(inferBody())).status).toBe(200);
    await h.gw.idle();
    // Another replica records $2 of spend; this one notices on its next read (30 s).
    await h.t.services.inference.recordUsage({
      userId: h.user.id,
      modelId: "claude-x",
      providerId: null,
      keyId: null,
      sessionKey: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 2_000_000,
      status: "ok",
      httpStatus: 200,
      durationMs: 1,
      startedAt: h.t.clock.now(),
    });
    expect((await h.infer(inferBody())).status).toBe(200);
    await h.gw.idle();
    h.t.clock.advance(30_001);
    expect((await h.infer(inferBody())).status).toBe(503);
  });

  it("applies new-account limits to young or unknown GitHub accounts", async () => {
    await h.t.services.inferenceAdmin.updateSettings(h.admin, {
      newAccountMinGithubAgeDays: 30,
      newAccountLimit5hUsd: 0.01,
    });
    h.gw.invalidateSnapshot();
    await h.t.db.update(schema.users).set({ githubCreatedAt: null });
    // alice's GitHub age is unknown, so she is a new account: one request, then the 0.01 limit.
    await (await h.infer(inferBody())).text();
    await h.gw.idle();
    const refused = await h.infer(inferBody());
    expect(refused.status).toBe(429);
    expect((await errorBody(refused)).tc).toMatchObject({ code: "limit_reached", window: "5h" });

    // An old GitHub account gets the default limits again (every test user's, here).
    await h.t.db
      .update(schema.users)
      .set({ githubCreatedAt: new Date(h.t.clock.now().getTime() - 400 * 86_400_000) });
    h.t.clock.advance(31_000); // the refused request left the 30 s user state cached
    expect((await h.infer(inferBody())).status).toBe(200);
  });

  it("caps concurrent requests per user", async () => {
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { maxConcurrentRequests: 1 });
    h.gw.invalidateSnapshot();
    let release: () => void = () => {};
    h.upstream.handler = (c) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(anthropicMessageStart()));
          release = () => {
            controller.enqueue(
              new TextEncoder().encode(anthropicSse().slice(anthropicMessageStart().length)),
            );
            controller.close();
          };
          c.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const first = await h.infer(inferBody());
    expect(first.status).toBe(200);
    const reading = first.text();

    const second = await h.infer(inferBody());
    expect(second.status).toBe(429);
    expect((await errorBody(second)).tc.code).toBe("too_many_concurrent");

    release();
    await reading;
    await h.gw.idle();
    okAnthropic();
    expect((await h.infer(inferBody())).status).toBe(200);
  });
});

describe("admission order (G4)", () => {
  /** A request body that sends nothing until `end()`, and records whether it was read. */
  function slowBody() {
    let pulled = false;
    let close: () => void = () => {};
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          close = () => {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(inferBody())));
            controller.close();
          };
        },
        pull() {
          pulled = true;
        },
      },
      // Pulled only when the gateway reads.
      { highWaterMark: 0 },
    );
    return { stream, wasRead: () => pulled, end: () => close() };
  }

  it("refuses a request over the concurrency cap before reading its body", async () => {
    await seedAnthropic(1);
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { maxConcurrentRequests: 1 });
    okAnthropic();
    const first = slowBody();
    const firstRes = h.infer(inferBody(), { bodyStream: first.stream });
    // The first request holds the user's only slot while its body trickles in. Wait for it to
    // take the slot (loading the snapshot can take a while on a slow runner).
    await vi.waitFor(() => expect(h.gw.activeRequests()).toBe(1), { timeout: 5_000 });

    const second = slowBody();
    const refused = await h.infer(inferBody(), { bodyStream: second.stream });
    expect(refused.status).toBe(429);
    expect((await errorBody(refused)).tc.code).toBe("too_many_concurrent");
    expect(second.wasRead()).toBe(false);

    first.end();
    const res = await firstRes;
    expect(res.status).toBe(200);
    await res.text();
    await h.gw.idle();
    expect(h.gw.activeRequests()).toBe(0);
  });

  it("gives the body a deadline and frees the slot when it fails", async () => {
    await h.close();
    h = await createHarness({ bodyTimeoutMs: 20 });
    await seedAnthropic(1);
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { maxConcurrentRequests: 1 });
    okAnthropic();
    const res = await h.infer(inferBody(), { bodyStream: slowBody().stream });
    expect(res.status).toBe(408);
    expect((await errorBody(res)).tc.code).toBe("bad_request");
    expect(h.gw.activeRequests()).toBe(0);
    // A bad signature after the body also frees the slot.
    const bad = await h.infer(inferBody(), {
      tamper: (hd) => {
        hd["x-tc-sig"] = `${hd["x-tc-sig"]!.slice(0, -2)}AA`;
      },
    });
    expect(bad.status).toBe(401);
    expect(h.gw.activeRequests()).toBe(0);
    expect((await h.infer(inferBody())).status).toBe(200);
    expect(h.upstream.calls).toHaveLength(1);
  });

  it("limits each user's request rate when the owner sets one", async () => {
    await h.close();
    h = await createHarness({ userRequestsPerMinute: 2 });
    await seedAnthropic(1);
    okAnthropic();
    for (let i = 0; i < 2; i++) await (await h.infer(inferBody())).text();
    const limited = await h.infer(inferBody());
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("30");
    const body = await errorBody(limited);
    expect(body.tc.code).toBe("too_many_concurrent");
    expect(body.error.type).toBe("rate_limit_error");
    expect(h.upstream.calls).toHaveLength(2);
    // One token comes back every 30 s.
    h.t.clock.advance(30_000);
    expect((await h.infer(inferBody())).status).toBe(200);
    expect((await h.infer(inferBody())).status).toBe(429);
    // Other users have their own bucket; catalog and usage aren't counted.
    expect((await h.call("/tc/1/catalog")).status).toBe(200);
  });

  it("has no request rate limit by default", async () => {
    await seedAnthropic(1);
    okAnthropic();
    for (let i = 0; i < 5; i++) {
      const res = await h.infer(inferBody());
      expect(res.status).toBe(200);
      await res.text();
    }
  });
});

describe("credit", () => {
  beforeEach(async () => {
    await seedAnthropic(1);
    okAnthropic();
  });

  const lastRow = async () => (await h.usageRows()).sort((a, b) => a.id - b.id).at(-1)!;
  const windowSpend = async () =>
    (await h.t.db.select().from(schema.inferenceUsageWindows))
      .map((w) => [w.kind, w.spentMicros])
      .sort();

  it("admits a user whose window is spent while they have credit, and spends it first", async () => {
    // 16 000: one worst case (15 375) fits, then 10 500 is spent and another doesn't.
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { defaultLimit5hUsd: 0.016 });
    h.gw.invalidateSnapshot();
    await (await h.infer(inferBody())).text(); // 10 500 micro-USD: the 5h window is spent
    await h.gw.idle();
    const refused = await h.infer(inferBody());
    expect(refused.status).toBe(429);
    expect((await errorBody(refused)).tc.code).toBe("limit_reached");

    // 30 000 of credit; a request's worst case (its reservation, G7) is 5 × 3 + 1024 × 15.
    await h.t.services.creditAdmin.grant(h.admin, h.user.id, { usd: 0.03 });
    h.t.clock.advance(31_000); // the refused request left the 30 s user state cached
    for (let i = 0; i < 2; i++) {
      // 30 000, then 19 500 left: each covers RESERVATION (15 375), so the spent window doesn't
      // apply.
      const paid = await h.infer(inferBody());
      expect(paid.status).toBe(200);
      await paid.text();
      await h.gw.idle();
      expect(await lastRow()).toMatchObject({ costMicros: USAGE_COST, creditMicros: USAGE_COST });
    }
    expect(await windowSpend()).toEqual([
      ["5h", USAGE_COST],
      ["week", USAGE_COST],
    ]);

    // 9 000 left can't cover a request's worst case, so the window takes the other 6 375, which
    // doesn't fit: a crumb of credit no longer skips the window check (BETA_READINESS_PLAN.md G7).
    const out = await h.infer(inferBody());
    expect(out.status).toBe(429);
    expect((await errorBody(out)).tc).toMatchObject({ code: "limit_reached", window: "5h" });
  });

  it("takes what credit can't cover from the window when the window has room", async () => {
    await h.t.services.creditAdmin.grant(h.admin, h.user.id, { usd: 0.0045 });
    const res = await h.infer(inferBody());
    expect(res.status).toBe(200);
    await res.text();
    await h.gw.idle();
    expect(await lastRow()).toMatchObject({ costMicros: USAGE_COST, creditMicros: 4500 });
    expect(await windowSpend()).toEqual([
      ["5h", USAGE_COST - 4500],
      ["week", USAGE_COST - 4500],
    ]);
  });

  it("still refuses blocked users who have credit", async () => {
    await h.t.services.creditAdmin.grant(h.admin, h.user.id, { usd: 1 });
    await h.t.services.inferenceAdmin.setUserLimits(h.admin, "alice", {
      limit5hUsd: null,
      limitWeekUsd: null,
      blocked: true,
    });
    const res = await h.infer(inferBody());
    expect(res.status).toBe(403);
    expect((await errorBody(res)).tc.code).toBe("blocked");
  });

  it("reports credit in /tc/1/usage", async () => {
    const now = h.t.clock.now();
    await h.t.services.creditAdmin.grant(h.admin, h.user.id, { usd: 0.02, expiresInDays: 3 });
    await (await h.infer(inferBody())).text();
    await h.gw.idle();
    const res = await h.call("/tc/1/usage");
    expect(((await res.json()) as UsageResponse).credit).toEqual({
      balanceUsd: (20_000 - USAGE_COST) / 1e6,
      debtUsd: 0,
      nextExpiry: {
        usd: (20_000 - USAGE_COST) / 1e6,
        at: new Date(now.getTime() + 3 * 86_400_000).toISOString(),
      },
    });
  });

  it("records the session's verified token totals for earning", async () => {
    const sess = await session("ses_credit");
    await (await h.infer(inferBody(), { session: sess })).text();
    await (await h.infer(inferBody(), { session: sess })).text();
    await (await h.infer(inferBody())).text(); // no session: not tied to a trace
    await h.gw.idle();
    const rows = await h.t.db.select().from(schema.inferenceSessionTotals);
    expect(rows).toEqual([
      expect.objectContaining({
        userId: h.user.id,
        sessionKey: sess,
        inputTokens: 2 * USAGE.input,
        outputTokens: 2 * USAGE.output,
        requestCount: 2,
      }),
    ]);
  });
});

describe("routing, stickiness and failover", () => {
  it("keeps a session on its key and round-robins new sessions across keys", async () => {
    const { keys } = await seedAnthropic(2);
    okAnthropic();
    const a = await session("ses_a");
    const b = await session("ses_b");
    const c = await session("ses_c");
    for (const s of [a, b, a, c, b, a]) {
      await (await h.infer(inferBody(), { session: s })).text();
      await h.gw.idle();
    }
    const used = h.upstream.keysUsed();
    const [k0, k1] = [keys[0]!.apiKey, keys[1]!.apiKey];
    // a → cursor 0 → k0; b → cursor 1 → k1; c → cursor 2 → k0. Repeats stay pinned.
    expect(used).toEqual([k0, k1, k0, k0, k1, k0]);
    const pins = await h.t.db.select().from(schema.inferenceSessionAffinity);
    expect(new Map(pins.map((p) => [p.sessionKey, p.keyId]))).toEqual(
      new Map([
        [a, keys[0]!.id],
        [b, keys[1]!.id],
        [c, keys[0]!.id],
      ]),
    );
  });

  it("routes requests without a session and never pins them", async () => {
    await seedAnthropic(2);
    okAnthropic();
    for (let i = 0; i < 3; i++) await (await h.infer(inferBody())).text();
    await h.gw.idle();
    expect(await h.t.db.select().from(schema.inferenceSessionAffinity)).toHaveLength(0);
    expect((await h.usageRows()).every((r) => r.sessionKey === null)).toBe(true);
  });

  it("fails over on 429, benches the key for Retry-After and re-pins", async () => {
    const { keys } = await seedAnthropic(2);
    const [k0, k1] = [keys[0]!, keys[1]!];
    h.upstream.handler = (c) =>
      c.headers["x-api-key"] === k0.apiKey
        ? new Response('{"type":"error"}', { status: 429, headers: { "retry-after": "20" } })
        : streamResponse([anthropicSse()], { signal: c.signal });
    const s = await session("ses_429");
    const res = await h.infer(inferBody(), { session: s });
    expect(res.status).toBe(200);
    await res.text();
    await h.gw.idle();
    expect(h.upstream.keysUsed()).toEqual([k0.apiKey, k1.apiKey]);
    const [pin] = await h.t.db.select().from(schema.inferenceSessionAffinity);
    expect(pin).toMatchObject({ sessionKey: s, keyId: k1.id });
    expect((await h.usageRows())[0]).toMatchObject({ keyId: k1.id, status: "ok" });

    // A new session would get k0 by round-robin, but k0 is cooling down.
    await (await h.infer(inferBody(), { session: await session("ses_new") })).text();
    expect(h.upstream.keysUsed().slice(2)).toEqual([k1.apiKey]);

    // After Retry-After the key is back in rotation.
    h.t.clock.advance(21_000);
    h.upstream.calls = [];
    okAnthropic();
    await h.gw.idle();
    await (await h.infer(inferBody(), { session: await session("ses_later") })).text();
    expect(h.upstream.keysUsed()).toEqual([k0.apiKey]);
  });

  it("marks a key invalid on 401 and serves the request with another key", async () => {
    const { keys } = await seedAnthropic(2);
    const [k0, k1] = [keys[0]!, keys[1]!];
    h.upstream.handler = (c) =>
      c.headers["x-api-key"] === k0.apiKey
        ? new Response('{"type":"error","error":{"message":"invalid x-api-key"}}', { status: 401 })
        : streamResponse([anthropicSse()], { signal: c.signal });
    const res = await h.infer(inferBody(), { session: await session("ses_401") });
    expect(res.status).toBe(200);
    await res.text();
    await h.gw.idle();
    expect(h.upstream.keysUsed()).toEqual([k0.apiKey, k1.apiKey]);
    const keyRows = await h.t.db.select().from(schema.inferenceProviderKeys);
    expect(keyRows.find((k) => k.id === k0.id)).toMatchObject({
      status: "invalid",
      lastError: "Upstream returned HTTP 401",
    });
    const audit = await h.t.db.select().from(schema.auditLog);
    expect(
      audit.some((e) => e.action === "inference.key.invalidated" && e.targetId === k0.id),
    ).toBe(true);

    // The invalid key is skipped from now on, even before the snapshot reloads.
    await (await h.infer(inferBody(), { session: await session("ses_other") })).text();
    expect(h.upstream.keysUsed().slice(2)).toEqual([k1.apiKey]);
  });

  it("marks a key invalid on a 403 permission error (G15)", async () => {
    const { keys } = await seedAnthropic(2);
    const [k0, k1] = [keys[0]!, keys[1]!];
    h.upstream.handler = (c) =>
      c.headers["x-api-key"] === k0.apiKey
        ? new Response(
            JSON.stringify({
              type: "error",
              error: { type: "permission_error", message: "Your API key does not have permission" },
            }),
            { status: 403 },
          )
        : streamResponse([anthropicSse()], { signal: c.signal });
    const res = await h.infer(inferBody(), { session: await session("ses_403") });
    expect(res.status).toBe(200);
    await res.text();
    await h.gw.idle();
    expect(h.upstream.keysUsed()).toEqual([k0.apiKey, k1.apiKey]);
    const row = (await h.t.db.select().from(schema.inferenceProviderKeys)).find(
      (k) => k.id === k0.id,
    );
    expect(row?.status).toBe("invalid");
  });

  it("returns any other 403 to the agent without cooling the key or failing over (G15)", async () => {
    const { keys } = await seedAnthropic(3);
    h.upstream.handler = () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "Output blocked by content filtering for claude-up (request_id: req_0123456789)",
          },
        }),
        { status: 403 },
      );
    const res = await h.infer(inferBody(), { session: await session("ses_403") });
    expect(res.status).toBe(403);
    const body = await errorBody(res);
    expect(body.tc.code).toBe("bad_request");
    expect(body.error.message).toBe(
      "Output blocked by content filtering for claude-x (request_id: [id])",
    );
    // The flagged prompt went to one key only, and the attempt is recorded at $0.
    expect(h.upstream.calls).toHaveLength(1);
    await h.gw.idle();
    expect(await h.usageRows()).toMatchObject([
      { status: "error", httpStatus: 403, keyId: keys[0]!.id, costMicros: 0 },
    ]);
    // No key is cooling down: one user's refused requests can't take capacity from everyone.
    okAnthropic();
    for (const s of ["ses_a", "ses_b", "ses_c"]) {
      expect((await h.infer(inferBody(), { session: await session(s) })).status).toBe(200);
    }
    expect(new Set(h.upstream.keysUsed().slice(1))).toEqual(new Set(keys.map((k) => k.apiKey)));
    const statuses = (await h.t.db.select().from(schema.inferenceProviderKeys)).map(
      (k) => k.status,
    );
    expect(statuses).toEqual(["active", "active", "active"]);
  });

  it("returns a 404 that isn't about the model to the agent without benching the route (G15)", async () => {
    await seedAnthropic(2, "Primary", "https://primary.test/v1");
    h.upstream.handler = () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "not_found_error", message: "File file_011 not found at primary.test" },
        }),
        { status: 404 },
      );
    const res = await h.infer(inferBody());
    expect(res.status).toBe(404);
    const body = await errorBody(res);
    expect(body.tc.code).toBe("bad_request");
    expect(body.error.message).toBe("File file_011 not found at [host]");
    expect(h.upstream.calls).toHaveLength(1);
    // The route is still in rotation for the next request.
    okAnthropic();
    expect((await h.infer(inferBody())).status).toBe(200);
    expect(h.upstream.calls).toHaveLength(2);
  });

  it("fails over from a 5xx provider to the next route and pins there", async () => {
    const first = await seedAnthropic(1, "Primary", "https://primary.test/v1");
    const second = await seedAnthropic(1, "Backup", "https://backup.test/v1");
    await h.t.services.inferenceAdmin.upsertRoute(h.admin, {
      modelId: "claude-x",
      providerId: second.provider.id,
      upstreamModel: "claude-backup",
      priority: 1,
    });
    h.upstream.handler = (c) =>
      c.url.startsWith("https://primary.test")
        ? new Response("upstream exploded", { status: 503 })
        : streamResponse([anthropicSse()], { signal: c.signal });
    const s = await session("ses_5xx");
    const res = await h.infer(inferBody(), { session: s });
    expect(res.status).toBe(200);
    await res.text();
    await h.gw.idle();
    expect(h.upstream.calls.map((c) => [c.url, c.body.model])).toEqual([
      ["https://primary.test/v1/messages", "claude-up"],
      ["https://backup.test/v1/messages", "claude-backup"],
    ]);
    const [pin] = await h.t.db.select().from(schema.inferenceSessionAffinity);
    expect(pin).toMatchObject({ providerId: second.provider.id, keyId: second.keys[0]!.id });
    expect(first.keys).toHaveLength(1);

    // While the primary's key cools down (10 s) the pin keeps the session on the backup.
    await (await h.infer(inferBody(), { session: s })).text();
    expect(h.upstream.calls.at(-1)!.url).toBe("https://backup.test/v1/messages");
  });

  it("fails over on 404, benches the route and keeps other sessions off it", async () => {
    await seedAnthropic(2, "Primary", "https://primary.test/v1");
    const second = await seedAnthropic(1, "Backup", "https://backup.test/v1");
    await h.t.services.inferenceAdmin.upsertRoute(h.admin, {
      modelId: "claude-x",
      providerId: second.provider.id,
      upstreamModel: "claude-backup",
      priority: 1,
    });
    h.upstream.handler = (c) =>
      c.url.startsWith("https://primary.test")
        ? new Response(JSON.stringify({ error: { message: "model: claude-up not found" } }), {
            status: 404,
          })
        : streamResponse([anthropicSse()], { signal: c.signal });
    const res = await h.infer(inferBody(), { session: await session("ses_404") });
    expect(res.status).toBe(200);
    await res.text();
    // The primary's second key isn't tried: the route itself is benched.
    expect(h.upstream.calls.map((c) => c.url)).toEqual([
      "https://primary.test/v1/messages",
      "https://backup.test/v1/messages",
    ]);
    await (await h.infer(inferBody(), { session: await session("ses_other") })).text();
    expect(h.upstream.calls.map((c) => c.url).slice(2)).toEqual([
      "https://backup.test/v1/messages",
    ]);
    // Five minutes later the route is tried again.
    h.t.clock.advance(5 * 60_000 + 1);
    await (await h.infer(inferBody(), { session: await session("ses_later") })).text();
    expect(h.upstream.calls[3]!.url).toBe("https://primary.test/v1/messages");
  });

  it("fails over on 402, benching the key for five minutes", async () => {
    const { keys } = await seedAnthropic(2);
    h.upstream.handler = (c) =>
      c.headers["x-api-key"] === keys[0]!.apiKey
        ? new Response(JSON.stringify({ error: { message: "credit balance too low" } }), {
            status: 402,
          })
        : streamResponse([anthropicSse()], { signal: c.signal });
    for (const s of ["ses_a", "ses_b", "ses_c"]) {
      const res = await h.infer(inferBody(), { session: await session(s) });
      expect(res.status).toBe(200);
      await res.text();
      await h.gw.idle();
    }
    // Only the first request reaches the empty key; later ones skip it while it cools down.
    expect(h.upstream.keysUsed()).toEqual([
      keys[0]!.apiKey,
      keys[1]!.apiKey,
      keys[1]!.apiKey,
      keys[1]!.apiKey,
    ]);
  });

  it("fails over on 408, 409 and 410", async () => {
    await seedAnthropic(4);
    const statuses = [408, 409, 410];
    h.upstream.handler = (c) => {
      const status = statuses.shift();
      return status
        ? new Response("{}", { status })
        : streamResponse([anthropicSse()], { signal: c.signal });
    };
    const res = await h.infer(inferBody());
    expect(res.status).toBe(200);
    await res.text();
    expect(h.upstream.calls).toHaveLength(4);
  });

  it("scrubs the upstream model, hosts and request ids from errors sent to the agent", async () => {
    await seedAnthropic(2, "Anth", "https://api.anth.test/v1");
    h.upstream.handler = () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "claude-up: messages.1.content: bad block (see https://docs.anth.test/errors; request_id: req_011CabcDEF123 via gw.provider.com)",
          },
        }),
        { status: 400 },
      );
    const res = await h.infer(inferBody());
    expect(res.status).toBe(400);
    expect((await errorBody(res)).error.message).toBe(
      "claude-x: messages.1.content: bad block (see [url] request_id: [id] via [host])",
    );
    expect(h.upstream.calls).toHaveLength(1);
  });

  it("serves a slow non-streaming answer once its headers arrived, and fails over when they don't", async () => {
    await h.close();
    h = await createHarness({ upstreamHeadersTimeoutMs: 20 });
    const { keys } = await seedAnthropic(2);
    // Key 0 never answers. Key 1 sends headers at once and takes longer than the headers
    // timeout to generate, as a streamed upstream does for a long non-stream request.
    h.upstream.handler = (c) => {
      if (c.headers["x-api-key"] === keys[0]!.apiKey) {
        return new Promise<Response>((_, reject) =>
          c.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      }
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(enc.encode(anthropicMessageStart()));
          await new Promise((r) => setTimeout(r, 60));
          controller.enqueue(enc.encode(anthropicSse().slice(anthropicMessageStart().length)));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const res = await h.infer(inferBody({ stream: false }), { session: await session("ses_ns") });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { content: unknown[] }).content).toEqual([
      { type: "text", text: "Hello there" },
    ]);
    expect(h.upstream.keysUsed()).toEqual([keys[0]!.apiKey, keys[1]!.apiKey]);
    expect(h.upstream.calls[0]!.signal.aborted).toBe(true);
    await h.gw.idle();
    const rows = await h.usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ keyId: keys[1]!.id, status: "ok", costMicros: USAGE_COST });
  });

  it("fails over when upstream headers don't arrive in time", async () => {
    await h.close();
    h = await createHarness({ upstreamHeadersTimeoutMs: 20 });
    const { keys } = await seedAnthropic(2);
    h.upstream.handler = (c) =>
      c.headers["x-api-key"] === keys[0]!.apiKey
        ? new Promise<Response>((_, reject) =>
            c.signal.addEventListener("abort", () => reject(new Error("aborted"))),
          )
        : streamResponse([anthropicSse()], { signal: c.signal });
    const res = await h.infer(inferBody(), { session: await session("ses_slow") });
    expect(res.status).toBe(200);
    await res.text();
    expect(h.upstream.keysUsed()).toEqual([keys[0]!.apiKey, keys[1]!.apiKey]);
    expect(h.upstream.calls[0]!.signal.aborted).toBe(true);
  });

  it("returns upstream_error when every attempt fails and no_capacity when nothing is usable", async () => {
    const { keys } = await seedAnthropic(2);
    h.upstream.handler = () => new Response("bad gateway", { status: 502 });
    const res = await h.infer(inferBody());
    expect(res.status).toBe(502);
    expect((await errorBody(res)).tc.code).toBe("upstream_error");
    expect(h.upstream.calls).toHaveLength(2);
    await h.gw.idle();
    expect((await h.usageRows())[0]).toMatchObject({ status: "error", httpStatus: 502 });

    // Both keys are cooling down now: nothing to try.
    const none = await h.infer(inferBody());
    expect(none.status).toBe(503);
    expect((await errorBody(none)).tc.code).toBe("no_capacity");
    expect(h.upstream.calls).toHaveLength(2);

    // Disabled keys are never usable either.
    h.t.clock.advance(11_000);
    for (const k of keys) {
      await h.t.services.inferenceAdmin.updateProviderKey(h.admin, k.id, { enabled: false });
    }
    h.gw.invalidateSnapshot();
    expect((await errorBody(await h.infer(inferBody()))).tc.code).toBe("no_capacity");
  });

  it("stops after four attempts", async () => {
    await seedAnthropic(6);
    h.upstream.handler = () => new Response("overloaded", { status: 529 });
    const res = await h.infer(inferBody());
    expect(res.status).toBe(502);
    expect(h.upstream.calls).toHaveLength(4);
  });
});

describe("client abort", () => {
  it("aborts the upstream and records `aborted` usage with tokens reported so far", async () => {
    const { keys } = await seedAnthropic(1);
    h.upstream.handler = (c) =>
      streamResponse(
        [
          anthropicMessageStart(),
          sseEvent("message_delta", {
            type: "message_delta",
            delta: { stop_reason: null },
            usage: { output_tokens: 7 },
          }),
        ],
        { signal: c.signal, hang: true },
      );
    const client = new AbortController();
    const res = await h.infer(inferBody(), { signal: client.signal, session: await session("s") });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("message_start");
    // The relay is pull-based: usage counts once the client has pulled the event through.
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toContain('"output_tokens":7');

    // What the node adapter does on disconnect: abort the signal and cancel the body.
    client.abort();
    await reader.cancel();
    await h.gw.idle();

    expect(h.upstream.calls[0]!.signal.aborted).toBe(true);
    const [row] = await h.usageRows();
    expect(row).toMatchObject({
      status: "aborted",
      keyId: keys[0]!.id,
      inputTokens: USAGE.input,
      outputTokens: 7,
      cacheReadTokens: USAGE.cacheRead,
      cacheWriteTokens: USAGE.cacheWrite,
      costMicros: USAGE.input * 3 + 7 * 15 + USAGE.cacheRead * 0.3 + USAGE.cacheWrite * 3.75,
    });
    expect(h.gw.activeRequests()).toBe(0);
  });

  // Once the request was handed to the upstream the prompt may have reached the provider, so the
  // estimated input is billed (G2): 18 characters ÷ 4 → 5 tokens at $3. Non-streaming requests
  // stream from the upstream too (G14), so the same applies to them.
  for (const stream of [true, false]) {
    it(`bills the estimated input when the client leaves after dispatch, before upstream headers (stream: ${stream})`, async () => {
      await seedAnthropic(1);
      const client = new AbortController();
      h.upstream.handler = (c) =>
        new Promise<Response>((_, reject) => {
          c.signal.addEventListener("abort", () => reject(new Error("aborted")));
          client.abort();
        });
      const res = await h.infer(inferBody({ stream }), { signal: client.signal });
      expect(res.status).toBe(499);
      expect(h.upstream.calls[0]!.body.stream).toBe(true);
      await h.gw.idle();
      expect((await h.usageRows())[0]).toMatchObject({
        status: "aborted",
        inputTokens: 5,
        outputTokens: 0,
        costMicros: 5 * 3,
        estimated: true,
      });
      expect(h.gw.activeRequests()).toBe(0);
    });
  }

  // Never billed: the request never left the gateway (BETA_READINESS_PLAN.md decision 2).
  it("records `aborted` at $0 when the client leaves before the request is dispatched", async () => {
    await seedAnthropic(1);
    okAnthropic();
    const client = new AbortController();
    client.abort();
    const res = await h.infer(inferBody(), { signal: client.signal });
    expect(res.status).toBe(499);
    expect(h.upstream.calls).toHaveLength(0);
    await h.gw.idle();
    expect((await h.usageRows())[0]).toMatchObject({ status: "aborted", costMicros: 0 });
    expect(h.gw.activeRequests()).toBe(0);
  });

  it("bills an Anthropic non-streaming request the client left mid-generation", async () => {
    await seedAnthropic(1);
    const client = new AbortController();
    const enc = new TextEncoder();
    h.upstream.handler = (c) => {
      const parts = [
        anthropicMessageStart(),
        sseEvent("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
        sseEvent("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "z".repeat(150) },
        }),
      ];
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const next = parts.shift();
            if (next) return controller.enqueue(enc.encode(next));
            // Everything so far was relayed (and metered); now the client goes away.
            c.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
            client.abort();
          },
        },
        // Pull only when the relay asks, so the abort comes after the relay used each chunk.
        { highWaterMark: 0 },
      );
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const res = await h.infer(inferBody({ stream: false }), { signal: client.signal });
    expect(res.status).toBe(499);
    await h.gw.idle();
    expect(h.upstream.calls[0]!.signal.aborted).toBe(true);
    expect((await h.usageRows())[0]).toMatchObject({
      status: "aborted",
      estimated: true,
      inputTokens: USAGE.input,
      outputTokens: 50,
      costMicros: USAGE.input * 3 + 50 * 15 + USAGE.cacheRead * 0.3 + USAGE.cacheWrite * 3.75,
    });
    expect(h.gw.activeRequests()).toBe(0);
  });
});

describe("estimated billing", () => {
  const enc = new TextEncoder();
  const chatChunk = (c: unknown) => `data: ${JSON.stringify(c)}\n\n`;
  /** 400 characters: an estimated 100 input tokens. */
  const longPrompt = "x".repeat(400);
  const openBody = (extra: Record<string, unknown> = {}) => ({
    model: "open-x",
    max_tokens: 100,
    stream: true,
    messages: [{ role: "user", content: longPrompt }],
    ...extra,
  });

  it("bills an aborted OpenAI-compatible stream from estimates, not $0", async () => {
    await seedOpenAI();
    h.upstream.handler = (c) =>
      streamResponse([chatChunk({ choices: [{ index: 0, delta: { content: "a".repeat(30) } }] })], {
        signal: c.signal,
        hang: true,
      });
    const client = new AbortController();
    const sess = await session("ses_est");
    const res = await h.infer(openBody(), { signal: client.signal, session: sess });
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("text_delta");
    client.abort();
    await reader.cancel();
    await h.gw.idle();

    const [row] = await h.usageRows();
    expect(row).toMatchObject({
      status: "aborted",
      estimated: true,
      inputTokens: 100,
      outputTokens: 10,
      costMicros: 100 * 1 + 10 * 2,
    });
    // Earning counts served tokens only: the upstream reported none.
    const [totals] = await h.t.db.select().from(schema.inferenceSessionTotals);
    expect(totals).toMatchObject({ inputTokens: 0, outputTokens: 0, requestCount: 1 });
  });

  it("bills the relayed output of an Anthropic stream cut before message_delta", async () => {
    await seedAnthropic(1);
    h.upstream.handler = (c) =>
      streamResponse(
        [
          anthropicMessageStart(),
          sseEvent("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          }),
          sseEvent("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "y".repeat(300) },
          }),
        ],
        { signal: c.signal, hang: true },
      );
    const client = new AbortController();
    const sess = await session("ses_cut");
    const res = await h.infer(inferBody(), { signal: client.signal, session: sess });
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes("text_delta"))
      seen += new TextDecoder().decode((await reader.read()).value);
    client.abort();
    await reader.cancel();
    await h.gw.idle();

    const [row] = await h.usageRows();
    // Input and cache counts came from message_start; output is metered (300 bytes ÷ 3).
    expect(row).toMatchObject({
      status: "aborted",
      estimated: true,
      inputTokens: USAGE.input,
      outputTokens: 100,
      cacheReadTokens: USAGE.cacheRead,
      cacheWriteTokens: USAGE.cacheWrite,
      costMicros: USAGE.input * 3 + 100 * 15 + USAGE.cacheRead * 0.3 + USAGE.cacheWrite * 3.75,
    });
    const [totals] = await h.t.db.select().from(schema.inferenceSessionTotals);
    expect(totals).toMatchObject({ inputTokens: USAGE.input, outputTokens: 1 });
  });

  it("bills estimates when the upstream fails mid-stream", async () => {
    await seedOpenAI();
    h.upstream.handler = () => {
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls++ === 0) {
            controller.enqueue(
              enc.encode(
                chatChunk({ choices: [{ index: 0, delta: { content: "b".repeat(60) } }] }),
              ),
            );
          } else {
            controller.error(new Error("connection reset"));
          }
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const res = await h.infer(openBody());
    const events = parseSse(await res.text());
    expect(events.at(-1)?.event).toBe("error");
    await h.gw.idle();
    expect((await h.usageRows())[0]).toMatchObject({
      status: "error",
      estimated: true,
      inputTokens: 100,
      outputTokens: 20,
      costMicros: 100 + 20 * 2,
    });
  });

  it("estimates an OpenAI-compatible stream that never reports usage (G11)", async () => {
    await seedOpenAI();
    h.upstream.handler = (c) =>
      streamResponse(
        [
          chatSse([
            { choices: [{ index: 0, delta: { content: "Hello!" } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          ]),
        ],
        { signal: c.signal },
      );
    const res = await h.infer(openBody());
    expect(parseSse(await res.text()).at(-1)?.event).toBe("message_stop");
    await h.gw.idle();
    expect((await h.usageRows())[0]).toMatchObject({
      status: "ok",
      estimated: true,
      inputTokens: 100,
      outputTokens: 2,
      costMicros: 100 + 2 * 2,
    });
  });

  it("estimates a non-streaming OpenAI-compatible request whose stream reports no usage", async () => {
    await seedOpenAI();
    h.upstream.handler = (c) =>
      streamResponse(
        [
          chatSse([
            { choices: [{ index: 0, delta: { content: "abcdefghi" } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          ]),
        ],
        { signal: c.signal },
      );
    const body = (await (await h.infer(openBody({ stream: false }))).json()) as {
      content: unknown[];
      usage: Record<string, number>;
    };
    expect(body.content).toEqual([{ type: "text", text: "abcdefghi" }]);
    await h.gw.idle();
    expect((await h.usageRows())[0]).toMatchObject({
      status: "ok",
      estimated: true,
      inputTokens: 100,
      outputTokens: 3,
      costMicros: 100 + 3 * 2,
    });
  });

  it("bills the estimate of a non-streaming request the client walked away from, not $0", async () => {
    await seedOpenAI();
    const client = new AbortController();
    h.upstream.handler = (c) => {
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (pulls++ === 0) {
              controller.enqueue(
                enc.encode(
                  chatChunk({ choices: [{ index: 0, delta: { content: "a".repeat(30) } }] }),
                ),
              );
              return;
            }
            // The first chunk was relayed (and metered); now the client goes away.
            c.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
            client.abort();
          },
        },
        // Pull only when the relay asks, so the abort comes after the relay used each chunk.
        { highWaterMark: 0 },
      );
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const res = await h.infer(openBody({ stream: false }), { signal: client.signal });
    expect(res.status).toBe(499);
    await h.gw.idle();
    expect(h.upstream.calls[0]!.signal.aborted).toBe(true);
    expect((await h.usageRows())[0]).toMatchObject({
      status: "aborted",
      estimated: true,
      inputTokens: 100,
      outputTokens: 10,
      costMicros: 100 * 1 + 10 * 2,
    });
    expect(h.gw.activeRequests()).toBe(0);
  });

  it("answers a non-streaming request that fails mid-stream with the scrubbed error and bills it", async () => {
    await seedOpenAI();
    h.upstream.handler = (c) =>
      streamResponse(
        [
          chatChunk({ choices: [{ index: 0, delta: { content: "c".repeat(30) } }] }),
          chatChunk({ error: { message: "gpt-up is overloaded at oai.test" } }),
        ],
        { signal: c.signal },
      );
    const res = await h.infer(openBody({ stream: false }));
    expect(res.status).toBe(502);
    const body = await errorBody(res);
    expect(body.tc.code).toBe("upstream_error");
    expect(body.error.message).toBe("open-x is overloaded at [host]");
    await h.gw.idle();
    expect((await h.usageRows())[0]).toMatchObject({
      status: "error",
      estimated: true,
      inputTokens: 100,
      outputTokens: 10,
    });
  });
});

describe("usage write failures (G5)", () => {
  const fast = { usageRetryDelaysMs: [1, 1, 1] };

  async function spent() {
    const windows = await h.t.db.select().from(schema.inferenceUsageWindows);
    return windows.find((w) => w.kind === "5h")?.spentMicros ?? 0;
  }

  it("retries a failed write and charges a write that did commit only once", async () => {
    await h.close();
    h = await createHarness(fast, { runtime: flaky(["commit-then-fail", "fail", "ok"]) });
    await seedAnthropic(1);
    okAnthropic();
    await (await h.infer(inferBody())).text();
    await h.gw.idle();
    const rows = await h.usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await spent()).toBe(USAGE_COST);
    expect(h.gw.activeRequests()).toBe(0);
  });

  it("spools a row whose retries all failed and writes it later", async () => {
    await h.close();
    h = await createHarness(fast, { runtime: flaky(["fail", "fail", "fail", "fail", "fail"]) });
    await seedAnthropic(1);
    okAnthropic();
    await (await h.infer(inferBody())).text();
    await h.gw.idle();
    expect(await h.usageRows()).toHaveLength(0);
    // The slot is free again; the row waits in memory.
    expect(h.gw.activeRequests()).toBe(0);
    await h.gw.flushUsageSpool(); // fifth failure: still down
    expect(await h.usageRows()).toHaveLength(0);
    // The row waits out its backoff (the 5 s flush interval after a first failure).
    await h.gw.flushUsageSpool();
    expect(await h.usageRows()).toHaveLength(0);
    h.t.clock.advance(5_000);
    await h.gw.flushUsageSpool();
    expect(await h.usageRows()).toHaveLength(1);
    expect(await spent()).toBe(USAGE_COST);
    await h.gw.flushUsageSpool();
    expect(await h.usageRows()).toHaveLength(1);
  });

  it("pauses inference while too many rows are spooled", async () => {
    await h.close();
    const plan: Array<"fail" | "ok"> = Array(8).fill("fail");
    h = await createHarness({ ...fast, usageSpoolFailClosedAt: 1 }, { runtime: flaky(plan) });
    await seedAnthropic(1);
    okAnthropic();
    for (let i = 0; i < 2; i++) {
      await (await h.infer(inferBody())).text();
      await h.gw.idle();
    }
    const paused = await h.infer(inferBody());
    expect(paused.status).toBe(503);
    expect((await errorBody(paused)).tc.code).toBe("inference_disabled");
    expect(h.upstream.calls).toHaveLength(2);
    await h.gw.flushUsageSpool();
    expect(await h.usageRows()).toHaveLength(2);
    expect((await h.infer(inferBody())).status).toBe(200);
  });

  it("drops a row that can never be written instead of retrying or spooling it", async () => {
    await h.close();
    // Any spooled row would pause inference for everyone.
    h = await createHarness({ usageRetryDelaysMs: [60_000], usageSpoolFailClosedAt: 0 });
    await seedAnthropic(1);
    const bob = await createUser(h.t, "bob");
    okAnthropic();
    // Alice deletes her account while her request is in flight: her usage row now violates its
    // foreign key (SQLSTATE 23503) however often it is retried.
    const res = await h.infer(inferBody());
    expect(res.status).toBe(200);
    await h.t.services.users.deleteUser(h.user.id);
    await res.text();
    // No 60 s retry: the write is dropped at once.
    await h.gw.idle();
    expect(await h.usageRows()).toHaveLength(0);

    const minted = await mintToken(SECRET, bob.id, { now: h.t.clock.now() });
    const next = await h.infer(inferBody(), {
      token: minted.token,
      signingSecret: minted.signingSecret,
    });
    expect(next.status).toBe(200);
    await next.text();
    await h.gw.idle();
    expect(await h.usageRows()).toMatchObject([{ userId: bob.id, costMicros: USAGE_COST }]);
  });

  it("drops a spooled row that can never be written and still writes the rows after it", async () => {
    const errors: unknown[] = [];
    const logger = {
      ...silentLogger,
      error: (o: unknown) => errors.push(o),
    } as typeof silentLogger;
    const spool = new UsageSpool(
      (row) => h.t.services.inference.recordUsage(row),
      h.t.clock,
      logger,
      10,
      5_000,
    );
    const row = (userId: string, requestId: string) => ({
      requestId,
      userId,
      modelId: "claude-x",
      providerId: null,
      keyId: null,
      sessionKey: null,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 18,
      status: "ok" as const,
      httpStatus: 200,
      durationMs: 1,
      startedAt: h.t.clock.now(),
    });
    spool.add(row("usr_deleted", "00000000-0000-4000-8000-000000000001"));
    spool.add(row(h.user.id, "00000000-0000-4000-8000-000000000002"));
    await spool.flush();
    expect(spool.size).toBe(0);
    expect((await h.usageRows()).map((r) => r.userId)).toEqual([h.user.id]);
    expect(errors).toHaveLength(1);
  });

  it("cuts usage-write retries short at shutdown and spools what still fails", async () => {
    await h.close();
    // A minute-long retry would outlast Railway's draining window; close() doesn't wait for it.
    h = await createHarness({ usageRetryDelaysMs: [60_000] }, { runtime: flaky(["fail"]) });
    await seedAnthropic(1);
    okAnthropic();
    await (await h.infer(inferBody())).text();
    await h.gw.close();
    // The row went to the spool and the shutdown flush wrote it.
    expect(await h.usageRows()).toHaveLength(1);
  });

  it("stops waiting at the shutdown deadline", async () => {
    await h.close();
    let release!: () => void;
    const stuck = new Promise<void>((r) => {
      release = r;
    });
    h = await createHarness(
      {},
      {
        runtime: (base) => ({
          ...base,
          async recordUsage(input) {
            await stuck; // a database that stopped answering
            return base.recordUsage(input);
          },
        }),
      },
    );
    await seedAnthropic(1);
    okAnthropic();
    await (await h.infer(inferBody())).text();
    await h.gw.close({ signal: AbortSignal.timeout(20) });
    release();
    await h.gw.idle();
  });

  it("drops rows past the spool's size and writes the rest at shutdown", async () => {
    await h.close();
    const plan: Array<"fail" | "ok"> = Array(8).fill("fail");
    h = await createHarness({ ...fast, usageSpoolMax: 1 }, { runtime: flaky(plan) });
    await seedAnthropic(1);
    okAnthropic();
    for (let i = 0; i < 2; i++) {
      await (await h.infer(inferBody())).text();
      await h.gw.idle();
    }
    await h.gw.close();
    expect(await h.usageRows()).toHaveLength(1);
  });
});

describe("reservations (G7)", () => {
  /** Upstream streams that stay open until `finish()` completes them all. */
  function heldUpstream() {
    const pending: Array<() => void> = [];
    h.upstream.handler = (c) => {
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(anthropicMessageStart()));
          pending.push(() => {
            controller.enqueue(enc.encode(anthropicSse().slice(anthropicMessageStart().length)));
            controller.close();
          });
          c.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    return () => {
      for (const f of pending.splice(0)) f();
    };
  }

  it("counts in-flight requests at their worst case against the window", async () => {
    await seedAnthropic(1);
    // Room for one request's reservation, not two.
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { defaultLimit5hUsd: 0.03 });
    expect(RESERVATION).toBeGreaterThan(15_000);
    const finish = heldUpstream();
    const first = await h.infer(inferBody());
    expect(first.status).toBe(200);
    const reading = first.text();

    const second = await h.infer(inferBody());
    expect(second.status).toBe(429);
    expect((await errorBody(second)).tc).toMatchObject({ code: "limit_reached", window: "5h" });
    expect(h.upstream.calls).toHaveLength(1);

    // Once the first is recorded (10 500 of 30 000 spent) its reservation is released.
    finish();
    await reading;
    await h.gw.idle();
    okAnthropic();
    const third = await h.infer(inferBody());
    expect(third.status).toBe(200);
    await third.text();
  });

  it("lets credit skip the windows only while it covers every reservation", async () => {
    await seedAnthropic(1);
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { defaultLimit5hUsd: 0.016 });
    okAnthropic();
    await (await h.infer(inferBody())).text(); // 10 500 of 16 000: no room for a worst case
    await h.gw.idle();
    // Enough for one reservation, not two.
    await h.t.services.creditAdmin.grant(h.admin, h.user.id, { usd: 0.02 });
    h.t.clock.advance(31_000);
    const finish = heldUpstream();
    const first = await h.infer(inferBody());
    expect(first.status).toBe(200);
    const reading = first.text();
    const second = await h.infer(inferBody());
    expect(second.status).toBe(429);
    expect((await errorBody(second)).tc.code).toBe("limit_reached");
    finish();
    await reading;
    await h.gw.idle();
  });

  it("refuses a request whose worst case doesn't fit what is left of the window", async () => {
    await seedAnthropic(1);
    // Nothing spent yet, but the window is one micro-USD short of a whole reservation.
    await h.t.services.inferenceAdmin.updateSettings(h.admin, {
      defaultLimit5hUsd: (RESERVATION - 1) / 1e6,
    });
    okAnthropic();
    const refused = await h.infer(inferBody());
    expect(refused.status).toBe(429);
    expect((await errorBody(refused)).tc).toMatchObject({ code: "limit_reached", window: "5h" });
    expect(h.upstream.calls).toHaveLength(0);
    // A request asking for less output fits.
    const small = await h.infer(inferBody({ max_tokens: 1000 }));
    expect(small.status).toBe(200);
    await small.text();
  });

  it("counts every user's in-flight requests against the global caps", async () => {
    await seedAnthropic(1);
    // One worst case fits under the hourly cap, two don't.
    await h.t.services.inferenceAdmin.updateSettings(h.admin, {
      globalLimitHourUsd: (RESERVATION * 1.5) / 1e6,
    });
    h.gw.invalidateSnapshot();
    const finish = heldUpstream();
    const first = await h.infer(inferBody());
    expect(first.status).toBe(200);
    const reading = first.text();

    // Nothing is recorded yet, but the first request's reservation leaves no room.
    const second = await h.infer(inferBody());
    expect(second.status).toBe(503);
    expect((await errorBody(second)).tc.code).toBe("inference_disabled");
    expect(h.upstream.calls).toHaveLength(1);
    finish();
    await reading;
    await h.gw.idle();
  });

  it("counts spooled usage the database hasn't seen", async () => {
    await h.close();
    h = await createHarness(
      { usageRetryDelaysMs: [1] },
      { runtime: flaky(["fail", "fail", "fail"]) },
    );
    await seedAnthropic(1);
    await h.t.services.inferenceAdmin.updateSettings(h.admin, { defaultLimit5hUsd: 0.02 });
    okAnthropic();
    await (await h.infer(inferBody())).text();
    await h.gw.idle();
    expect(await h.usageRows()).toHaveLength(0);
    // The database shows nothing spent, but the spooled 10 500 leaves no room for a worst case.
    const refused = await h.infer(inferBody());
    expect(refused.status).toBe(429);
    expect((await errorBody(refused)).tc.code).toBe("limit_reached");
    await h.gw.flushUsageSpool(); // third failure
    h.t.clock.advance(5_000);
    await h.gw.flushUsageSpool();
    expect(await h.usageRows()).toHaveLength(1);
    h.t.clock.advance(31_000);
    expect((await h.infer(inferBody())).status).toBe(429);
  });
});

describe("key touches", () => {
  it("stamps last_used_at in batches on flush", async () => {
    const { keys } = await seedAnthropic(1);
    okAnthropic();
    await (await h.infer(inferBody())).text();
    await h.gw.idle();
    let [row] = await h.t.db.select().from(schema.inferenceProviderKeys);
    expect(row!.lastUsedAt).toBeNull();
    await h.gw.close();
    [row] = await h.t.db.select().from(schema.inferenceProviderKeys);
    expect(row!.id).toBe(keys[0]!.id);
    expect(row!.lastUsedAt).toEqual(h.t.clock.now());
  });
});
