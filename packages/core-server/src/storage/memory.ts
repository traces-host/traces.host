import { Readable } from "node:stream";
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
import { BlobNotFoundError, BucketNotFoundError } from "./blob-store.js";

interface Entry {
  body: Buffer;
  contentType: string | null;
  lastModified: Date;
}

/** In-memory BlobStore for tests. Presigned URLs use a fake `memory://` scheme. */
export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, Entry>();
  constructor(private readonly now: () => Date = () => new Date()) {}

  async put(key: string, body: Uint8Array | string, opts: PutOptions = {}): Promise<void> {
    this.objects.set(key, {
      body: Buffer.from(typeof body === "string" ? Buffer.from(body, "utf8") : body),
      contentType: opts.contentType ?? null,
      lastModified: this.now(),
    });
  }

  async putStream(key: string, body: Readable, opts: PutOptions = {}): Promise<{ size: number }> {
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    const buf = Buffer.concat(chunks);
    await this.put(key, buf, opts);
    return { size: buf.length };
  }

  async getStream(key: string): Promise<Readable> {
    const e = this.objects.get(key);
    if (!e) throw new BlobNotFoundError(key);
    // Emit in 64 KB slices to exercise streaming code paths.
    const body = e.body;
    return Readable.from(
      (function* () {
        for (let i = 0; i < body.length; i += 65_536) yield body.subarray(i, i + 65_536);
      })(),
    );
  }

  async getBytes(key: string): Promise<Buffer> {
    const e = this.objects.get(key);
    if (!e) throw new BlobNotFoundError(key);
    return Buffer.from(e.body);
  }

  async head(key: string): Promise<BlobHead | null> {
    const e = this.objects.get(key);
    return e
      ? { key, size: e.body.length, contentType: e.contentType, lastModified: e.lastModified }
      : null;
  }

  /** Tests set this to make deletes of matching keys fail (the object stays). */
  failDeletes: ((key: string) => boolean) | null = null;

  #deleteOne(key: string): void {
    if (this.failDeletes?.(key)) throw new Error(`simulated delete failure: ${key}`);
    this.objects.delete(key);
  }

  async delete(key: string): Promise<void> {
    this.#deleteOne(key);
  }

  async deleteMany(keys: string[]): Promise<void> {
    const { failed } = await this.deleteManyBestEffort(keys);
    if (failed.length > 0)
      throw new Error(`Failed to delete ${failed.length} objects (first: ${failed[0]?.key})`);
  }

  async deleteManyBestEffort(keys: string[]): Promise<{ failed: FailedBlobDelete[] }> {
    const failed: FailedBlobDelete[] = [];
    for (const key of new Set(keys)) {
      try {
        this.#deleteOne(key);
      } catch (err) {
        failed.push({ key, error: (err as Error).message });
      }
    }
    return { failed };
  }

  async list(prefix: string): Promise<ListedBlob[]> {
    return [...this.objects.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, e]) => ({ key, size: e.body.length, lastModified: e.lastModified }));
  }

  async presignPut(key: string, opts: PresignPutOptions): Promise<PresignedPut> {
    const expiresAt = new Date(this.now().getTime() + opts.expiresInSec * 1000);
    const headers: Record<string, string> = { "content-length": String(opts.contentLength) };
    if (opts.contentType) headers["content-type"] = opts.contentType;
    if (opts.sha256Hex)
      headers["x-amz-checksum-sha256"] = Buffer.from(opts.sha256Hex, "hex").toString("base64");
    return {
      url: `memory://bucket/${encodeURI(key)}?op=put&expires=${expiresAt.getTime()}`,
      headers,
      expiresAt,
    };
  }

  async presignGet(key: string, opts: PresignGetOptions): Promise<string> {
    const expires = this.now().getTime() + opts.expiresInSec * 1000;
    const name = opts.downloadName ? `&filename=${encodeURIComponent(opts.downloadName)}` : "";
    return `memory://bucket/${encodeURI(key)}?op=get&expires=${expires}${name}`;
  }

  /** Tests flip this to simulate a deleted bucket. */
  missing = false;

  async ping(): Promise<void> {
    if (this.missing) throw new BucketNotFoundError("memory");
  }

  /** Test helper: key list. */
  keys(): string[] {
    return [...this.objects.keys()].sort();
  }
}
