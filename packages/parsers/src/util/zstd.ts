import { readFile } from "node:fs/promises";
import { Decompress } from "fzstd";
import { maxSessionBytes, readHead, readSessionText } from "./fs.js";

const decoder = () => new TextDecoder("utf-8");

export interface InflateResult {
  text: string;
  /** False when the frame was truncated or the output limit was reached. */
  complete: boolean;
  /** The output reached `maxBytes` and the rest was dropped. */
  truncated?: true;
}

/**
 * Streams zstd data, collecting at most `maxBytes` of output. Returns partial output (and
 * `complete: false`) when the frame is truncated, e.g. a rollout that is still being written, or
 * when the output limit is reached (also `truncated: true`).
 */
export function inflate(
  data: Uint8Array,
  opts: { stopAtNewline?: boolean; maxBytes?: number } = {},
): InflateResult {
  const max = opts.maxBytes ?? maxSessionBytes();
  const dec = decoder();
  let text = "";
  let outBytes = 0;
  let done = false;
  let truncated = false;
  const stream = new Decompress((chunk) => {
    if (done) return;
    let part = chunk;
    if (outBytes + chunk.length > max) {
      part = chunk.subarray(0, max - outBytes);
      truncated = true;
      done = true;
    }
    outBytes += part.length;
    // At most `max` bytes in means at most `max` UTF-16 units out, so this never overflows.
    text += dec.decode(part, { stream: !truncated });
    if (opts.stopAtNewline && text.includes("\n")) done = true;
  });
  try {
    // Push in slices so we can stop early once the first line (or the limit) is reached.
    const step = 64 * 1024;
    for (let i = 0; i < data.length && !done; i += step) {
      const end = Math.min(i + step, data.length);
      stream.push(data.subarray(i, end), end === data.length);
    }
    if (truncated) return { text, complete: false, truncated: true };
    return { text, complete: true };
  } catch {
    if (truncated) return { text, complete: false, truncated: true };
    return { text, complete: done };
  }
}

/**
 * Reads a text file, transparently decompressing `.zst`. Plain files above the session limit
 * throw `SessionTooLargeError`; compressed ones stop at the limit (`truncated: true`).
 */
export async function readMaybeZstd(
  path: string,
  maxBytes = maxSessionBytes(),
): Promise<InflateResult> {
  if (!path.endsWith(".zst"))
    return { text: await readSessionText(path, maxBytes), complete: true };
  return inflate(await readFile(path), { maxBytes });
}

/** Reads only the first line of a (possibly zstd-compressed) JSONL file. */
export async function readFirstLine(path: string, maxBytes = 512 * 1024): Promise<string | null> {
  const head = await readHead(path, maxBytes);
  const text = path.endsWith(".zst")
    ? inflate(head, { stopAtNewline: true }).text
    : head.toString("utf8");
  const idx = text.indexOf("\n");
  return idx === -1 ? null : text.slice(0, idx);
}
