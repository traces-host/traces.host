import { createHash } from "node:crypto";
import { pipeline as pipelineCb, type Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip, gzip, gzipSync } from "node:zlib";

const gzipAsync = promisify(gzip);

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

/**
 * Gunzips `source` as a stream, without buffering it. The returned stream errors with
 * DecompressedTooLargeError as soon as the output exceeds `maxBytes`; any error destroys the
 * whole chain, so the caller only needs to consume (or destroy) the result.
 */
export function gunzipLimited(source: Readable, maxBytes: number): Readable {
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) return cb(new DecompressedTooLargeError(maxBytes));
      cb(null, chunk);
    },
  });
  // Errors reach the consumer through `counter`; the callback only keeps them from being unhandled.
  return pipelineCb(source, createGunzip(), counter, () => {});
}

export interface EncodedJson {
  gz: Buffer;
  /** sha256 hex of the uncompressed JSON bytes (the same as hashing the JSON string). */
  sha256: string;
  /** Uncompressed JSON bytes. */
  jsonBytes: number;
}

/**
 * Serializes `value` and gzips it on the libuv thread pool, so a large trace doesn't block the
 * event loop (health checks, other jobs). Only the UTF-8 bytes are kept: the JSON string is
 * dropped once encoded, and the hash is taken from the bytes (docs/plans/BETA_READINESS_PLAN.md
 * §C5).
 */
export async function encodeJsonGz(value: unknown): Promise<EncodedJson> {
  const raw = Buffer.from(JSON.stringify(value), "utf8");
  const sha256 = sha256Hex(raw);
  const gz = await gzipAsync(raw, { level: 6 });
  return { gz, sha256, jsonBytes: raw.length };
}

/**
 * Synchronous variant for small, size-capped values (on-request download conversions, at most
 * `maxSyncParseBytes`). Large or worker-side writes use encodeJsonGz.
 */
export function gzipJson(value: unknown): { gz: Buffer; jsonBytes: number } {
  const raw = Buffer.from(JSON.stringify(value), "utf8");
  return { gz: gzipSync(raw, { level: 6 }), jsonBytes: raw.length };
}

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");
