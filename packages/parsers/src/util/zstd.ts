import { readFile } from "node:fs/promises";
import { Decompress } from "fzstd";
import { readHead } from "./fs.js";

const decoder = () => new TextDecoder("utf-8");

/**
 * Streams zstd data, collecting output. Returns partial output (and `complete: false`)
 * when the frame is truncated, e.g. a rollout that is still being written.
 */
function inflate(data: Uint8Array, stopAtNewline = false): { text: string; complete: boolean } {
  const dec = decoder();
  let text = "";
  let done = false;
  const stream = new Decompress((chunk) => {
    if (done) return;
    text += dec.decode(chunk, { stream: true });
    if (stopAtNewline && text.includes("\n")) done = true;
  });
  try {
    // Push in slices so we can stop early once the first line is available.
    const step = 64 * 1024;
    for (let i = 0; i < data.length && !done; i += step) {
      const end = Math.min(i + step, data.length);
      stream.push(data.subarray(i, end), end === data.length);
    }
    return { text, complete: true };
  } catch {
    return { text, complete: done };
  }
}

/** Reads a text file, transparently decompressing `.zst`. */
export async function readMaybeZstd(path: string): Promise<{ text: string; complete: boolean }> {
  const buf = await readFile(path);
  if (!path.endsWith(".zst")) return { text: buf.toString("utf8"), complete: true };
  return inflate(buf);
}

/** Reads only the first line of a (possibly zstd-compressed) JSONL file. */
export async function readFirstLine(path: string, maxBytes = 512 * 1024): Promise<string | null> {
  const head = await readHead(path, maxBytes);
  const text = path.endsWith(".zst") ? inflate(head, true).text : head.toString("utf8");
  const idx = text.indexOf("\n");
  return idx === -1 ? null : text.slice(0, idx);
}
