/**
 * Minimal incremental Server-Sent Events parser and encoder. Upstream streams arrive in arbitrary
 * byte chunks, so the parser keeps partial lines (and a trailing `\r` that may be half of `\r\n`)
 * until the rest shows up.
 */

export interface SseEvent {
  /** `event:` field; null when the event had none (OpenAI streams never set it). */
  event: string | null;
  data: string;
}

export class SseParser {
  #decoder = new TextDecoder();
  #buf = "";
  #event: string | null = null;
  #data: string[] = [];

  /** Feeds raw bytes; returns every event completed by them. */
  push(bytes: Uint8Array): SseEvent[] {
    return this.#consume(this.#decoder.decode(bytes, { stream: true }), false);
  }

  /** Flushes the decoder and dispatches a final event that lacked its blank line. */
  end(): SseEvent[] {
    const out = this.#consume(this.#decoder.decode(), true);
    if (this.#data.length > 0) out.push(this.#dispatch());
    return out;
  }

  #consume(text: string, final: boolean): SseEvent[] {
    this.#buf += text;
    const out: SseEvent[] = [];
    let start = 0;
    for (let i = 0; i < this.#buf.length; i++) {
      const c = this.#buf.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      // A `\r` at the very end might be the first half of `\r\n`; wait for the next chunk.
      if (c === 13 && i === this.#buf.length - 1 && !final) break;
      const line = this.#buf.slice(start, i);
      if (c === 13 && this.#buf.charCodeAt(i + 1) === 10) i++;
      start = i + 1;
      const ev = this.#line(line);
      if (ev) out.push(ev);
    }
    this.#buf = this.#buf.slice(start);
    if (final && this.#buf.length > 0) {
      const ev = this.#line(this.#buf);
      this.#buf = "";
      if (ev) out.push(ev);
    }
    return out;
  }

  #line(line: string): SseEvent | null {
    if (line === "") return this.#data.length > 0 || this.#event !== null ? this.#dispatch() : null;
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.#event = value;
    else if (field === "data") this.#data.push(value);
    return null;
  }

  #dispatch(): SseEvent {
    const ev = { event: this.#event, data: this.#data.join("\n") };
    this.#event = null;
    this.#data = [];
    return ev;
  }
}

/** An Anthropic streaming event: `event: <type>` plus its JSON payload. */
export interface AnthropicEvent {
  event: string;
  data: Record<string, unknown>;
}

const encoder = new TextEncoder();

export function encodeEvent(e: AnthropicEvent): string {
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

export function encodeEvents(events: AnthropicEvent[]): Uint8Array[] {
  return events.length === 0 ? [] : [encoder.encode(events.map(encodeEvent).join(""))];
}
