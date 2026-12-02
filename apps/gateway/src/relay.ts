/**
 * Moves an upstream body to the client while a transform watches (Anthropic passthrough) or
 * rewrites (Chat → Anthropic) it. Pull-based, so a slow client applies backpressure upstream
 * instead of the gateway buffering the stream.
 */
import type { TokenCounts } from "@traces-host/core-server";
import { type AnthropicEvent, encodeEvents, SseParser } from "./sse.js";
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

/** Anthropic upstream: bytes pass through unchanged; usage is read from a parsed copy. */
export function passthroughTransform(): StreamTransform {
  const parser = new SseParser();
  const usage = new AnthropicUsageObserver();
  let failed = false;
  return {
    chunk(bytes) {
      for (const ev of parser.push(bytes)) usage.observe(ev);
      return [bytes];
    },
    end() {
      for (const ev of parser.end()) usage.observe(ev);
      if (usage.completed || usage.errored) return [];
      failed = true;
      return errorEvent("Upstream stream ended early");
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
export function chatTransform(opts: { messageId: string; model: string }): StreamTransform {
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

/** Reads a whole (non-streaming) upstream body with the same idle timeout. */
export async function readAll(
  upstream: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = upstream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const r = await readWithIdle(reader, idleTimeoutMs);
      if (r.done) break;
      size += r.value.byteLength;
      if (size > maxBytes) throw new Error("upstream response too large");
      chunks.push(r.value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
  return Buffer.concat(chunks);
}
