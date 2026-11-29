import { describe, expect, it } from "vitest";
import { alignByteLevel, alignWordPiece, byteLevelTokenBytes } from "../src/align.js";
import { byteLevelTokenizer, wordPieceTokenizer } from "./fixtures.js";

describe("alignWordPiece", () => {
  it("maps word pieces, punctuation and [UNK] back to the original string", () => {
    const text = "  Jamie Doakes works\tat Acme in Paris. Café zzz-bug";
    const enc = wordPieceTokenizer().encode(text, { add_special_tokens: false });
    const { offsets, wordStart } = alignWordPiece(text, enc.tokens);
    const pieces = offsets.map(([s, e]) => text.slice(s, e));
    expect(pieces).toEqual([
      "Jamie",
      "Doak",
      "es",
      "works",
      "at",
      "Acme",
      "in",
      "Paris",
      ".",
      "Caf",
      "é",
      "zzz",
      "-",
      "bug",
    ]);
    expect(wordStart[1]).toBe(true);
    expect(wordStart[2]).toBe(false);
  });

  it("is monotone and in range for arbitrary input", () => {
    const tok = wordPieceTokenizer();
    for (const text of ["", "\u0000Jamie​ Doakes", "a\nb\r\nc", "Paris!!! ¿qué? 日本"]) {
      const enc = tok.encode(text, { add_special_tokens: false });
      const { offsets } = alignWordPiece(text, enc.tokens);
      let last = 0;
      for (const [s, e] of offsets) {
        expect(s).toBeGreaterThanOrEqual(last);
        expect(e).toBeGreaterThanOrEqual(s);
        expect(e).toBeLessThanOrEqual(text.length);
        last = s;
      }
    }
  });
});

describe("alignByteLevel", () => {
  it("maps byte-level tokens (including split multi-byte chars) to UTF-16 offsets", () => {
    const text = "Jamie Doakes works at Acme, call me ☕ Zoë 😀<|endoftext|>";
    const tok = byteLevelTokenizer();
    const enc = tok.encode(text, { add_special_tokens: false });
    const { offsets } = alignByteLevel(text, enc.tokens, new Set(["<|endoftext|>"]));
    const slice = (i: number) => text.slice(offsets[i]![0], offsets[i]![1]);
    expect(slice(0)).toBe("Jamie");
    expect(slice(1)).toBe(" Doakes");
    expect(slice(4)).toBe(" Acme");
    expect(offsets.at(-1)).toEqual([text.length - 13, text.length]);
    // Every byte-split token of the emoji covers the whole surrogate pair.
    const emojiAt = text.indexOf("😀");
    const emojiToks = offsets.filter(([s]) => s === emojiAt);
    expect(emojiToks.length).toBeGreaterThan(1);
    for (const [, e] of emojiToks) expect(e).toBe(emojiAt + 2);
  });

  it("counts token bytes", () => {
    expect(byteLevelTokenBytes("ĠDoakes")).toBe(7);
    expect(byteLevelTokenBytes("<|endoftext|>", new Set(["<|endoftext|>"]))).toBe(13);
  });

  it("falls back to proportional offsets when byte totals disagree", () => {
    const { offsets } = alignByteLevel("abcd", ["ab", "cdef"]);
    expect(offsets[0]![0]).toBe(0);
    expect(offsets.at(-1)![1]).toBe(4);
  });
});
