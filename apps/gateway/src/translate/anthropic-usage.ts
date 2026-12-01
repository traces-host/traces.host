/**
 * Usage accounting for Anthropic passthrough: the bytes go to the client untouched while this
 * watches the same events. `message_start` carries input and cache counts; `message_delta`
 * carries the cumulative output count (and, on newer API versions, final input counts too).
 */
import type { TokenCounts } from "@traces-host/core-server";
import type { SseEvent } from "../sse.js";
import { ZERO_TOKENS } from "./response.js";

interface RawUsage {
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

export class AnthropicUsageObserver {
  #tokens: TokenCounts = { ...ZERO_TOKENS };
  #stopped = false;
  #errored = false;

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

  /** Feeds one SSE event of the upstream stream. Malformed events are ignored. */
  observe(ev: SseEvent): void {
    if (ev.event === "ping") return;
    let data: { type?: unknown; message?: { usage?: RawUsage }; usage?: RawUsage };
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    const type = typeof data?.type === "string" ? data.type : ev.event;
    if (type === "message_start") this.#apply(data.message?.usage);
    else if (type === "message_delta") this.#apply(data.usage);
    else if (type === "message_stop") this.#stopped = true;
    else if (type === "error") this.#errored = true;
  }

  /** Usage from a non-streaming `message` body. */
  observeMessage(body: unknown): void {
    if (body && typeof body === "object") {
      const b = body as { type?: unknown; usage?: RawUsage };
      this.#apply(b.usage);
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
}
