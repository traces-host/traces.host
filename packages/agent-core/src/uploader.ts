/**
 * Upload flow ported from the traces CLI (packages/cli/src/core/upload.ts): gzip → sha256 →
 * POST /uploads → presigned PUT → POST /uploads/:id/complete. Uploads are always private drafts
 * (never `publish: true`), and there's no processing poll: the next turn observes failures (a 409
 * while the previous upload is still processing is retried with backoff).
 */
import { promisify } from "node:util";
import { gzip as gzipCb } from "node:zlib";
import { sessionKey } from "@traces-host/agent-protocol";
import {
  CompleteUploadResponse,
  CreateUploadResponse,
  ROUTES,
  type TraceStatus,
} from "@traces-host/api-contract";
import type { TracesApi } from "./api.js";
import { ApiError, DetachedError, NetworkError } from "./errors.js";
import type { AgentLogger } from "./types.js";
import { sha256Hex } from "./util.js";
import { AGENT_ID } from "./version.js";

const gzip = promisify(gzipCb);

export const PUT_ATTEMPTS = 3;

export interface GzippedBody {
  body: Uint8Array;
  sha256: string;
}

export async function gzipBody(json: string): Promise<GzippedBody> {
  const buf = await gzip(Buffer.from(json, "utf8"), { level: 9 });
  const body = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  return { body, sha256: sha256Hex(body) };
}

export interface UploadInput {
  /** OpenCode session id; hashed into `sourceKeyHash` (same as the gateway's x-tc-session). */
  sessionId: string;
  /** Redacted canonical JSON. */
  json: string;
  signal?: AbortSignal;
}

export interface UploadResult {
  traceId: string;
  uploadId: string;
  status: TraceStatus;
  isUpdate: boolean;
}

export interface UploaderOptions {
  api: TracesApi;
  logger: AgentLogger;
  sleep?: (ms: number) => Promise<void>;
}

export class Uploader {
  constructor(private readonly opts: UploaderOptions) {}

  async upload(input: UploadInput): Promise<UploadResult> {
    const { api } = this.opts;
    const { body, sha256 } = await gzipBody(input.json);
    let created: CreateUploadResponse;
    try {
      created = await api.post(
        ROUTES.uploads,
        {
          agent: AGENT_ID,
          sourceKeyHash: await sessionKey(input.sessionId),
          sizeBytes: body.byteLength,
          sha256,
          publish: false,
        },
        { schema: CreateUploadResponse, signal: input.signal },
      );
    } catch (err) {
      // 403 on create: the trace was removed and can't be re-uploaded.
      if (err instanceof ApiError && err.status === 403) throw new DetachedError(err.message);
      throw err;
    }
    await this.#put(created.putUrl, created.putHeaders, body, input.signal);
    const done = await api.post(
      ROUTES.completeUpload(created.uploadId),
      {},
      { schema: CompleteUploadResponse, signal: input.signal },
    );
    return {
      traceId: done.traceId ?? created.traceId,
      uploadId: created.uploadId,
      status: done.status,
      isUpdate: created.isUpdate,
    };
  }

  /** PUTs the body with exactly the presigned headers; retries network errors and 5xx. */
  async #put(
    url: string,
    headers: Record<string, string>,
    body: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        // A sized body (not a stream) so every runtime sends the signed Content-Length.
        res = await this.opts.api.fetch(url, { method: "PUT", headers, body, signal });
      } catch (err) {
        if (signal?.aborted) throw err;
        if (attempt < PUT_ATTEMPTS) {
          this.opts.logger.debug("storage PUT failed, retrying", { error: String(err) });
          await sleep(500 * attempt);
          continue;
        }
        throw new NetworkError(url, err);
      }
      if (res.ok) {
        await res.arrayBuffer().catch(() => {});
        return;
      }
      const text = await res.text().catch(() => "");
      if (res.status >= 500 && attempt < PUT_ATTEMPTS) {
        await sleep(500 * attempt);
        continue;
      }
      this.opts.logger.debug("storage PUT error", { status: res.status, body: text.slice(0, 300) });
      // A fresh upload gets a new presigned URL, so the sync engine retries the whole flow.
      throw new ApiError(
        res.status,
        "storage_error",
        `Uploading to storage failed (HTTP ${res.status}).`,
        {
          retryable: true,
        },
      );
    }
  }
}
