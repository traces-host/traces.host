import { schema } from "@traces-host/core-server";
import { describe, expect, it } from "vitest";
import { chatTransform, passthroughTransform, type StreamTransform } from "../src/relay.js";
import { type AnthropicEvent, SseParser } from "../src/sse.js";
import { AnthropicUsageObserver } from "../src/translate/anthropic-usage.js";
import { MessageAssembler } from "../src/translate/assemble.js";
import {
  estimateInputTokens,
  IMAGE_TOKENS,
  OutputMeter,
  settleUsage,
} from "../src/translate/estimate.js";
import {
  chatEffort,
  reasoningEffort,
  sanitizeAnthropicRequest,
  toAnthropicUpstreamBody,
  toChatRequest,
} from "../src/translate/request.js";
import {
  ChatStreamTranslator,
  chatUsageToTokens,
  mapFinishReason,
} from "../src/translate/response.js";
import type { AnthropicRequest, ChatChunk } from "../src/translate/types.js";
import {
  filterAnthropicBeta,
  isAuthError,
  isUnknownModel,
  sanitizeUpstreamMessage,
} from "../src/upstream.js";

const ANTHROPIC_BETA_ALLOWLIST = schema.DEFAULT_ANTHROPIC_BETA_ALLOWLIST;

describe("Anthropic → Chat request", () => {
  const conversation: AnthropicRequest = {
    model: "public-model",
    max_tokens: 1000,
    temperature: 0.5,
    top_p: 0.9,
    top_k: 5,
    stop_sequences: ["END"],
    stream: true,
    metadata: { user_id: "u_1" },
    system: [
      { type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Be brief." },
    ],
    tools: [
      {
        name: "read",
        description: "Read a file",
        input_schema: { type: "object", properties: { path: { type: "string" } } },
        cache_control: { type: "ephemeral" },
      },
      { type: "web_search_20250305", name: "web_search" },
    ],
    tool_choice: { type: "auto", disable_parallel_tool_use: true },
    thinking: { type: "enabled", budget_tokens: 8000 },
    messages: [
      { role: "user", content: "Look at a.ts" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "anthropic thought", signature: "EqQBCkYIBxgCKkB" },
          { type: "redacted_thinking", data: "xyz" },
          { type: "text", text: "Reading." },
          { type: "tool_use", id: "call_1", name: "read", input: { path: "a.ts" } },
          { type: "tool_use", id: "call_2", name: "read", input: { path: "b.ts" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "file a" },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            is_error: true,
            content: [{ type: "text", text: "ENOENT: b.ts" }],
          },
          { type: "text", text: "Also this:", cache_control: { type: "ephemeral" } },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "echo me", signature: "tc.reasoning_content" },
          { type: "thinking", thinking: "not me", signature: "tc.reasoning" },
          { type: "tool_use", id: "call_3", name: "screenshot", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_3",
            content: [{ type: "image", source: { type: "url", url: "https://img.test/s.png" } }],
          },
        ],
      },
    ],
  };

  it("translates a full conversation (golden)", () => {
    expect(toChatRequest(conversation, { upstreamModel: "up-model", reasoning: true })).toEqual({
      model: "up-model",
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 1000,
      temperature: 0.5,
      top_p: 0.9,
      stop: ["END"],
      reasoning_effort: "medium",
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "Read a file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
      tool_choice: "auto",
      parallel_tool_calls: false,
      messages: [
        { role: "system", content: "You are helpful.\n\nBe brief." },
        { role: "user", content: "Look at a.ts" },
        {
          role: "assistant",
          content: "Reading.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "read", arguments: '{"path":"a.ts"}' },
            },
            {
              id: "call_2",
              type: "function",
              function: { name: "read", arguments: '{"path":"b.ts"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "file a" },
        { role: "tool", tool_call_id: "call_2", content: "Error: ENOENT: b.ts" },
        {
          role: "user",
          content: [
            { type: "text", text: "Also this:" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          reasoning_content: "echo me",
          tool_calls: [
            { id: "call_3", type: "function", function: { name: "screenshot", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_3", content: "(image output attached below)" },
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://img.test/s.png" } }],
        },
      ],
    });
  });

  it("never copies cache_control, metadata or top_k", () => {
    const out = JSON.stringify(
      toChatRequest(conversation, { upstreamModel: "x", reasoning: true }),
    );
    expect(out).not.toContain("cache_control");
    expect(out).not.toContain("u_1");
    expect(out).not.toContain("top_k");
  });

  it("maps tool_choice", () => {
    const base: AnthropicRequest = {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "t", input_schema: { type: "object" } }],
    };
    const choice = (tc: AnthropicRequest["tool_choice"]) =>
      toChatRequest({ ...base, tool_choice: tc }, { upstreamModel: "u", reasoning: false });
    expect(choice({ type: "any" }).tool_choice).toBe("required");
    expect(choice({ type: "none" }).tool_choice).toBe("none");
    expect(choice({ type: "tool", name: "t" }).tool_choice).toEqual({
      type: "function",
      function: { name: "t" },
    });
    expect(choice({ type: "auto" }).parallel_tool_calls).toBeUndefined();
    // No tools survive → no tool_choice either.
    expect(
      toChatRequest(
        { ...base, tools: [], tool_choice: { type: "any" } },
        { upstreamModel: "u", reasoning: false },
      ).tool_choice,
    ).toBeUndefined();
  });

  it("maps thinking budgets to reasoning_effort only for reasoning models", () => {
    expect(reasoningEffort(1024)).toBe("low");
    expect(reasoningEffort(4096)).toBe("low");
    expect(reasoningEffort(4097)).toBe("medium");
    expect(reasoningEffort(16_384)).toBe("medium");
    expect(reasoningEffort(32_000)).toBe("high");
    const req: AnthropicRequest = {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "enabled", budget_tokens: 2000 },
    };
    expect(toChatRequest(req, { upstreamModel: "u", reasoning: false }).reasoning_effort).toBe(
      undefined,
    );
    expect(toChatRequest(req, { upstreamModel: "u", reasoning: true }).reasoning_effort).toBe(
      "low",
    );
  });

  it("maps adaptive thinking's output_config.effort to reasoning_effort", () => {
    expect(chatEffort("low")).toBe("low");
    expect(chatEffort("medium")).toBe("medium");
    expect(chatEffort("high")).toBe("high");
    expect(chatEffort("xhigh")).toBe("high");
    expect(chatEffort("max")).toBe("high");
    const req: AnthropicRequest = {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
    };
    expect(toChatRequest(req, { upstreamModel: "u", reasoning: false }).reasoning_effort).toBe(
      undefined,
    );
    expect(toChatRequest(req, { upstreamModel: "u", reasoning: true }).reasoning_effort).toBe(
      "medium",
    );
    // An explicit effort wins over a thinking budget.
    expect(
      toChatRequest(
        {
          ...req,
          thinking: { type: "enabled", budget_tokens: 32_000 },
          output_config: { effort: "low" },
        },
        { upstreamModel: "u", reasoning: true },
      ).reasoning_effort,
    ).toBe("low");
    // Disabled thinking, or adaptive thinking without an effort, sends none.
    expect(
      toChatRequest(
        { ...req, thinking: { type: "disabled" } },
        { upstreamModel: "u", reasoning: true },
      ).reasoning_effort,
    ).toBeUndefined();
    expect(
      toChatRequest({ ...req, output_config: undefined }, { upstreamModel: "u", reasoning: true })
        .reasoning_effort,
    ).toBeUndefined();
  });

  it("joins text-only user turns into a string and omits stream_options when not streaming", () => {
    const out = toChatRequest(
      {
        model: "m",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "one" },
              { type: "text", text: "two" },
            ],
          },
        ],
      },
      { upstreamModel: "u", reasoning: false },
    );
    expect(out).toEqual({
      model: "u",
      stream: false,
      messages: [{ role: "user", content: "one\n\ntwo" }],
    });
  });

  it("prepares Anthropic passthrough bodies", () => {
    const body: AnthropicRequest = {
      model: "public",
      max_tokens: 10,
      stream: true,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "from chat upstream", signature: "tc.reasoning_content" },
            { type: "thinking", thinking: "real", signature: "EqQB" },
            { type: "text", text: "hello" },
          ],
        },
      ],
    };
    expect(toAnthropicUpstreamBody(body, "claude-up")).toEqual({
      model: "claude-up",
      max_tokens: 10,
      stream: true,
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "real", signature: "EqQB" },
            { type: "text", text: "hello" },
          ],
        },
      ],
    });
  });
});

function run(chunks: ChatChunk[]): { events: AnthropicEvent[]; tr: ChatStreamTranslator } {
  const tr = new ChatStreamTranslator({ messageId: "msg_1", model: "public-model" });
  const events = chunks.flatMap((c) => tr.push(c));
  events.push(...tr.finish());
  return { events, tr };
}

const messageStart = {
  event: "message_start",
  data: {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "public-model",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  },
};

describe("Chat stream → Anthropic events", () => {
  it("translates reasoning and text with cached-token usage (golden)", () => {
    const { events, tr } = run([
      { id: "chatcmpl-1", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
      { choices: [{ index: 0, delta: { reasoning_content: "Let me" } }] },
      { choices: [{ index: 0, delta: { reasoning_content: " think." } }] },
      { choices: [{ index: 0, delta: { content: "Hello" } }] },
      { choices: [{ index: 0, delta: { content: " world" } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 30 },
        },
      },
    ]);
    expect(events).toEqual([
      messageStart,
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Let me" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: " think." },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "tc.reasoning_content" },
        },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Hello" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: " world" },
        },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: {
            input_tokens: 70,
            output_tokens: 20,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 0,
          },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
    expect(tr.completed).toBe(true);
    expect(tr.tokens).toEqual({
      inputTokens: 70,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 0,
    });
  });

  it("streams parallel tool calls with chunked arguments (golden)", () => {
    const { events } = run([
      { choices: [{ delta: { content: "Reading both." } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_a",
                  type: "function",
                  function: { name: "read", arguments: "" },
                },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 1, id: "call_b", function: { name: "read", arguments: '{"path":' } },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '"b"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 50, completion_tokens: 12 } },
    ]);
    expect(events).toEqual([
      messageStart,
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Reading both." },
        },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "call_a", name: "read", input: {} },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"pa' },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: 'th":"a"}' },
        },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "call_b", name: "read", input: {} },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '{"path":' },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '"b"}' },
        },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: {
            input_tokens: 50,
            output_tokens: 12,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  });

  it("maps stop reasons", () => {
    expect(mapFinishReason("stop")).toBe("end_turn");
    expect(mapFinishReason("length")).toBe("max_tokens");
    expect(mapFinishReason("tool_calls")).toBe("tool_use");
    expect(mapFinishReason("function_call")).toBe("tool_use");
    expect(mapFinishReason("content_filter")).toBe("refusal");
    expect(mapFinishReason(null)).toBe("end_turn");
    const stopReason = (events: AnthropicEvent[]) =>
      (events.find((e) => e.event === "message_delta")!.data.delta as { stop_reason: string })
        .stop_reason;
    expect(
      stopReason(run([{ choices: [{ delta: { content: "x" }, finish_reason: "length" }] }]).events),
    ).toBe("max_tokens");
    // Some upstreams finish tool turns with "stop"; the agent still needs tool_use.
    expect(
      stopReason(
        run([
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: "c", function: { name: "t", arguments: "{}" } }],
                },
                finish_reason: "stop",
              },
            ],
          },
        ]).events,
      ),
    ).toBe("tool_use");
  });

  it("uses the tc.reasoning signature for `reasoning` deltas", () => {
    const { events } = run([
      { choices: [{ delta: { reasoning: "hmm" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
    expect(events.map((e) => (e.data.delta as { type?: string } | undefined)?.type)).toContain(
      "signature_delta",
    );
    expect(JSON.stringify(events)).toContain('"signature":"tc.reasoning"');
  });

  it("ends with an error event on upstream errors or early EOF", () => {
    const errored = run([
      { choices: [{ delta: { content: "par" } }] },
      { error: { message: "overloaded" } },
    ]);
    expect(errored.events.at(-1)).toEqual({
      event: "error",
      data: { type: "error", error: { type: "api_error", message: "overloaded" } },
    });
    expect(errored.tr.completed).toBe(false);
    const early = run([{ choices: [{ delta: { content: "par" } }] }]);
    expect(early.events.at(-1)?.event).toBe("error");
    expect(early.events.some((e) => e.event === "message_stop")).toBe(false);
  });

  it("treats a stream that never said why it stopped as failed", () => {
    const tr = new ChatStreamTranslator({ messageId: "msg_1", model: "m" });
    expect(tr.finish().map((e) => e.event)).toEqual(["message_start", "error"]);
  });
});

describe("usage mapping", () => {
  it("splits cached tokens out of prompt tokens", () => {
    expect(
      chatUsageToTokens({
        prompt_tokens: 1000,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 800 },
      }),
    ).toEqual({ inputTokens: 200, outputTokens: 10, cacheReadTokens: 800, cacheWriteTokens: 0 });
    expect(
      chatUsageToTokens({ prompt_tokens: 100, completion_tokens: 1, prompt_cache_hit_tokens: 64 }),
    ).toEqual({ inputTokens: 36, outputTokens: 1, cacheReadTokens: 64, cacheWriteTokens: 0 });
    expect(
      chatUsageToTokens({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } }),
    ).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 10, cacheWriteTokens: 0 });
    expect(chatUsageToTokens(null)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("reads Anthropic stream usage from message_start and cumulative message_delta", () => {
    const o = new AnthropicUsageObserver();
    o.observe({
      event: "message_start",
      data: JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 12,
            cache_creation_input_tokens: 300,
            cache_read_input_tokens: 4000,
            output_tokens: 1,
          },
        },
      }),
    });
    o.observe({ event: "ping", data: '{"type":"ping"}' });
    o.observe({
      event: "message_delta",
      data: '{"type":"message_delta","usage":{"output_tokens":5}}',
    });
    o.observe({
      event: "message_delta",
      data: '{"type":"message_delta","usage":{"output_tokens":42,"input_tokens":0}}',
    });
    expect(o.completed).toBe(false);
    o.observe({ event: "message_stop", data: '{"type":"message_stop"}' });
    expect(o.completed).toBe(true);
    expect(o.tokens).toEqual({
      inputTokens: 12,
      outputTokens: 42,
      cacheReadTokens: 4000,
      cacheWriteTokens: 300,
    });
    o.observe({ event: "error", data: "not json" });
    expect(o.errored).toBe(false);
    o.observe({ event: "error", data: '{"type":"error","error":{"type":"overloaded_error"}}' });
    expect(o.errored).toBe(true);
  });
});

describe("non-streaming replies assembled from the stream (G14)", () => {
  const enc = new TextEncoder();
  /** No rewriting: the public id equals the upstream one and errors pass unchanged. */
  const unscrubbed = (model: string) => ({ model, scrub: (m: string) => m });

  /** Runs upstream SSE text through a stream transform and assembles what the client would get. */
  function assembleFrom(transform: StreamTransform, upstream: string, size = 29) {
    const parser = new SseParser();
    const a = new MessageAssembler();
    const feed = (parts: Uint8Array[]) => {
      for (const p of parts) for (const ev of parser.push(p)) a.observe(ev);
    };
    for (let i = 0; i < upstream.length; i += size) {
      feed(transform.chunk(enc.encode(upstream.slice(i, i + size))));
    }
    feed(transform.end());
    for (const ev of parser.end()) a.observe(ev);
    return { assembler: a, body: a.body(), transform };
  }

  const chatStream = (chunks: ChatChunk[]) =>
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  const sse = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  it("keeps the largest Chat usage when a later chunk reports zeros", () => {
    const { body, transform } = assembleFrom(
      chatTransform({ messageId: "msg_z", ...unscrubbed("public") }),
      chatStream([
        { choices: [{ index: 0, delta: { content: "Hi" } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 40,
            completion_tokens: 9,
            prompt_tokens_details: { cached_tokens: 8 },
          },
        },
        // A proxy repeating an empty usage object must not erase the real counts.
        { choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } },
      ]),
    );
    const real = { inputTokens: 32, outputTokens: 9, cacheReadTokens: 8, cacheWriteTokens: 0 };
    expect(transform.tokens).toEqual(real);
    expect(body?.usage).toEqual({
      input_tokens: 32,
      output_tokens: 9,
      cache_read_input_tokens: 8,
      cache_creation_input_tokens: 0,
    });
  });

  it("matches the removed non-stream path for Chat thinking, text and tool use", () => {
    const { assembler, body, transform } = assembleFrom(
      chatTransform({ messageId: "msg_x", ...unscrubbed("public") }),
      chatStream([
        { id: "chatcmpl-9", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
        { choices: [{ index: 0, delta: { reasoning_content: "Need the " } }] },
        { choices: [{ index: 0, delta: { reasoning_content: "file." } }] },
        { choices: [{ index: 0, delta: { content: "Let me check." } }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "read", arguments: '{"pa' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 1,
                    id: "call_2",
                    type: "function",
                    function: { name: "read", arguments: "not json" },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 40,
            completion_tokens: 9,
            prompt_tokens_details: { cached_tokens: 8 },
          },
        },
      ]),
    );
    expect(assembler.completed).toBe(true);
    // What `chatCompletionToAnthropic` returned for the same completion (golden from ab7c173).
    expect(body).toEqual({
      id: "msg_x",
      type: "message",
      role: "assistant",
      model: "public",
      content: [
        { type: "thinking", thinking: "Need the file.", signature: "tc.reasoning_content" },
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "call_1", name: "read", input: { path: "a" } },
        { type: "tool_use", id: "call_2", name: "read", input: {} },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: {
        input_tokens: 32,
        output_tokens: 9,
        cache_read_input_tokens: 8,
        cache_creation_input_tokens: 0,
      },
    });
    expect(transform.tokens).toEqual({
      inputTokens: 32,
      outputTokens: 9,
      cacheReadTokens: 8,
      cacheWriteTokens: 0,
    });
  });

  it("matches the removed non-stream path for a text-only Chat reply", () => {
    const { body } = assembleFrom(
      chatTransform({ messageId: "msg_t", ...unscrubbed("open-x") }),
      chatStream([
        { choices: [{ index: 0, delta: { role: "assistant", content: "Hi" } }] },
        { choices: [{ index: 0, delta: { content: "!" }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } },
      ]),
    );
    expect(body).toEqual({
      id: "msg_t",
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
  });

  it("matches the body Anthropic returns without streaming, for thinking, text and tool use", () => {
    // The non-streaming body the removed path passed through unchanged.
    const message = {
      id: "msg_01",
      type: "message",
      role: "assistant",
      model: "claude-up",
      content: [
        { type: "thinking", thinking: "Check the file first.", signature: "EqQBCgIYAhIM" },
        { type: "text", text: "Reading it now." },
        { type: "tool_use", id: "toolu_01", name: "read", input: { path: "a.ts", lines: [1, 2] } },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: {
        input_tokens: 120,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 4000,
        output_tokens: 61,
        service_tier: "standard",
      },
    };
    const stream = [
      sse("message_start", {
        type: "message_start",
        message: {
          ...message,
          content: [],
          stop_reason: null,
          usage: { ...message.usage, output_tokens: 1 },
        },
      }),
      sse("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Check the " },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "file first." },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "EqQBCgIYAhIM" },
      }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("content_block_start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      }),
      sse("ping", { type: "ping" }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Reading it now." },
      }),
      sse("content_block_stop", { type: "content_block_stop", index: 1 }),
      sse("content_block_start", {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "toolu_01", name: "read", input: {} },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: "" },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"path": "a.ts", ' },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '"lines": [1, 2]}' },
      }),
      sse("content_block_stop", { type: "content_block_stop", index: 2 }),
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 61 },
      }),
      sse("message_stop", { type: "message_stop" }),
    ].join("");
    const { assembler, body, transform } = assembleFrom(
      passthroughTransform(unscrubbed("claude-up")),
      stream,
    );
    expect(assembler.completed).toBe(true);
    expect(body).toEqual(message);
    expect(transform.tokens).toEqual({
      inputTokens: 120,
      outputTokens: 61,
      cacheReadTokens: 4000,
      cacheWriteTokens: 0,
    });
  });

  it("keeps a tool's starting input when no JSON arrives and joins citations", () => {
    const a = new MessageAssembler();
    const feed = (event: string, data: unknown) => a.observe({ event, data: JSON.stringify(data) });
    feed("message_start", { type: "message_start", message: { id: "m", content: [], usage: {} } });
    feed("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "t", name: "now", input: {} },
    });
    feed("content_block_stop", { type: "content_block_stop", index: 0 });
    feed("content_block_start", {
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    });
    feed("content_block_delta", {
      type: "content_block_delta",
      index: 1,
      delta: { type: "citations_delta", citation: { cited_text: "x" } },
    });
    feed("content_block_delta", {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "y" },
    });
    expect(a.completed).toBe(false);
    expect(a.body()?.content).toEqual([
      { type: "tool_use", id: "t", name: "now", input: {} },
      { type: "text", text: "y", citations: [{ cited_text: "x" }] },
    ]);
  });

  it("reports the error that ended the stream and is never complete without message_stop", () => {
    const failed = assembleFrom(
      chatTransform({ messageId: "msg_e", ...unscrubbed("m") }),
      `data: ${JSON.stringify({ choices: [{ delta: { content: "par" } }] })}\n\ndata: ${JSON.stringify({ error: { message: "overloaded" } })}\n\n`,
    );
    expect(failed.assembler.completed).toBe(false);
    expect(failed.assembler.error).toEqual({ type: "api_error", message: "overloaded" });
    const cut = assembleFrom(
      passthroughTransform(unscrubbed("m")),
      sse("message_start", { type: "message_start", message: { id: "m", content: [] } }),
    );
    expect(cut.assembler.completed).toBe(false);
    expect(cut.assembler.error?.message).toBe("Upstream stream ended early");
    expect(new MessageAssembler().body()).toBeNull();
  });
});

describe("client request sanitizing", () => {
  const model = { maxOutputTokens: 8192 };
  const schema = { type: "object", properties: { path: { type: "string" } } };

  it("keeps only allowlisted top-level fields", () => {
    const out = sanitizeAnthropicRequest(
      {
        model: "claude-x",
        messages: [{ role: "user", content: "hi" }],
        system: "sys",
        max_tokens: 1000,
        temperature: 0.2,
        top_p: 0.9,
        top_k: 40,
        stop_sequences: ["END", 7 as unknown as string],
        stream: true,
        output_config: { effort: "high", format: null, task_budget: 5 },
        metadata: { user_id: "u" },
        mcp_servers: [{ type: "url", url: "https://mcp.example.com", name: "x" }],
        container: "c_1",
        context_management: { edits: [{ type: "compact_20260112" }] },
        service_tier: "auto",
        speed: "fast",
        inference_geo: "us",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
      model,
    );
    expect(out).toEqual({
      model: "claude-x",
      messages: [{ role: "user", content: "hi" }],
      system: "sys",
      max_tokens: 1000,
      temperature: 0.2,
      top_p: 0.9,
      top_k: 40,
      stop_sequences: ["END"],
      stream: true,
      output_config: { effort: "high", format: null },
    });
  });

  it("clamps max_tokens to the model and the thinking budget below it", () => {
    const base = { model: "m", messages: [] };
    expect(sanitizeAnthropicRequest({ ...base, max_tokens: 1_000_000 }, model).max_tokens).toBe(
      8192,
    );
    expect(sanitizeAnthropicRequest(base, model).max_tokens).toBe(8192);
    expect(sanitizeAnthropicRequest({ ...base, max_tokens: -5 }, model).max_tokens).toBe(8192);
    expect(sanitizeAnthropicRequest({ ...base, max_tokens: 100.7 }, model).max_tokens).toBe(100);
    const thinking = sanitizeAnthropicRequest(
      {
        ...base,
        max_tokens: 100_000,
        thinking: {
          type: "enabled",
          budget_tokens: 50_000,
          display: "summarized",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
          extra: 1,
        } as AnthropicRequest["thinking"],
      },
      model,
    ).thinking;
    expect(thinking).toEqual({
      type: "enabled",
      budget_tokens: 8191,
      display: "summarized",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    expect(
      sanitizeAnthropicRequest({ ...base, thinking: { type: "adaptive" } }, model).thinking,
    ).toEqual({ type: "adaptive" });
    expect(
      sanitizeAnthropicRequest({ ...base, thinking: { type: "turbo" } }, model).thinking,
    ).toBeUndefined();
  });

  it("keeps client tools only and drops a tool_choice naming a dropped tool", () => {
    const out = sanitizeAnthropicRequest(
      {
        model: "m",
        messages: [],
        tools: [
          {
            name: "read",
            description: "Read",
            input_schema: schema,
            cache_control: { type: "ephemeral", ttl: "1h" },
            strict: true,
          } as never,
          { type: "web_search_20250305", name: "web_search" },
          { type: "code_execution_20250825", name: "code_execution" },
        ],
        tool_choice: { type: "tool", name: "web_search" },
      },
      model,
    );
    expect(out.tools).toEqual([
      {
        name: "read",
        description: "Read",
        input_schema: schema,
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(out.tool_choice).toBeUndefined();
    const kept = sanitizeAnthropicRequest(
      {
        model: "m",
        messages: [],
        tools: [{ name: "read", input_schema: schema }],
        tool_choice: { type: "tool", name: "read", disable_parallel_tool_use: true },
      },
      model,
    );
    expect(kept.tool_choice).toEqual({
      type: "tool",
      name: "read",
      disable_parallel_tool_use: true,
    });
    // Without any client tool, a tool_choice would only make the upstream reject the request.
    const none = sanitizeAnthropicRequest(
      {
        model: "m",
        messages: [],
        tools: [{ type: "web_search_20250305", name: "web_search" }],
        tool_choice: { type: "auto" },
      },
      model,
    );
    expect(none.tools).toBeUndefined();
    expect(none.tool_choice).toBeUndefined();
  });

  it("drops server-side blocks and resets every cache_control to 5 minutes", () => {
    const out = sanitizeAnthropicRequest(
      {
        model: "m",
        system: [
          { type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } },
          { type: "image", source: { type: "url", url: "https://x" } },
        ],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "q", cache_control: { type: "ephemeral", ttl: "1h" } },
              { type: "container_upload", file_id: "f_1" },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "t", signature: "sig" },
              { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} },
              { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
              { type: "mcp_tool_use", id: "m1", name: "x", server_name: "s", input: {} },
              { type: "mcp_tool_result", tool_use_id: "m1", content: [] },
              { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a" } },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: [
                  { type: "text", text: "file", cache_control: { type: "ephemeral", ttl: "1h" } },
                ],
              },
            ],
          },
          // Emptied by filtering: dropped rather than sent empty.
          {
            role: "assistant",
            content: [{ type: "server_tool_use", id: "s2", name: "x", input: {} }],
          },
        ],
      },
      model,
    );
    expect(out.system).toEqual([
      { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
    ]);
    expect(out.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "q", cache_control: { type: "ephemeral" } }],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t", signature: "sig" },
          { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "text", text: "file", cache_control: { type: "ephemeral" } }],
          },
        ],
      },
    ]);
  });

  it("keeps the mid-conversation system messages Traces Code sends", () => {
    const out = sanitizeAnthropicRequest(
      {
        model: "m",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "system",
            output_config: { effort: "low", extra: true } as { effort: string },
            content: [
              { type: "text", text: "Effort changed." },
              {
                type: "tool_addition",
                tool: {
                  type: "tool_definition",
                  definition: { name: "grep", description: "Search", input_schema: schema },
                },
              },
              {
                type: "tool_addition",
                tool: {
                  type: "tool_definition",
                  definition: { type: "web_search_20250305", name: "web_search" },
                },
              },
              { type: "tool_removal", tool: { type: "tool_reference", name: "read" } },
            ],
          },
        ],
        tool_choice: { type: "tool", name: "grep" },
      },
      model,
    );
    expect(out.messages[1]).toEqual({
      role: "system",
      output_config: { effort: "low" },
      content: [
        { type: "text", text: "Effort changed." },
        {
          type: "tool_addition",
          tool: {
            type: "tool_definition",
            definition: { name: "grep", description: "Search", input_schema: schema },
          },
        },
        { type: "tool_removal", tool: { type: "tool_reference", name: "read" } },
      ],
    });
    expect(out.tool_choice).toEqual({ type: "tool", name: "grep" });
  });
});

describe("anthropic-beta allowlist", () => {
  it("keeps allowlisted values and reports the rest", () => {
    expect(
      filterAnthropicBeta(
        " interleaved-thinking-2025-05-14, fast-mode-2026-02-01,context-1m-2025-08-07,,interleaved-thinking-2025-05-14",
        ANTHROPIC_BETA_ALLOWLIST,
      ),
    ).toEqual({
      value: "interleaved-thinking-2025-05-14",
      dropped: ["fast-mode-2026-02-01", "context-1m-2025-08-07"],
    });
    expect(filterAnthropicBeta("mcp-client-2025-04-04", ANTHROPIC_BETA_ALLOWLIST)).toEqual({
      value: null,
      dropped: ["mcp-client-2025-04-04"],
    });
    expect(filterAnthropicBeta(null, ANTHROPIC_BETA_ALLOWLIST)).toEqual({
      value: null,
      dropped: [],
    });
  });

  it("allows every beta OpenCode's Anthropic protocol sends for Traces Code", () => {
    expect([...ANTHROPIC_BETA_ALLOWLIST].sort()).toEqual([
      "inline-tools-2026-09-15",
      "interleaved-thinking-2025-05-14",
      "mid-conversation-output-config-2026-07-01",
      "thinking-binding-controls-2026-08-01",
    ]);
  });
});

describe("usage anomalies", () => {
  it("flags server tools, a non-standard service tier and 1-hour cache writes", () => {
    const delta = (usage: unknown) => ({
      event: "message_delta",
      data: JSON.stringify({ type: "message_delta", usage }),
    });
    const o = new AnthropicUsageObserver();
    o.observe(
      delta({
        input_tokens: 1,
        output_tokens: 1,
        server_tool_use: { web_search_requests: 2 },
        service_tier: "priority",
        cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 },
      }),
    );
    expect(o.anomalies).toEqual(["server_tool_use", "service_tier:priority", "cache_write_1h"]);
    const clean = new AnthropicUsageObserver();
    clean.observe(
      delta({
        input_tokens: 1,
        output_tokens: 1,
        server_tool_use: { web_search_requests: 0 },
        service_tier: "standard",
        cache_creation: { ephemeral_1h_input_tokens: 0 },
      }),
    );
    expect(clean.anomalies).toEqual([]);
  });
});

describe("usage estimates", () => {
  const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  it("estimates input from text characters ÷ 4 plus a flat count per image", () => {
    const tool = { name: "read", input_schema: { type: "object" } };
    const req: AnthropicRequest = {
      model: "m",
      system: "s".repeat(40),
      tools: [tool],
      messages: [
        { role: "user", content: "u".repeat(80) },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "t".repeat(20), signature: "sig" },
            { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [
                { type: "text", text: "r".repeat(12) },
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: "A".repeat(9999) },
                },
              ],
            },
          ],
        },
      ],
    };
    const chars =
      40 + JSON.stringify(tool).length + 80 + 20 + 4 + JSON.stringify({ path: "a" }).length + 12;
    expect(estimateInputTokens(req)).toBe(Math.ceil(chars / 4) + IMAGE_TOKENS);
  });

  it("meters output as UTF-8 bytes ÷ 3 over text, thinking and tool input", () => {
    const m = new OutputMeter();
    m.observeDelta({ type: "text_delta", text: "abc" });
    m.observeDelta({ type: "thinking_delta", thinking: "é" }); // 2 bytes
    m.observeDelta({ type: "input_json_delta", partial_json: '{"a"' }); // 4 bytes
    m.observeDelta({ type: "signature_delta", signature: "ignored" });
    expect(m.tokens).toBe(3); // 9 bytes
  });

  it("bills reported usage for complete responses", () => {
    const reported = { ...zero, inputTokens: 5, outputTokens: 7 };
    expect(
      settleUsage({
        reported,
        ok: true,
        distrustZeroUsage: true,
        estimateInput: () => 999,
        meteredOutput: 99,
      }),
    ).toEqual({ tokens: reported, estimated: false });
    // Anthropic: a complete response is trusted even when it reports nothing.
    expect(
      settleUsage({
        reported: zero,
        ok: true,
        distrustZeroUsage: false,
        estimateInput: () => 9,
        meteredOutput: 9,
      }),
    ).toEqual({ tokens: zero, estimated: false });
  });

  it("raises incomplete usage to estimates, estimating input only when none was reported", () => {
    expect(
      settleUsage({
        reported: zero,
        ok: true,
        distrustZeroUsage: true,
        estimateInput: () => 40,
        meteredOutput: 6,
      }),
    ).toEqual({ tokens: { ...zero, inputTokens: 40, outputTokens: 6 }, estimated: true });
    // Reported input (mostly cached) stays as reported; output takes the larger count.
    const started = { inputTokens: 3, outputTokens: 1, cacheReadTokens: 9000, cacheWriteTokens: 0 };
    expect(
      settleUsage({
        reported: started,
        ok: false,
        distrustZeroUsage: false,
        estimateInput: () => 9999,
        meteredOutput: 50,
      }),
    ).toEqual({ tokens: { ...started, outputTokens: 50 }, estimated: true });
    const later = { ...started, outputTokens: 80 };
    expect(
      settleUsage({
        reported: later,
        ok: false,
        distrustZeroUsage: false,
        estimateInput: () => 9999,
        meteredOutput: 50,
      }),
    ).toEqual({ tokens: later, estimated: false });
  });
});

describe("upstream error messages", () => {
  const route = { modelId: "claude-x", upstreamModel: "anthropic/claude-up.v2" };
  const provider = { baseUrl: "https://llm.internal-gw.example:8443/v1" };

  it("swaps the upstream model for the public id and strips hosts, URLs and ids", () => {
    expect(
      sanitizeUpstreamMessage(
        "Anthropic/Claude-Up.V2 rejected: llm.internal-gw.example:8443 said no (10.0.3.7:443, trace 3f2b8c1e-9a4d-4b7e-8c21-0d9e6f5a4b3c, x-request-id=abc123def456)",
        route,
        provider,
      ),
    ).toBe("claude-x rejected: [host] said no ([host], trace [id], x-request-id=[id])");
  });

  it("keeps request paths the agent needs and caps the length", () => {
    expect(
      sanitizeUpstreamMessage("messages.1.content.0.text: field required", route, provider),
    ).toBe("messages.1.content.0.text: field required");
    const long = sanitizeUpstreamMessage("x".repeat(2000), route, provider);
    expect(long).toHaveLength(500);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("403 and 404 bodies (G15)", () => {
  const e = (type: string | null, message: string | null, code: string | null = null) => ({
    type,
    code,
    message,
  });

  it("treats a 403 as a key problem only for authentication or permission errors", () => {
    expect(isAuthError(e("authentication_error", "invalid x-api-key"))).toBe(true);
    expect(isAuthError(e("permission_error", "no access"))).toBe(true);
    expect(isAuthError(e("invalid_request_error", "Incorrect API key", "invalid_api_key"))).toBe(
      true,
    );
    expect(isAuthError(e("invalid_request_error", "blocked by moderation"))).toBe(false);
    expect(isAuthError(e(null, null))).toBe(false);
    expect(isAuthError(null)).toBe(false);
  });

  it("benches a route on 404 only when the body says the model is unknown", () => {
    expect(isUnknownModel(e("not_found_error", "model: claude-up-2"))).toBe(true);
    expect(
      isUnknownModel(e("invalid_request_error", "The model `x` does not exist", "model_not_found")),
    ).toBe(true);
    expect(isUnknownModel(e(null, "Unknown model requested"))).toBe(true);
    expect(isUnknownModel(e(null, "The requested model is not available"))).toBe(true);
    expect(isUnknownModel(e("not_found_error", "File file_011 not found"))).toBe(false);
    expect(isUnknownModel(e(null, "Not Found"))).toBe(false);
    expect(isUnknownModel(null)).toBe(false);
    // Naming the model isn't enough: the request may be what's missing.
    expect(isUnknownModel(e("not_found_error", "No batch for claude-up with id b_1"))).toBe(false);
    expect(isUnknownModel(e(null, "claude-up: file file_011 does not exist"))).toBe(false);
  });
});

describe("upstream details in streams (G18)", () => {
  const route = { modelId: "claude-x", upstreamModel: "claude-up" };
  const provider = { baseUrl: "https://api.anth.test/v1" };
  const identity = {
    model: "claude-x",
    scrub: (m: string) => sanitizeUpstreamMessage(m, route, provider),
  };
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const run = (t: StreamTransform, text: string) =>
    [...t.chunk(enc.encode(text)), ...t.end()].map((b) => dec.decode(b)).join("");

  it("scrubs an OpenAI-compatible mid-stream error", () => {
    const out = run(
      chatTransform({ messageId: "msg_1", ...identity }),
      `data: ${JSON.stringify({ error: { message: "claude-up overloaded at api.anth.test, request_id: req_0123456789" } })}\n\n`,
    );
    expect(out).toContain('"message":"claude-x overloaded at [host], request_id: [id]"');
    expect(out).not.toContain("claude-up");
  });

  it("names the public model in an Anthropic message_start and scrubs error events", () => {
    const start = `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: { id: "msg_1", model: "claude-up", content: [], usage: { input_tokens: 3 } },
    })}\n\n`;
    const delta = `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"claude-up"}}\n\n`;
    const error = `event: error\ndata: ${JSON.stringify({
      type: "error",
      error: { type: "overloaded_error", message: "claude-up is overloaded (req_0123456789)" },
    })}\n\n`;
    const t = passthroughTransform(identity);
    const out = run(t, `${start}: keepalive\n\n${delta}${error}`);
    expect(out).toBe(
      [
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: { id: "msg_1", model: "claude-x", content: [], usage: { input_tokens: 3 } },
        })}\n\n`,
        // Model output is never rewritten, only upstream metadata.
        delta,
        `event: error\ndata: ${JSON.stringify({
          type: "error",
          error: { type: "overloaded_error", message: "claude-x is overloaded ([id])" },
        })}\n\n`,
      ].join(""),
    );
    expect(t.tokens.inputTokens).toBe(3);
    expect(t.completed).toBe(false);
  });

  it("re-frames multi-line and unparseable events without changing their data", () => {
    const out = run(
      passthroughTransform(identity),
      "event: x\ndata: a\ndata: b\n\ndata: {oops\n\n",
    );
    expect(out).toBe(
      'event: x\ndata: a\ndata: b\n\ndata: {oops\n\nevent: error\ndata: {"type":"error","error":{"type":"api_error","message":"Upstream stream ended early"}}\n\n',
    );
  });
});
