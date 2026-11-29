/**
 * Token -> character offset alignment. `@huggingface/tokenizers` returns tokens but no
 * offset mapping, so offsets are reconstructed against the original string.
 */

export interface AlignedTokens {
  /** [start, end) UTF-16 offsets into the original text, per token. */
  offsets: [number, number][];
  /** True when the token starts a new word (WordPiece) / always true for BPE. */
  wordStart: boolean[];
}

const WS_OR_CONTROL = /[\s\p{Cc}\p{Cf}]/u;
const BERT_PUNCT = /[\p{P}\p{S}]/u;

/**
 * WordPiece (BERT) alignment: continuation pieces start with `##`; whitespace and control
 * characters removed by the normalizer are skipped; `[UNK]` covers one word or one
 * punctuation character.
 */
export function alignWordPiece(text: string, tokens: string[], unk = "[UNK]"): AlignedTokens {
  const offsets: [number, number][] = [];
  const wordStart: boolean[] = [];
  let pos = 0;
  for (const t of tokens) {
    const cont = t.startsWith("##") && t.length > 2;
    const piece = cont ? t.slice(2) : t;
    if (!cont) while (pos < text.length && WS_OR_CONTROL.test(text[pos]!)) pos++;
    let start = pos;
    let end = pos;
    if (t === unk) {
      if (pos < text.length && BERT_PUNCT.test(text[pos]!)) end = pos + 1;
      else
        while (end < text.length && !WS_OR_CONTROL.test(text[end]!) && !BERT_PUNCT.test(text[end]!))
          end++;
      if (end === start && end < text.length) end++;
    } else if (text.startsWith(piece, pos)) {
      end = pos + piece.length;
    } else {
      const idx = text.indexOf(piece, pos);
      if (idx >= 0 && idx - pos <= 16) {
        start = idx;
        end = idx + piece.length;
      } else {
        // Normalization changed the characters (rare for cased BERT): consume one char.
        end = Math.min(text.length, pos + Math.max(1, piece.length));
      }
    }
    offsets.push([start, end]);
    wordStart.push(!cont);
    pos = end;
  }
  return { offsets, wordStart };
}

let byteDecoder: Map<string, number> | null = null;

/** Inverse of GPT-2's bytes_to_unicode table (byte-level BPE token chars -> byte values). */
function getByteDecoder(): Map<string, number> {
  if (byteDecoder) return byteDecoder;
  const bs: number[] = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = [...bs];
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  }
  byteDecoder = new Map(bs.map((b, i) => [String.fromCharCode(cs[i]!), b]));
  return byteDecoder;
}

/** Number of UTF-8 bytes a byte-level BPE token represents. */
export function byteLevelTokenBytes(
  token: string,
  special: ReadonlySet<string> = new Set(),
): number {
  if (special.has(token)) return new TextEncoder().encode(token).length;
  const dec = getByteDecoder();
  let n = 0;
  for (const ch of token) n += dec.has(ch) ? 1 : new TextEncoder().encode(ch).length;
  return n;
}

/**
 * Byte-level BPE (GPT/o200k) alignment: token byte lengths are accumulated and mapped
 * back to UTF-16 offsets. Falls back to a proportional mapping if the byte total does not
 * match (e.g. an unexpected normalizer).
 */
export function alignByteLevel(
  text: string,
  tokens: string[],
  special: ReadonlySet<string> = new Set(),
): AlignedTokens {
  // byte offset -> UTF-16 index (for every byte boundary at a code point start).
  const byteToChar: number[] = [];
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const units = cp > 0xffff ? 2 : 1;
    const len = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    for (let k = 0; k < len; k++) byteToChar[bytes + k] = i;
    bytes += len;
    i += units;
  }
  byteToChar[bytes] = text.length;
  const lens = tokens.map((t) => byteLevelTokenBytes(t, special));
  const total = lens.reduce((a, b) => a + b, 0);
  const offsets: [number, number][] = [];
  if (total !== bytes) {
    // Proportional fallback keeps offsets monotone and in range.
    let acc = 0;
    for (const l of lens) {
      const s = Math.round((acc / Math.max(1, total)) * text.length);
      acc += l;
      offsets.push([s, Math.round((acc / Math.max(1, total)) * text.length)]);
    }
    return { offsets, wordStart: tokens.map(() => true) };
  }
  let b = 0;
  for (const l of lens) {
    const s = byteToChar[b] ?? text.length;
    b += l;
    // End inside a multi-byte char -> extend to the char's end.
    let e = byteToChar[b];
    if (e === undefined) e = text.length;
    else if (b < bytes && byteToChar[b - 1] === e && l > 0) {
      // b falls in the middle of a code point: move to the next code point start.
      let nb = b;
      while (nb < bytes && byteToChar[nb] === e) nb++;
      e = byteToChar[nb] ?? text.length;
    }
    offsets.push([s, Math.max(s, e)]);
  }
  return { offsets, wordStart: tokens.map(() => true) };
}
