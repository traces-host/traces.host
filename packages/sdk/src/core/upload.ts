import { promisify } from "node:util";
import { gzip as gzipCb } from "node:zlib";
import {
  CompleteUploadResponse,
  type CreateUploadRequest,
  CreateUploadResponse,
  type RiskFlag,
  ROUTES,
  TraceDetail,
  type TraceStatus,
} from "@traces-host/api-contract";
import type { ApiClient } from "../api/client.js";
import { NetworkError, TracesError } from "../api/errors.js";
import { sha256Hex } from "../util/hash.js";
import { debug } from "../util/log.js";
import {
  nerPartial,
  nerRequiredForPublish,
  type PreparedTrace,
  strengthInfo,
} from "./redaction.js";
import type { LocalState, StateStore, UploadRecord } from "./state.js";

const gzip = promisify(gzipCb);

export const PUT_CHUNK_BYTES = 64 * 1024;
export const POLL_INTERVAL_MS = 2000;
export const POLL_TIMEOUT_MS = 120_000;
export const UPLOAD_CONCURRENCY = 3;
const PENDING_STATUSES: TraceStatus[] = ["uploading", "processing"];

export type UploadPhase = "compress" | "create" | "upload" | "complete" | "processing" | "done";

export interface UploadProgress {
  phase: UploadPhase;
  /** 0..1 within the whole upload (weighted). */
  fraction: number;
  bytesSent?: number;
  bytesTotal?: number;
}

export interface UploadResult {
  traceId: string;
  status: TraceStatus;
  url: string;
  isUpdate: boolean;
  /** The server didn't finish processing within the poll timeout. */
  timedOut: boolean;
  /** Blocked from publishing (set only by the retired server verification pass on older traces). */
  blocked: boolean;
  lastError: string | null;
  riskFlags: RiskFlag[];
  /**
   * Collection the trace goes into once processed (null: none requested). `collectionIgnored`:
   * the server did not acknowledge it (too old for uploading into collections).
   */
  collectionId?: string | null;
  collectionIgnored?: boolean;
}

export class BlockedTraceError extends TracesError {
  override name = "BlockedTraceError";
  constructor(sessionKey: string) {
    super(
      `Refusing to upload ${sessionKey}: redaction verification found values that could not be removed.`,
    );
  }
}

/** Why publishing needs name detection: `partial` means it ran but didn't cover the trace. */
type NerRequiredStatus = PreparedTrace["nerStatus"] | "failed" | "partial";

function nerRequiredMessage(
  p: Pick<PreparedTrace, "sessionKey" | "nerStatus" | "nerStrength" | "report">,
): { message: string; status: NerRequiredStatus } {
  const loaded = p.nerStatus === "loaded";
  const failed = loaded && p.report.riskFlags.some((f) => f.code === "ner_failed");
  if (loaded && !failed && nerPartial(p))
    return {
      status: "partial",
      message:
        `Not publishing ${p.sessionKey}: it has more text than name detection scans (about 2 MB), so part of it ` +
        "was checked by rules only and names of people and organizations may remain there. Upload it as a " +
        "private draft and review it on traces.host, or pass --allow-partial-ner to publish it anyway.",
    };
  const info = strengthInfo(p.nerStrength);
  const models = info.models.map((m) => `${m.name} (~${m.approxMb} MB)`).join(" and ");
  const what =
    p.nerStatus === "unavailable"
      ? "local name detection can't run on this computer (see `traces doctor`)"
      : loaded
        ? "name detection failed while redacting it"
        : p.nerStatus === "declined"
          ? `you declined downloading the ${info.strength}-strength name detector, ${models}`
          : p.nerStatus === "disabled"
            ? "name detection was skipped"
            : `the ${info.strength}-strength name detector, ${models}, isn't downloaded`;
  const fix =
    p.nerStatus === "unavailable" || loaded
      ? "Upload it as a private draft and review it on traces.host, or pass --no-ner to publish without name detection."
      : "Pass --download-ner (or run the command in a terminal) to download it, upload a private draft instead, " +
        "or pass --no-ner to publish without name detection.";
  return {
    status: loaded ? "failed" : p.nerStatus,
    message: `Not publishing ${p.sessionKey}: ${what}, so names of people and organizations may remain. ${fix}`,
  };
}

/**
 * Publishing was refused because name detection (NER) didn't run on the trace and the user didn't
 * turn it off on purpose (decision 4 in docs/plans/BETA_READINESS_PLAN.md), or because the trace
 * had more text than NER scans and the user didn't accept that
 * (docs/plans/PRODUCTION_READINESS_PLAN.md §R20). Drafts are allowed.
 */
export class NerRequiredForPublishError extends TracesError {
  override name = "NerRequiredForPublishError";
  readonly sessionKey: string;
  readonly nerStatus: NerRequiredStatus;
  constructor(p: Pick<PreparedTrace, "sessionKey" | "nerStatus" | "nerStrength" | "report">) {
    const { message, status } = nerRequiredMessage(p);
    super(message);
    this.sessionKey = p.sessionKey;
    this.nerStatus = status;
  }
}

/**
 * Whether `prev` was uploaded from the same session content redacted the same way as `p`: both
 * `sourceSha256` and `redactionFingerprint` match. A record without a fingerprint (written by an
 * older CLI) never matches.
 */
export function sameUploadContent(
  prev: Pick<UploadRecord, "sourceSha256" | "redactionFingerprint">,
  p: Pick<PreparedTrace, "sourceSha256" | "redactionFingerprint">,
): boolean {
  return (
    prev.sourceSha256 !== undefined &&
    prev.sourceSha256 === p.sourceSha256 &&
    prev.redactionFingerprint !== undefined &&
    prev.redactionFingerprint === p.redactionFingerprint
  );
}

/**
 * The earlier upload that uploading `p` again would only repeat, or null when it should be
 * uploaded. A session counts as unchanged when its unredacted content and the redaction settings
 * match the last upload (`sameUploadContent`), unless `force`, or unless publishing and the last
 * upload was only a draft.
 */
export function unchangedUpload(
  p: Pick<PreparedTrace, "keyHash" | "sourceSha256" | "redactionFingerprint">,
  state: LocalState,
  opts: { publish: boolean; force?: boolean },
): UploadRecord | null {
  const prev = state.uploads[p.keyHash];
  if (!prev || opts.force || !sameUploadContent(prev, p)) return null;
  if (opts.publish && !prev.published) return null;
  return prev;
}

export interface UploadDeps {
  client: ApiClient;
  state: StateStore;
  publish: boolean;
  /** Add the processed trace to this collection (you must own or contribute to it). */
  collectionId?: string | null;
  onProgress?: (p: UploadProgress) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface GzippedBody {
  body: Buffer;
  sha256: string;
}

export async function gzipBody(json: string): Promise<GzippedBody> {
  const body = await gzip(Buffer.from(json, "utf8"), { level: 9 });
  return { body, sha256: sha256Hex(body) };
}

function progressFor(phase: UploadPhase, within = 0): number {
  const weights: Record<UploadPhase, [number, number]> = {
    compress: [0, 0.05],
    create: [0.05, 0.1],
    upload: [0.1, 0.85],
    complete: [0.85, 0.9],
    processing: [0.9, 0.99],
    done: [1, 1],
  };
  const [a, b] = weights[phase];
  return a + (b - a) * Math.max(0, Math.min(1, within));
}

/** PUTs the body to the presigned URL with exactly the returned headers, streaming for progress. */
async function putPresigned(
  client: ApiClient,
  url: string,
  headers: Record<string, string>,
  body: Buffer,
  onBytes: (sent: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  let attempt = 0;
  while (true) {
    attempt++;
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= body.length) {
          controller.close();
          return;
        }
        const end = Math.min(offset + PUT_CHUNK_BYTES, body.length);
        controller.enqueue(new Uint8Array(body.buffer, body.byteOffset + offset, end - offset));
        offset = end;
        onBytes(offset);
      },
    });
    let res: Response;
    try {
      res = await client.fetch(url, {
        method: "PUT",
        headers,
        body: stream,
        duplex: "half",
        signal,
      } as RequestInit);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt < 3) {
        debug("PUT failed, retrying:", (err as Error).message);
        continue;
      }
      throw new NetworkError(url, err);
    }
    if (res.ok) {
      await res.arrayBuffer().catch(() => {});
      return;
    }
    const text = await res.text().catch(() => "");
    if (res.status >= 500 && attempt < 3) continue;
    debug("PUT error body:", text.slice(0, 500));
    throw new TracesError(`Uploading to storage failed (HTTP ${res.status}).`);
  }
}

/**
 * Uploads one prepared (redacted) trace: gzip → sha256 → POST /uploads → PUT → complete →
 * poll until processed → record local state.
 */
export async function uploadPrepared(p: PreparedTrace, deps: UploadDeps): Promise<UploadResult> {
  if (p.blocked) throw new BlockedTraceError(p.sessionKey);
  if (deps.publish && nerRequiredForPublish(p)) throw new NerRequiredForPublishError(p);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const report = (phase: UploadPhase, within = 0, extra: Partial<UploadProgress> = {}) =>
    deps.onProgress?.({ phase, fraction: progressFor(phase, within), ...extra });

  report("compress");
  const { body, sha256 } = await gzipBody(p.json);

  report("create");
  const req: CreateUploadRequest = {
    agent: p.ref.agent,
    sourceKeyHash: p.keyHash,
    sizeBytes: body.length,
    sha256,
    publish: deps.publish,
    ...(deps.collectionId ? { collectionId: deps.collectionId } : {}),
  };
  const created = await deps.client.post(ROUTES.uploads, req, {
    schema: CreateUploadResponse,
    signal: deps.signal,
  });

  report("upload", 0, { bytesSent: 0, bytesTotal: body.length });
  await putPresigned(
    deps.client,
    created.putUrl,
    created.putHeaders,
    body,
    (sent) => report("upload", sent / body.length, { bytesSent: sent, bytesTotal: body.length }),
    deps.signal,
  );

  report("complete");
  const done = await deps.client.post(
    ROUTES.completeUpload(created.uploadId),
    {},
    { schema: CompleteUploadResponse, signal: deps.signal },
  );
  const traceId = done.traceId ?? created.traceId;

  await deps.state.recordUpload(p.keyHash, {
    traceId,
    contentSha256: p.contentSha256,
    sourceSha256: p.sourceSha256,
    redactionFingerprint: p.redactionFingerprint,
    sourceMtimeMs: p.ref.mtimeMs,
    sourceSizeBytes: p.ref.sizeBytes,
    uploadedAt: new Date(now()).toISOString(),
    published: deps.publish,
  });

  // Poll until the worker has processed the upload.
  report("processing");
  const timeout = deps.pollTimeoutMs ?? POLL_TIMEOUT_MS;
  const start = now();
  let status: TraceStatus = done.status;
  let detail: TraceDetail | null = null;
  let timedOut = false;
  while (true) {
    try {
      detail = await deps.client.get(ROUTES.trace(traceId), {
        schema: TraceDetail,
        signal: deps.signal,
      });
      status = detail.status;
    } catch (err) {
      if (err instanceof NetworkError) debug("poll failed:", err.message);
      else throw err;
    }
    if (!PENDING_STATUSES.includes(status)) break;
    if (now() - start >= timeout) {
      timedOut = true;
      break;
    }
    report("processing", (now() - start) / timeout);
    await sleep(POLL_INTERVAL_MS);
  }

  const url =
    status === "published"
      ? deps.client.webUrl(`/t/${traceId}`)
      : deps.client.webUrl(`/drafts/${traceId}`);
  if (status === "published" || status === "draft") {
    await deps.state.update((s) => {
      const rec = s.uploads[p.keyHash];
      if (rec) rec.published = status === "published";
    });
  }
  report("done", 1);
  return {
    traceId,
    status,
    url,
    isUpdate: created.isUpdate,
    timedOut,
    blocked: detail?.blocked ?? false,
    lastError: detail?.lastError ?? null,
    riskFlags: detail?.riskFlags ?? [],
    collectionId: deps.collectionId ?? null,
    collectionIgnored: Boolean(deps.collectionId) && created.collectionId == null,
  };
}

/** Human summary of how an upload ended (`collectionRef`: owner/name it was uploaded into). */
export function describeResult(r: UploadResult, collectionRef?: string | null): string {
  const base = describeStatus(r);
  if (!r.collectionId) return base;
  const where = collectionRef ?? r.collectionId;
  if (r.collectionIgnored)
    return `${base} (not added to ${where}: this server doesn't support uploading into collections)`;
  if (r.timedOut) return `${base}; it will be added to ${where}`;
  if (r.status === "draft" || r.status === "published") return `${base} · added to ${where}`;
  return base;
}

function describeStatus(r: UploadResult): string {
  if (r.timedOut) return `still processing; check ${r.url}`;
  switch (r.status) {
    case "published":
      return `published: ${r.url}`;
    case "draft":
      return r.blocked
        ? `draft (blocked from publishing, review it): ${r.url}`
        : `draft ready for review: ${r.url}`;
    case "quarantined":
      return `quarantined pending moderator review; review it at ${r.url}`;
    case "failed":
      return `processing failed${r.lastError ? `: ${r.lastError}` : ""}`;
    default:
      return `${r.status}: ${r.url}`;
  }
}
