import { describe, expect, it } from "vitest";
import { encodeEvent, SseParser } from "../src/sse.js";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("SseParser", () => {
  it("handles events split at arbitrary byte boundaries, CRLF included", () => {
    const text =
      'event: message_start\r\ndata: {"a":1}\r\n\r\n: comment\n\ndata: line1\ndata: line2\n\ndata:[DONE]\n\n';
    const whole = new SseParser();
    const expected = [...whole.push(bytes(text)), ...whole.end()];
    expect(expected).toEqual([
      { event: "message_start", data: '{"a":1}' },
      { event: null, data: "line1\nline2" },
      { event: null, data: "[DONE]" },
    ]);
    // Every split point, including between \r and \n and inside multi-byte characters.
    const utf = bytes(`${text}data: héllo ✓\n\n`);
    for (let i = 1; i < utf.length; i++) {
      const p = new SseParser();
      const got = [...p.push(utf.subarray(0, i)), ...p.push(utf.subarray(i)), ...p.end()];
      expect(got).toEqual([...expected, { event: null, data: "héllo ✓" }]);
    }
  });

  it("dispatches a final event without a trailing blank line", () => {
    const p = new SseParser();
    expect(p.push(bytes("data: tail"))).toEqual([]);
    expect(p.end()).toEqual([{ event: null, data: "tail" }]);
  });

  it("encodes Anthropic events", () => {
    expect(encodeEvent({ event: "ping", data: { type: "ping" } })).toBe(
      'event: ping\ndata: {"type":"ping"}\n\n',
    );
  });
});
