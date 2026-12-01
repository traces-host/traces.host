import { describe, expect, it } from "vitest";
import type { AnthropicEvent } from "../src/sse.js";
import { AnthropicUsageObserver } from "../src/translate/anthropic-usage.js";
import {
  chatEffort,
  reasoningEffort,
  toAnthropicUpstreamBody,
  toChatRequest,
} from "../src/translate/request.js";
import {
  ChatStreamTranslator,
  chatCompletionToAnthropic,
  chatUsageToTokens,
  mapFinishReason,
} from "../src/translate/response.js";
import type { AnthropicRequest, ChatChunk } from "../src/translate/types.js";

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

describe("non-streaming Chat → Anthropic", () => {
  it("translates a completion (golden)", () => {
    const out = chatCompletionToAnthropic(
      {
        id: "chatcmpl-9",
        choices: [
          {
            message: {
              role: "assistant",
              content: "Let me check.",
              reasoning_content: "Need the file.",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "read", arguments: '{"path":"a"}' },
                },
                {
                  id: "call_2",
                  type: "function",
                  function: { name: "read", arguments: "not json" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: {
          prompt_tokens: 40,
          completion_tokens: 9,
          prompt_tokens_details: { cached_tokens: 8 },
        },
      },
      { messageId: "msg_x", model: "public" },
    );
    expect(out).toEqual({
      tokens: { inputTokens: 32, outputTokens: 9, cacheReadTokens: 8, cacheWriteTokens: 0 },
      body: {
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
      },
    });
  });
});
