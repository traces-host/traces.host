/**
 * Usage accounting for Anthropic passthrough: the bytes go to the client untouched while this
 * watches the same events. `message_start` carries input and cache counts; `message_delta`
 * carries the cumulative output count (and, on newer API versions, final input counts too).
 */
import type { TokenCounts } from "@traces-host/core-server";
import type { SseEvent } from "../sse.js";
import { OutputMeter } from "./estimate.js";
import { ZERO_TOKENS } from "./response.js";

interface RawUsage {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_creation?: { ephemeral_1h_input_tokens?: unknown } | null;
  server_tool_use?: Record<string, unknown> | null;
  service_tier?: unknown;
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

export class AnthropicUsageObserver {
  #tokens: TokenCounts = { ...ZERO_TOKENS };
  #stopped = false;
  #errored = false;
  #anomalies = new Set<string>();
  #meter = new OutputMeter();

  get tokens(): TokenCounts {
    return this.#tokens;
  }

  /** The stream reached `message_stop` without an `error` event. */
  get completed(): boolean {
    return this.#stopped && !this.#errored;
  }

  get errored(): boolean {
    return this.#errored;
  }

  /** Output tokens estimated from the content seen so far (for when usage never arrives). */
  get meteredTokens(): number {
    return this.#meter.tokens;
  }

  /**
   * Billed features the request sanitizer should have made impossible (server tool calls, a
   * non-standard service tier, 1-hour cache writes). Logged as a warning by the gateway; they are
   * not priced, so seeing one means the sanitizer has a hole (BETA_READINESS_PLAN.md G1).
   */
  get anomalies(): string[] {
    return [...this.#anomalies];
  }

  /** Feeds one SSE event of the upstream stream. Malformed events are ignored. */
  observe(ev: SseEvent): void {
    if (ev.event === "ping") return;
    let data: {
      type?: unknown;
      message?: { usage?: RawUsage };
      usage?: RawUsage;
      delta?: unknown;
    };
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    const type = typeof data?.type === "string" ? data.type : ev.event;
    if (type === "message_start") this.#apply(data.message?.usage);
    else if (type === "content_block_delta") this.#meter.observeDelta(data.delta);
    else if (type === "message_delta") this.#apply(data.usage);
    else if (type === "message_stop") this.#stopped = true;
    else if (type === "error") this.#errored = true;
  }

  /** Usage from a non-streaming `message` body. */
  observeMessage(body: unknown): void {
    if (body && typeof body === "object") {
      const b = body as { type?: unknown; usage?: RawUsage; content?: unknown };
      this.#apply(b.usage);
      this.#meter.observeContent(b.content);
      if (b.type === "message") this.#stopped = true;
      if (b.type === "error") this.#errored = true;
    }
  }

  /**
   * Anthropic reports cumulative counts, so the largest value seen wins. That also keeps a proxy
   * that zero-fills `message_delta.usage.input_tokens` from erasing the count from the start.
   */
  #apply(u: RawUsage | undefined): void {
    if (!u || typeof u !== "object") return;
    this.#inspect(u);
    const t = { ...this.#tokens };
    const input = count(u.input_tokens);
    const output = count(u.output_tokens);
    const read = count(u.cache_read_input_tokens);
    const write = count(u.cache_creation_input_tokens);
    if (input !== null) t.inputTokens = Math.max(t.inputTokens, input);
    if (output !== null) t.outputTokens = Math.max(t.outputTokens, output);
    if (read !== null) t.cacheReadTokens = Math.max(t.cacheReadTokens, read);
    if (write !== null) t.cacheWriteTokens = Math.max(t.cacheWriteTokens, write);
    this.#tokens = t;
  }

  #inspect(u: RawUsage): void {
    const tools = u.server_tool_use;
    if (
      tools &&
      typeof tools === "object" &&
      Object.values(tools).some((n) => (count(n) ?? 0) > 0)
    ) {
      this.#anomalies.add("server_tool_use");
    }
    if (typeof u.service_tier === "string" && u.service_tier !== "standard") {
      this.#anomalies.add(`service_tier:${u.service_tier.slice(0, 32)}`);
    }
    if ((count(u.cache_creation?.ephemeral_1h_input_tokens) ?? 0) > 0) {
      this.#anomalies.add("cache_write_1h");
    }
  }
}
