/**
 * Token estimates for requests whose usage the upstream never reported in full
 * (docs/plans/BETA_READINESS_PLAN.md G2, G11): a stream cut off before its usage event, an
 * upstream that failed mid-stream, or an OpenAI-compatible upstream that ignores
 * `stream_options.include_usage`. Rough on purpose; they only ever raise a reported count.
 */
import type { TokenCounts } from "@traces-host/core-server";
import type { AnthropicBlock, AnthropicRequest } from "./types.js";

/** Characters per input token. */
const CHARS_PER_TOKEN = 4;
/** UTF-8 bytes per output token. */
const BYTES_PER_TOKEN = 3;
/** Tokens counted for each image (and binary document), whatever its size. */
export const IMAGE_TOKENS = 1_600;

function textLength(v: unknown): number {
  return typeof v === "string" ? v.length : 0;
}

function jsonLength(v: unknown): number {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}

interface Tally {
  chars: number;
  images: number;
}

function tallyBlocks(blocks: AnthropicBlock[], t: Tally): void {
  for (const b of blocks) tallyBlock(b, t);
}

function tallyContent(content: unknown, t: Tally): void {
  if (typeof content === "string") t.chars += content.length;
  else if (Array.isArray(content)) tallyBlocks(content as AnthropicBlock[], t);
}

function tallyBlock(b: AnthropicBlock, t: Tally): void {
  const r = b as Record<string, unknown>;
  switch (b.type) {
    case "text":
      t.chars += textLength(r.text);
      return;
    case "thinking":
      t.chars += textLength(r.thinking);
      return;
    case "redacted_thinking":
      t.chars += textLength(r.data);
      return;
    case "image":
      t.images++;
      return;
    case "document": {
      const source = r.source as { type?: unknown; data?: unknown; content?: unknown } | undefined;
      if (source?.type === "text") t.chars += textLength(source.data);
      else if (source?.type === "content") tallyContent(source.content, t);
      else t.images++;
      return;
    }
    case "tool_use":
      t.chars += textLength(r.name) + jsonLength(r.input);
      return;
    case "tool_result":
      tallyContent(r.content, t);
      return;
    default:
      // Tool additions and removals, search results and anything newer: their JSON text.
      t.chars += jsonLength(b);
  }
}

/** About how many input tokens `req` is: text characters ÷ 4, plus 1,600 per image. */
export function estimateInputTokens(req: AnthropicRequest): number {
  const t: Tally = { chars: 0, images: 0 };
  tallyContent(req.system, t);
  for (const m of req.messages) tallyContent(m.content, t);
  for (const tool of req.tools ?? []) t.chars += jsonLength(tool);
  return Math.ceil(t.chars / CHARS_PER_TOKEN) + t.images * IMAGE_TOKENS;
}

/** Counts generated output (text, thinking, tool input JSON) as it streams: UTF-8 bytes ÷ 3. */
export class OutputMeter {
  #bytes = 0;

  get tokens(): number {
    return Math.ceil(this.#bytes / BYTES_PER_TOKEN);
  }

  /** Adds generated text. */
  add(text: unknown): void {
    if (typeof text === "string" && text.length > 0) this.#bytes += Buffer.byteLength(text, "utf8");
  }

  /** Adds an Anthropic `content_block_delta` delta (`text_delta`, `thinking_delta`, `input_json_delta`). */
  observeDelta(delta: unknown): void {
    if (!delta || typeof delta !== "object") return;
    const d = delta as {
      type?: unknown;
      text?: unknown;
      thinking?: unknown;
      partial_json?: unknown;
    };
    if (d.type === "text_delta") this.add(d.text);
    else if (d.type === "thinking_delta") this.add(d.thinking);
    else if (d.type === "input_json_delta") this.add(d.partial_json);
  }

  /** Adds the content of a complete (non-streaming) Anthropic `message` body. */
  observeContent(content: unknown): void {
    if (!Array.isArray(content)) return;
    for (const b of content as Record<string, unknown>[]) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text") this.add(b.text);
      else if (b.type === "thinking") this.add(b.thinking);
      else if (b.type === "tool_use") this.add(JSON.stringify(b.input ?? {}));
    }
  }
}

export interface SettleInput {
  /** What the upstream reported. */
  reported: TokenCounts;
  /** The response finished normally. */
  ok: boolean;
  /** Treat an `ok` response that reported no usage at all as unreported (OpenAI-compatible, G11). */
  distrustZeroUsage: boolean;
  /** Estimated input tokens of the request; only called when needed. */
  estimateInput: () => number;
  /** Output tokens metered from what was relayed. */
  meteredOutput: number;
}

function totalInput(t: TokenCounts): number {
  return t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens;
}

/**
 * The tokens to bill once upstream headers have arrived (a request that never reached the
 * provider is never billed; callers don't call this for those). A complete response with usage
 * bills what was reported. Otherwise each field is `max(reported, estimated)`: input is estimated
 * only when the upstream reported none (its cache split can't be guessed), output from the meter.
 */
export function settleUsage(i: SettleInput): { tokens: TokenCounts; estimated: boolean } {
  const r = i.reported;
  const zero = totalInput(r) === 0 && r.outputTokens === 0;
  if (i.ok && !(i.distrustZeroUsage && zero)) return { tokens: r, estimated: false };
  const inputTokens =
    totalInput(r) > 0 ? r.inputTokens : Math.max(r.inputTokens, i.estimateInput());
  const outputTokens = Math.max(r.outputTokens, i.meteredOutput);
  const tokens = { ...r, inputTokens, outputTokens };
  return {
    tokens,
    estimated: inputTokens !== r.inputTokens || outputTokens !== r.outputTokens,
  };
}
