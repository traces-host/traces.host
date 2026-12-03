import { pipeline, type Readable, Transform } from "node:stream";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  BlobHead,
  BlobStore,
  FailedBlobDelete,
  ListedBlob,
  PresignedPut,
  PresignGetOptions,
  PresignPutOptions,
  PutOptions,
} from "./blob-store.js";
import { attachmentDisposition, BlobNotFoundError, BucketNotFoundError } from "./blob-store.js";

/**
 * Bounds on every bucket call (docs/plans/BETA_READINESS_PLAN.md §C13). Without them a stalled
 * connection hangs the request or job that made it forever.
 */
export interface S3Timeouts {
  /** Milliseconds to establish the TCP/TLS connection. */
  connectionTimeoutMs: number;
  /**
   * Milliseconds from sending the request (including its body) to the response headers. A
   * download's body streams after that and is bounded by `socketTimeoutMs` instead.
   */
  requestTimeoutMs: number;
  /** Milliseconds a socket may sit idle, mid-response included. */
  socketTimeoutMs: number;
  /** Attempts per call, the first included (the SDK retries throttling and transient errors). */
  maxAttempts: number;
}

/**
 * Defaults per service: web answers people, so a slow bucket call fails sooner there; the worker
 * moves large blobs. Each value is overridable by env (S3_*_MS, S3_MAX_ATTEMPTS in config.ts).
 */
export const S3_TIMEOUT_PROFILES = {
  web: {
    connectionTimeoutMs: 5_000,
    requestTimeoutMs: 15_000,
    socketTimeoutMs: 30_000,
    maxAttempts: 3,
  },
  worker: {
    connectionTimeoutMs: 5_000,
    requestTimeoutMs: 60_000,
    socketTimeoutMs: 30_000,
    maxAttempts: 3,
  },
} as const satisfies Record<string, S3Timeouts>;

export type S3TimeoutProfile = keyof typeof S3_TIMEOUT_PROFILES;

/** A profile's timeouts with any set override applied. */
export function resolveS3Timeouts(
  profile: S3TimeoutProfile,
  overrides: Partial<S3Timeouts> = {},
): S3Timeouts {
  const out: S3Timeouts = { ...S3_TIMEOUT_PROFILES[profile] };
  for (const key of Object.keys(out) as (keyof S3Timeouts)[]) {
    const v = overrides[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export interface S3BlobStoreOptions {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  /** Sign x-amz-checksum-sha256 into presigned PUTs (default true). */
  presignChecksum?: boolean;
  /** Multipart part size for putStream (default 16 MiB; S3 minimum is 5 MiB). */
  partSize?: number;
  /** Which service's default timeouts apply (default `worker`, the longer ones). */
  timeoutProfile?: S3TimeoutProfile;
  /** Overrides for single timeouts of the profile (from env). Ignored with `client`. */
  timeouts?: Partial<S3Timeouts>;
  /** Inject a preconfigured client (tests use aws-sdk-client-mock). */
  client?: S3Client;
  now?: () => Date;
}

/** The bucket is gone. S3 answers 404 for this too, so it must be ruled out before `isNotFound`. */
function isMissingBucket(err: unknown): boolean {
  return err instanceof S3ServiceException && err.name === "NoSuchBucket";
}

/**
 * A missing object. A HEAD has no error body, so a HEAD on a missing bucket also lands here as
 * `NotFound`; the GET and DELETE paths do tell the two apart.
 */
function isNotFound(err: unknown): boolean {
  if (err instanceof S3ServiceException && !isMissingBucket(err)) {
    return (
      err.name === "NoSuchKey" || err.name === "NotFound" || err.$metadata?.httpStatusCode === 404
    );
  }
  return false;
}

/** BlobStore backed by an S3-compatible bucket (Railway Bucket in production). */
export class S3BlobStore implements BlobStore {
  readonly client: S3Client;
  readonly bucket: string;
  readonly #presignChecksum: boolean;
  readonly #partSize: number;
  readonly #now: () => Date;

  /** The timeouts the client was built with (not applied to an injected client). */
  readonly timeouts: S3Timeouts;

  constructor(opts: S3BlobStoreOptions) {
    this.bucket = opts.bucket;
    this.timeouts = resolveS3Timeouts(opts.timeoutProfile ?? "worker", opts.timeouts);
    const t = this.timeouts;
    this.#presignChecksum = opts.presignChecksum ?? true;
    this.#partSize = opts.partSize ?? 16 * 1024 * 1024;
    this.#now = opts.now ?? (() => new Date());
    this.client =
      opts.client ??
      new S3Client({
        region: opts.region,
        endpoint: opts.endpoint,
        forcePathStyle: opts.forcePathStyle ?? false,
        credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
        // Default "WHEN_SUPPORTED" adds CRC32 checksums of the (empty) body to presigned PUTs,
        // which breaks them; S3-compatible stores also vary in checksum support.
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
        maxAttempts: t.maxAttempts,
        requestHandler: {
          connectionTimeout: t.connectionTimeoutMs,
          requestTimeout: t.requestTimeoutMs,
          // Without it, an exceeded requestTimeout only logs a warning.
          throwOnRequestTimeout: true,
          socketTimeout: t.socketTimeoutMs,
        },
      });
  }

  /** Every command goes through here so a deleted bucket surfaces as BucketNotFoundError. */
  #send: S3Client["send"] = ((command: Parameters<S3Client["send"]>[0]) =>
    this.client.send(command).catch((err: unknown) => this.#rethrow(err))) as S3Client["send"];

  #rethrow(err: unknown): never {
    if (isMissingBucket(err)) throw new BucketNotFoundError(this.bucket);
    throw err;
  }

  async put(key: string, body: Uint8Array | string, opts: PutOptions = {}): Promise<void> {
    await this.#send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: opts.contentType,
        ContentDisposition: opts.contentDisposition,
      }),
    );
  }

  async putStream(key: string, body: Readable, opts: PutOptions = {}): Promise<{ size: number }> {
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        cb(null, chunk);
      },
    });
    // pipeline() propagates source errors into `counter`, which fails the upload.
    pipeline(body, counter, () => {});
    const upload = new Upload({
      client: this.client,
      params: {
        Bucket: this.bucket,
        Key: key,
        Body: counter,
        ContentType: opts.contentType,
        ContentDisposition: opts.contentDisposition,
      },
      partSize: this.#partSize,
      queueSize: 2,
      leavePartsOnError: false,
    });
    await upload.done().catch((err: unknown) => this.#rethrow(err));
    return { size };
  }

  async getStream(key: string): Promise<Readable> {
    try {
      const res = await this.#send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!res.Body) throw new BlobNotFoundError(key);
      return res.Body as Readable;
    } catch (err) {
      if (isNotFound(err)) throw new BlobNotFoundError(key);
      throw err;
    }
  }

  async getBytes(key: string): Promise<Buffer> {
    const stream = await this.getStream(key);
    const chunks: Buffer[] = [];
    for await (const c of stream)
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    return Buffer.concat(chunks);
  }

  async head(key: string): Promise<BlobHead | null> {
    try {
      const res = await this.#send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return {
        key,
        size: res.ContentLength ?? 0,
        contentType: res.ContentType ?? null,
        lastModified: res.LastModified ?? null,
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async ping(): Promise<void> {
    try {
      await this.#send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err) {
      // HEAD has no error body: a missing bucket is a bare 404 (NotFound), never NoSuchBucket.
      if (err instanceof S3ServiceException && err.$metadata?.httpStatusCode === 404) {
        throw new BucketNotFoundError(this.bucket);
      }
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await this.#send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async deleteMany(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      if (batch.length === 0) continue;
      const res = await this.#send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
      const failed = (res.Errors ?? []).filter((e) => e.Code !== "NoSuchKey");
      if (failed.length > 0)
        throw new Error(`Failed to delete ${failed.length} objects (first: ${failed[0]?.Key})`);
    }
  }

  async deleteManyBestEffort(keys: string[]): Promise<{ failed: FailedBlobDelete[] }> {
    const unique = [...new Set(keys)];
    const failed: FailedBlobDelete[] = [];
    for (let i = 0; i < unique.length; i += 1000) {
      const batch = unique.slice(i, i + 1000);
      try {
        const res = await this.#send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        );
        const errors = (res.Errors ?? []).filter((e) => e.Code !== "NoSuchKey");
        const unattributed = errors.find((e) => !e.Key || !batch.includes(e.Key));
        if (unattributed) {
          // An error the store didn't tie to one of our keys: nothing in the batch is confirmed.
          const error = `${unattributed.Code ?? "Error"}: ${unattributed.Message ?? "delete failed"}`;
          for (const key of batch) failed.push({ key, error });
          continue;
        }
        for (const e of errors)
          failed.push({
            key: e.Key!,
            error: `${e.Code ?? "Error"}: ${e.Message ?? "delete failed"}`,
          });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        for (const key of batch) failed.push({ key, error });
      }
    }
    return { failed };
  }

  async list(prefix: string): Promise<ListedBlob[]> {
    const out: ListedBlob[] = [];
    let token: string | undefined;
    do {
      const res = await this.#send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const o of res.Contents ?? []) {
        if (o.Key)
          out.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ?? null });
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  async presignPut(key: string, opts: PresignPutOptions): Promise<PresignedPut> {
    const checksum =
      this.#presignChecksum && opts.sha256Hex
        ? Buffer.from(opts.sha256Hex, "hex").toString("base64")
        : undefined;
    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentLength: opts.contentLength,
      ContentType: opts.contentType,
      ChecksumSHA256: checksum,
    });
    const signable = new Set(["content-length"]);
    if (opts.contentType) signable.add("content-type");
    if (checksum) signable.add("x-amz-checksum-sha256");
    const url = await getSignedUrl(this.client, cmd, {
      expiresIn: opts.expiresInSec,
      signableHeaders: signable,
      // Keep the checksum as a header so the bucket verifies the body against it.
      unhoistableHeaders: checksum ? new Set(["x-amz-checksum-sha256"]) : undefined,
    });
    const headers: Record<string, string> = { "content-length": String(opts.contentLength) };
    if (opts.contentType) headers["content-type"] = opts.contentType;
    if (checksum) headers["x-amz-checksum-sha256"] = checksum;
    return { url, headers, expiresAt: new Date(this.#now().getTime() + opts.expiresInSec * 1000) };
  }

  async presignGet(key: string, opts: PresignGetOptions): Promise<string> {
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: opts.downloadName
        ? attachmentDisposition(opts.downloadName)
        : undefined,
      ResponseContentType: opts.contentType,
    });
    return getSignedUrl(this.client, cmd, { expiresIn: opts.expiresInSec });
  }
}
