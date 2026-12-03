/**
 * Folds an Anthropic Messages event stream into the `message` body the non-streaming API returns
 * (docs/plans/PRODUCTION_READINESS_PLAN.md G14). The gateway always streams from the upstream, so
 * a client `stream:false` request is served by running the same stream transforms (which meter
 * and bill like any stream) and assembling their output here. Follows the Anthropic SDK's
 * accumulation: `message_start` gives the message, `content_block_*` build each block,
 * `message_delta` sets the stop reason and the final usage.
 */
import type { SseEvent } from "../sse.js";

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Tool input must be a JSON object; anything else (or nothing) becomes `{}`. */
function parseInput(raw: string): Json {
  try {
    const v = JSON.parse(raw);
    return isObject(v) ? v : {};
  } catch {
    return {};
  }
}

export interface AssembledError {
  type: string;
  message: string;
}

export class MessageAssembler {
  #message: Json | null = null;
  #content: Array<Json | undefined> = [];
  /** `input_json_delta` fragments per block index, parsed when the block stops. */
  #json = new Map<number, string>();
  #stopped = false;
  #error: AssembledError | null = null;

  /** The stream reached `message_stop` after a `message_start`, with no `error` event. */
  get completed(): boolean {
    return this.#message !== null && this.#stopped && this.#error === null;
  }

  /** The stream's `error` event, if it had one. */
  get error(): AssembledError | null {
    return this.#error;
  }

  /** Feeds one SSE event. Malformed and unknown events are ignored. */
  observe(ev: SseEvent): void {
    if (ev.event === "ping") return;
    let data: unknown;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!isObject(data)) return;
    const type = typeof data.type === "string" ? data.type : ev.event;
    switch (type) {
      case "message_start":
        if (isObject(data.message)) this.#start(data.message);
        return;
      case "content_block_start":
        if (typeof data.index === "number" && isObject(data.content_block)) {
          this.#content[data.index] = { ...data.content_block };
        }
        return;
      case "content_block_delta":
        if (typeof data.index === "number" && isObject(data.delta)) {
          this.#delta(data.index, data.delta);
        }
        return;
      case "content_block_stop":
        if (typeof data.index === "number") this.#finishJson(data.index);
        return;
      case "message_delta":
        this.#messageDelta(data);
        return;
      case "message_stop":
        this.#stopped = true;
        return;
      case "error": {
        const e = isObject(data.error) ? data.error : {};
        this.#error = {
          type: typeof e.type === "string" ? e.type : "api_error",
          message: typeof e.message === "string" ? e.message : "",
        };
        return;
      }
      default:
        return;
    }
  }

  /** The assembled `message` body; null before `message_start`. */
  body(): Json | null {
    if (!this.#message) return null;
    for (const index of [...this.#json.keys()]) this.#finishJson(index);
    return { ...this.#message, content: this.#content.filter((b) => b !== undefined) };
  }

  #start(message: Json): void {
    this.#message = { ...message };
    if (isObject(message.usage)) this.#message.usage = { ...message.usage };
    this.#content = Array.isArray(message.content)
      ? message.content.filter(isObject).map((b) => ({ ...b }))
      : [];
  }

  #delta(index: number, delta: Json): void {
    const block = this.#content[index];
    if (!block) return;
    switch (delta.type) {
      case "text_delta":
        if (typeof delta.text === "string") block.text = `${str(block.text)}${delta.text}`;
        return;
      case "thinking_delta":
        if (typeof delta.thinking === "string") {
          block.thinking = `${str(block.thinking)}${delta.thinking}`;
        }
        return;
      case "signature_delta":
        if (typeof delta.signature === "string") block.signature = delta.signature;
        return;
      case "input_json_delta":
        if (typeof delta.partial_json === "string") {
          this.#json.set(index, (this.#json.get(index) ?? "") + delta.partial_json);
        }
        return;
      case "citations_delta":
        if (delta.citation !== undefined) {
          block.citations = [
            ...(Array.isArray(block.citations) ? block.citations : []),
            delta.citation,
          ];
        }
        return;
      default:
        return;
    }
  }

  #finishJson(index: number): void {
    const raw = this.#json.get(index);
    if (raw === undefined) return;
    this.#json.delete(index);
    const block = this.#content[index];
    // No fragments at all keeps the `input` the block started with (`{}`).
    if (block && raw.length > 0) block.input = parseInput(raw);
  }

  #messageDelta(data: Json): void {
    if (!this.#message) return;
    if (isObject(data.delta)) Object.assign(this.#message, data.delta);
    if (isObject(data.usage)) {
      const usage = isObject(this.#message.usage) ? this.#message.usage : {};
      // Cumulative counts: a field present in the delta replaces the one from message_start.
      for (const [k, v] of Object.entries(data.usage))
        if (v !== null && v !== undefined) usage[k] = v;
      this.#message.usage = usage;
    }
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
