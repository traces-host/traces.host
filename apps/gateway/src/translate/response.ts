/**
 * Response-side translation (docs/plans/AGENT_PLAN.md §4.4): streamed Chat Completions chunks
 * become Anthropic Messages events; a non-streaming reply is assembled from those events
 * (`assemble.ts`). Pure and deterministic given the message id, so the golden tests pin the
 * exact output.
 */
import type { TokenCounts } from "@traces-host/core-server";
import type { AnthropicEvent } from "../sse.js";
import { SIGNATURE_REASONING, SIGNATURE_REASONING_CONTENT } from "./request.js";
import type {
  AnthropicStopReason,
  AnthropicUsage,
  ChatChunk,
  ChatToolCallDelta,
  ChatUsage,
} from "./types.js";

export const ZERO_TOKENS: TokenCounts = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

/**
 * Chat usage → token counts. `prompt_tokens` includes cached tokens, which Anthropic (and our
 * pricing) count separately: input = prompt − cached, cache read = cached, cache write = 0.
 */
export function chatUsageToTokens(u: ChatUsage | null | undefined): TokenCounts {
  if (!u) return { ...ZERO_TOKENS };
  const prompt = nonNegative(u.prompt_tokens);
  const cached = Math.min(
    prompt,
    nonNegative(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens),
  );
  return {
    inputTokens: prompt - cached,
    outputTokens: nonNegative(u.completion_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

export function tokensToAnthropicUsage(t: TokenCounts): AnthropicUsage {
  return {
    input_tokens: t.inputTokens,
    output_tokens: t.outputTokens,
    cache_read_input_tokens: t.cacheReadTokens,
    cache_creation_input_tokens: t.cacheWriteTokens,
  };
}

export function mapFinishReason(reason: string | null | undefined): AnthropicStopReason {
  switch (reason) {
    case "length":
      return "max_tokens";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

function nonNegative(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

type OpenBlock =
  | { kind: "text"; index: number }
  | { kind: "thinking"; index: number; signature: string }
  | { kind: "tool"; index: number; toolIndex: number };

/**
 * Turns a stream of `chat.completion.chunk` objects into Anthropic SSE events.
 *
 * Anthropic streams one content block at a time, so a block is closed when a different kind of
 * content (or a different tool call) starts. Tool calls are assumed to arrive one after another,
 * as OpenAI streams them; argument fragments for a tool call whose block was already closed
 * cannot be attached and are dropped.
 *
 * `message_delta` and `message_stop` are only sent from `finish()`, because with
 * `stream_options.include_usage` the usage chunk arrives after the one carrying `finish_reason`.
 */
export class ChatStreamTranslator {
  readonly #messageId: string;
  readonly #model: string;
  readonly #scrub: (message: string) => string;
  #started = false;
  #finished = false;
  #nextIndex = 0;
  #open: OpenBlock | null = null;
  #closedTools = new Set<number>();
  #toolCount = 0;
  #finishReason: string | null = null;
  #sawFinish = false;
  #tokens: TokenCounts = { ...ZERO_TOKENS };
  /** The largest raw usage counts seen so far (see `#addUsage`). */
  #usage = { prompt: 0, completion: 0, cached: 0 };
  #error: string | null = null;

  /**
   * `scrub` cleans an upstream error message before it reaches the agent (the route's
   * `sanitizeUpstreamMessage`; PRODUCTION_READINESS_PLAN.md G18).
   */
  constructor(opts: { messageId: string; model: string; scrub?: (message: string) => string }) {
    this.#messageId = opts.messageId;
    this.#model = opts.model;
    this.#scrub = opts.scrub ?? ((m) => m);
  }

  /** Usage reported so far (zero until the upstream's usage chunk). */
  get tokens(): TokenCounts {
    return this.#tokens;
  }

  /** True once the upstream said why it stopped (a complete response). */
  get completed(): boolean {
    return this.#sawFinish && this.#error === null;
  }

  get errored(): boolean {
    return this.#error !== null;
  }

  /**
   * Usage counts are cumulative, so each raw field keeps the largest value seen: a later chunk
   * that reports zeros (some proxies repeat an empty usage object) can't erase real usage. The
   * maxima are taken before the cached split, so one chunk's split can't be counted twice.
   */
  #addUsage(u: ChatUsage): void {
    const cached = nonNegative(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens);
    this.#usage = {
      prompt: Math.max(this.#usage.prompt, nonNegative(u.prompt_tokens)),
      completion: Math.max(this.#usage.completion, nonNegative(u.completion_tokens)),
      cached: Math.max(this.#usage.cached, cached),
    };
    this.#tokens = chatUsageToTokens({
      prompt_tokens: this.#usage.prompt,
      completion_tokens: this.#usage.completion,
      prompt_tokens_details: { cached_tokens: this.#usage.cached },
    });
  }

  push(chunk: ChatChunk): AnthropicEvent[] {
    if (this.#finished) return [];
    const out: AnthropicEvent[] = [];
    this.#start(out);
    if (chunk.error) {
      this.#error = this.#scrub(chunk.error.message || "Upstream error");
      return out;
    }
    if (chunk.usage) this.#addUsage(chunk.usage);
    const choice = chunk.choices?.[0];
    if (!choice) return out;
    const d = choice.delta;
    if (d) {
      const reasoningContent = nonEmpty(d.reasoning_content);
      const reasoning = reasoningContent ?? nonEmpty(d.reasoning);
      if (reasoning !== null) {
        const signature =
          reasoningContent !== null ? SIGNATURE_REASONING_CONTENT : SIGNATURE_REASONING;
        if (this.#open?.kind !== "thinking") {
          this.#close(out);
          this.#open = { kind: "thinking", index: this.#nextIndex++, signature };
          out.push(blockStart(this.#open.index, { type: "thinking", thinking: "", signature: "" }));
        }
        out.push(delta(this.#open.index, { type: "thinking_delta", thinking: reasoning }));
      }
      const text = nonEmpty(d.content);
      if (text !== null) {
        if (this.#open?.kind !== "text") {
          this.#close(out);
          this.#open = { kind: "text", index: this.#nextIndex++ };
          out.push(blockStart(this.#open.index, { type: "text", text: "" }));
        }
        out.push(delta(this.#open.index, { type: "text_delta", text }));
      }
      for (const tc of d.tool_calls ?? []) this.#toolDelta(tc, out);
    }
    if (choice.finish_reason) {
      this.#finishReason = choice.finish_reason;
      this.#sawFinish = true;
      this.#close(out);
    }
    return out;
  }

  /**
   * Upstream stream ended (`[DONE]` or EOF). Closes the message, or emits an Anthropic `error`
   * event when the upstream reported one or never said why it stopped.
   */
  finish(): AnthropicEvent[] {
    if (this.#finished) return [];
    const out: AnthropicEvent[] = [];
    this.#start(out);
    if (this.#error === null && !this.#sawFinish) this.#error = "Upstream stream ended early";
    if (this.#error !== null) return [...out, ...this.fail(this.#error)];
    this.#finished = true;
    this.#close(out);
    let stop = mapFinishReason(this.#finishReason);
    // Some upstreams say "stop" even when the turn ends in tool calls; the agent needs tool_use.
    if (stop === "end_turn" && this.#toolCount > 0) stop = "tool_use";
    out.push({
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: stop, stop_sequence: null },
        usage: tokensToAnthropicUsage(this.#tokens),
      },
    });
    out.push({ event: "message_stop", data: { type: "message_stop" } });
    return out;
  }

  /** Terminates the stream with an Anthropic `error` event (no further events follow). */
  fail(message: string, type = "api_error"): AnthropicEvent[] {
    if (this.#finished) return [];
    this.#finished = true;
    this.#error ??= message;
    return [{ event: "error", data: { type: "error", error: { type, message } } }];
  }

  #start(out: AnthropicEvent[]): void {
    if (this.#started) return;
    this.#started = true;
    out.push({
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: this.#messageId,
          type: "message",
          role: "assistant",
          model: this.#model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          // Chat upstreams report usage only at the end; the real numbers are in message_delta.
          usage: tokensToAnthropicUsage(ZERO_TOKENS),
        },
      },
    });
  }

  #toolDelta(tc: ChatToolCallDelta, out: AnthropicEvent[]): void {
    const toolIndex = typeof tc.index === "number" ? tc.index : 0;
    const args = tc.function?.arguments ?? "";
    if (this.#open?.kind === "tool" && this.#open.toolIndex === toolIndex) {
      if (args) out.push(delta(this.#open.index, { type: "input_json_delta", partial_json: args }));
      return;
    }
    if (this.#closedTools.has(toolIndex)) return;
    this.#close(out);
    this.#toolCount++;
    this.#open = { kind: "tool", index: this.#nextIndex++, toolIndex };
    out.push(
      blockStart(this.#open.index, {
        type: "tool_use",
        id: tc.id || `toolu_tc_${this.#messageId}_${toolIndex}`,
        name: tc.function?.name ?? "",
        input: {},
      }),
    );
    if (args) out.push(delta(this.#open.index, { type: "input_json_delta", partial_json: args }));
  }

  #close(out: AnthropicEvent[]): void {
    const b = this.#open;
    if (!b) return;
    if (b.kind === "thinking") {
      out.push(delta(b.index, { type: "signature_delta", signature: b.signature }));
    }
    if (b.kind === "tool") this.#closedTools.add(b.toolIndex);
    out.push({ event: "content_block_stop", data: { type: "content_block_stop", index: b.index } });
    this.#open = null;
  }
}

function nonEmpty(v: string | null | undefined): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function blockStart(index: number, block: Record<string, unknown>): AnthropicEvent {
  return {
    event: "content_block_start",
    data: { type: "content_block_start", index, content_block: block },
  };
}

function delta(index: number, d: Record<string, unknown>): AnthropicEvent {
  return { event: "content_block_delta", data: { type: "content_block_delta", index, delta: d } };
}
