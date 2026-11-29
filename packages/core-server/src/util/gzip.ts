import { createHash } from "node:crypto";
import { type Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, gzipSync } from "node:zlib";

export class DecompressedTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`Decompressed body exceeds ${limit} bytes`);
    this.name = "DecompressedTooLargeError";
  }
}

export interface GunzipResult {
  data: Buffer;
  /** Compressed bytes read. */
  compressedBytes: number;
  /** sha256 hex of the compressed stream. */
  compressedSha256: string;
}

/**
 * Stream-gunzips `source`, hashing the compressed bytes and aborting as soon as the output
 * exceeds `maxBytes` (decompression-bomb guard; nothing beyond the limit is buffered).
 */
export async function gunzipGuarded(source: Readable, maxBytes: number): Promise<GunzipResult> {
  const hash = createHash("sha256");
  let compressedBytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      compressedBytes += chunk.length;
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  const out: Buffer[] = [];
  let size = 0;
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) return cb(new DecompressedTooLargeError(maxBytes));
      out.push(chunk);
      cb();
    },
  });
  await pipeline(source, tap, createGunzip(), sink);
  return { data: Buffer.concat(out, size), compressedBytes, compressedSha256: hash.digest("hex") };
}

export function gzipJson(value: unknown): { gz: Buffer; json: string; jsonBytes: number } {
  const json = JSON.stringify(value);
  const raw = Buffer.from(json, "utf8");
  return { gz: gzipSync(raw, { level: 6 }), json, jsonBytes: raw.length };
}

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");
