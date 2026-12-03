import type { Readable } from "node:stream";

export interface BlobHead {
  key: string;
  size: number;
  contentType: string | null;
  lastModified: Date | null;
}

export interface PutOptions {
  contentType?: string;
  /** Sets Content-Disposition on the stored object. */
  contentDisposition?: string;
}

export interface PresignPutOptions {
  /** Exact body size; signed so the bucket rejects other lengths. */
  contentLength: number;
  /** Hex sha256 of the body; signed as x-amz-checksum-sha256 when the store supports it. */
  sha256Hex?: string;
  contentType?: string;
  expiresInSec: number;
}

export interface PresignedPut {
  url: string;
  /** Headers the client must send with the PUT (they are part of the signature). */
  headers: Record<string, string>;
  expiresAt: Date;
}

export interface PresignGetOptions {
  expiresInSec: number;
  /** Suggested download filename (sets response Content-Disposition: attachment). */
  downloadName?: string;
  contentType?: string;
}

export interface FailedBlobDelete {
  key: string;
  error: string;
}

export interface ListedBlob {
  key: string;
  size: number;
  lastModified: Date | null;
}

/**
 * Object storage used for trace blobs, incoming uploads and export zips.
 * The Railway bucket has no public access and no lifecycle rules, so every read
 * by a browser goes through presigned URLs and cleanup is explicit.
 */
export interface BlobStore {
  put(key: string, body: Uint8Array | string, opts?: PutOptions): Promise<void>;
  /**
   * Uploads a stream of unknown length (multipart under the hood for S3).
   * Resolves with the number of bytes written.
   */
  putStream(key: string, body: Readable, opts?: PutOptions): Promise<{ size: number }>;
  /** Streams an object. Throws BlobNotFoundError when missing. */
  getStream(key: string): Promise<Readable>;
  /** Reads a whole object into memory. Throws BlobNotFoundError when missing. */
  getBytes(key: string): Promise<Buffer>;
  head(key: string): Promise<BlobHead | null>;
  /** Idempotent: deleting a missing key is not an error. */
  delete(key: string): Promise<void>;
  /** Throws when any key could not be deleted (missing keys are not failures). */
  deleteMany(keys: string[]): Promise<void>;
  /**
   * Deletes what it can and never throws: returns the keys that could not be deleted, each with
   * the reason (docs/plans/BETA_READINESS_PLAN.md §C4). Missing keys are not failures.
   */
  deleteManyBestEffort(keys: string[]): Promise<{ failed: FailedBlobDelete[] }>;
  /** Lists keys under a prefix (all pages). */
  list(prefix: string): Promise<ListedBlob[]>;
  presignPut(key: string, opts: PresignPutOptions): Promise<PresignedPut>;
  presignGet(key: string, opts: PresignGetOptions): Promise<string>;
  /**
   * Checks the bucket itself exists and answers (HeadBucket). Throws BucketNotFoundError when
   * it is gone. Used by readiness and the bucket canary (docs/plans/BETA_READINESS_PLAN.md I3).
   */
  ping(): Promise<void>;
}

export class BlobNotFoundError extends Error {
  constructor(readonly key: string) {
    super(`Blob not found: ${key}`);
    this.name = "BlobNotFoundError";
  }
}

/**
 * The configured bucket itself does not exist (deleted, or BUCKET/ENDPOINT point at the wrong
 * place). Never a BlobNotFoundError: that one is permanent for an upload and would fail every
 * upload during a storage outage instead of retrying.
 */
export class BucketNotFoundError extends Error {
  constructor(readonly bucket: string) {
    super(`Bucket not found: ${bucket} (check the BUCKET and ENDPOINT variables)`);
    this.name = "BucketNotFoundError";
  }
}

/** Builds an RFC 6266 attachment disposition with an ASCII fallback. */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * Cached per-revision conversions of a trace (downloads). Every variant must be listed here so
 * superseded revisions and manual redactions delete all of them.
 */
export const CONVERTED_VARIANTS = [
  "openai-chat",
  "openai-chat-noreasoning",
  "canonical-surrogates",
  "openai-chat-surrogates",
  "openai-chat-noreasoning-surrogates",
] as const;
export type ConvertedVariant = (typeof CONVERTED_VARIANTS)[number];

/** Bucket key layout (PLAN §10). */
export const blobKeys = {
  incoming: (uploadId: string) => `incoming/${uploadId}.json.gz`,
  /**
   * Canonical blob of a revision. Every writer passes a unique `tag` (uploads and edits a random
   * one, pricing `pricing-…`), so writers racing for the same revision number never share a key.
   * The stored key is always read back from the row, never recomputed. Untagged keys are rows
   * written before tags were added.
   */
  traceRevision: (traceId: string, revision: number, tag?: string) =>
    tag
      ? `traces/${traceId}/r${revision}-${tag}.json.gz`
      : `traces/${traceId}/r${revision}.json.gz`,
  traceConverted: (traceId: string, revision: number, variant: ConvertedVariant) =>
    `traces/${traceId}/r${revision}.${variant}.json.gz`,
  /** Every cached conversion of one revision. */
  traceConvertedAll: (traceId: string, revision: number) =>
    CONVERTED_VARIANTS.map((v) => `traces/${traceId}/r${revision}.${v}.json.gz`),
  tracePrefix: (traceId: string) => `traces/${traceId}/`,
  export: (exportId: string) => `exports/${exportId}.zip`,
} as const;
