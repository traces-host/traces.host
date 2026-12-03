/**
 * Moves an upstream body to the client while a transform watches (Anthropic passthrough) or
 * rewrites (Chat → Anthropic) it. Pull-based, so a slow client applies backpressure upstream
 * instead of the gateway buffering the stream.
 */
import type { TokenCounts } from "@traces-host/core-server";
import { type AnthropicEvent, encodeEvents, type SseEvent, SseParser } from "./sse.js";
import { AnthropicUsageObserver } from "./translate/anthropic-usage.js";
import { OutputMeter } from "./translate/estimate.js";
import { ChatStreamTranslator } from "./translate/response.js";
import type { ChatChunk } from "./translate/types.js";

type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

/** Outcome recorded in `inference_usage.status`. */
export type UsageStatus = "ok" | "error" | "aborted";

export interface StreamTransform {
  /** Bytes to send downstream for one upstream chunk. */
  chunk(bytes: Uint8Array): Uint8Array[];
  /** The upstream body ended. */
  end(): Uint8Array[];
  /** The upstream failed mid-stream; returns a final Anthropic `error` event. */
  fail(message: string): Uint8Array[];
  /** Usage the upstream reported so far. */
  readonly tokens: TokenCounts;
  /** Output tokens estimated from the content relayed so far (`OutputMeter`). */
  readonly meteredTokens: number;
  /** The response finished normally (Anthropic `message_stop` / Chat `finish_reason`). */
  readonly completed: boolean;
  /** Unpriced billed features the upstream reported (see `AnthropicUsageObserver.anomalies`). */
  readonly anomalies: readonly string[];
}

function errorEvent(message: string): Uint8Array[] {
  return encodeEvents([
    { event: "error", data: { type: "error", error: { type: "api_error", message } } },
  ]);
}

export interface UpstreamIdentity {
  /** The public model id the agent asked for. */
  model: string;
  /** Scrubs an upstream error message (`sanitizeUpstreamMessage` for the route). */
  scrub: (message: string) => string;
}

const encoder = new TextEncoder();

function encodeSse(ev: SseEvent, data: string): string {
  const lines = data.split("\n").map((l) => `data: ${l}\n`);
  return `${ev.event === null ? "" : `event: ${ev.event}\n`}${lines.join("")}\n`;
}

/**
 * One upstream event as sent to the agent: unchanged, except that `message_start` names the
 * public model instead of the upstream one and an `error` message is scrubbed
 * (PRODUCTION_READINESS_PLAN.md G18). Events that don't parse pass through as they came.
 */
function rewriteAnthropicEvent(ev: SseEvent, id: UpstreamIdentity): string {
  let data: Record<string, unknown> | null = null;
  if (ev.event === "message_start" || ev.event === "error") {
    try {
      const parsed = JSON.parse(ev.data);
      data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      data = null;
    }
  }
  const message = data?.message;
  if (data && message && typeof message === "object" && "model" in message) {
    return encodeSse(ev, JSON.stringify({ ...data, message: { ...message, model: id.model } }));
  }
  const error = data?.error as { message?: unknown } | undefined;
  if (data && error && typeof error === "object" && typeof error.message === "string") {
    return encodeSse(
      ev,
      JSON.stringify({ ...data, error: { ...error, message: id.scrub(error.message) } }),
    );
  }
  return encodeSse(ev, ev.data);
}

/**
 * Anthropic upstream: events pass through (re-framed one by one) while usage is read from them;
 * the upstream model id and error messages are rewritten (`rewriteAnthropicEvent`).
 */
export function passthroughTransform(id: UpstreamIdentity): StreamTransform {
  const parser = new SseParser();
  const usage = new AnthropicUsageObserver();
  let failed = false;
  const forward = (events: SseEvent[]): Uint8Array[] => {
    if (events.length === 0) return [];
    for (const ev of events) usage.observe(ev);
    return [encoder.encode(events.map((ev) => rewriteAnthropicEvent(ev, id)).join(""))];
  };
  return {
    chunk(bytes) {
      return forward(parser.push(bytes));
    },
    end() {
      const out = forward(parser.end());
      if (usage.completed || usage.errored) return out;
      failed = true;
      return [...out, ...errorEvent("Upstream stream ended early")];
    },
    fail(message) {
      failed = true;
      return errorEvent(message);
    },
    get tokens() {
      return usage.tokens;
    },
    get meteredTokens() {
      return usage.meteredTokens;
    },
    get completed() {
      return usage.completed && !failed;
    },
    get anomalies() {
      return usage.anomalies;
    },
  };
}

/** Chat Completions upstream: SSE chunks are translated into Anthropic events. */
export function chatTransform(opts: { messageId: string } & UpstreamIdentity): StreamTransform {
  const parser = new SseParser();
  const tr = new ChatStreamTranslator(opts);
  const meter = new OutputMeter();
  let done = false;
  const encode = (events: AnthropicEvent[]) => {
    for (const e of events) if (e.event === "content_block_delta") meter.observeDelta(e.data.delta);
    return encodeEvents(events);
  };
  const handle = (events: ReturnType<SseParser["push"]>) => {
    const out: AnthropicEvent[] = [];
    for (const ev of events) {
      if (done) break;
      const data = ev.data.trim();
      if (data === "[DONE]") {
        done = true;
        out.push(...tr.finish());
        continue;
      }
      let chunk: ChatChunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      out.push(...tr.push(chunk));
      if (tr.errored) {
        done = true;
        out.push(...tr.finish());
      }
    }
    return out;
  };
  return {
    chunk(bytes) {
      return encode(handle(parser.push(bytes)));
    },
    end() {
      const out = handle(parser.end());
      if (!done) {
        done = true;
        out.push(...tr.finish());
      }
      return encode(out);
    },
    fail(message) {
      done = true;
      return encode(tr.fail(message));
    },
    get tokens() {
      return tr.tokens;
    },
    get meteredTokens() {
      return meter.tokens;
    },
    get completed() {
      return tr.completed;
    },
    anomalies: [],
  };
}

class IdleTimeout extends Error {}

/** Reads one chunk, failing with `IdleTimeout` after `ms` of silence. */
export async function readWithIdle(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<ReadResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new IdleTimeout("upstream idle timeout")), ms);
  });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    clearTimeout(timer);
  }
}

export function isIdleTimeout(err: unknown): boolean {
  return err instanceof IdleTimeout;
}

export interface RelayOptions {
  upstream: ReadableStream<Uint8Array>;
  transform: StreamTransform;
  /** Aborts the upstream request. */
  abort: AbortController;
  clientSignal: AbortSignal;
  idleTimeoutMs: number;
  /** Called exactly once when the exchange is over, however it ended. */
  onDone: (status: UsageStatus) => void;
}

export function relay(o: RelayOptions): ReadableStream<Uint8Array> {
  const reader = o.upstream.getReader();
  let finished = false;
  const finish = (status: UsageStatus) => {
    if (finished) return;
    finished = true;
    o.onDone(status);
  };
  const stopUpstream = () => {
    o.abort.abort();
    reader.cancel().catch(() => {});
  };

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const send = (parts: Uint8Array[]) => {
          for (const p of parts) controller.enqueue(p);
        };
        try {
          for (;;) {
            let r: ReadResult;
            try {
              r = await readWithIdle(reader, o.idleTimeoutMs);
            } catch (err) {
              if (finished) return;
              if (o.clientSignal.aborted) {
                finish("aborted");
                controller.close();
                return;
              }
              const idle = isIdleTimeout(err);
              stopUpstream();
              send(o.transform.fail(idle ? "Upstream timed out" : "Upstream connection failed"));
              controller.close();
              finish("error");
              return;
            }
            if (r.done) {
              send(o.transform.end());
              controller.close();
              finish(o.transform.completed ? "ok" : "error");
              return;
            }
            const out = o.transform.chunk(r.value);
            if (out.length > 0) {
              send(out);
              return;
            }
          }
        } catch {
          // The client cancelled while we were enqueueing; `cancel` below records the outcome.
          stopUpstream();
          finish("aborted");
        }
      },
      cancel() {
        // The client went away mid-stream (the node adapter cancels the body on disconnect).
        finish("aborted");
        stopUpstream();
      },
    },
    { highWaterMark: 0 },
  );
}
