import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  type CreateExportRequest,
  ExportJob,
  type ReplacementMode,
  ROUTES,
} from "@traces-host/api-contract";
import { EXPORT_FORMATS, type ExportFormat, REPLACEMENT_MODES } from "@traces-host/format";
import { CliError, NetworkError } from "../api/errors.js";
import { defaultSleep } from "../core/auth.js";
import type { CliContext } from "../core/context.js";
import { formatBytes } from "../util/format.js";
import { StatusLine } from "../util/prompt.js";

export const EXPORT_POLL_MS = 2000;
export const EXPORT_TIMEOUT_MS = 15 * 60_000;

/** Accepts `https://traces.host/c/<id>[/...]`, `/c/<id>` or a bare collection id. */
export function parseCollectionId(input: string): string {
  const s = input.trim();
  let path = s;
  try {
    const u = new URL(s);
    path = u.pathname;
  } catch {}
  const m = /(?:^|\/)c\/([A-Za-z0-9_-]+)/.exec(path);
  if (m) return m[1]!;
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
  throw new CliError(`Not a collection URL or id: ${input}`);
}

export interface PullOptions {
  format?: string;
  /** "surrogates" (default, synthetic values) or "placeholders". */
  replacements?: string;
  out?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function runPull(ctx: CliContext, target: string, opts: PullOptions): Promise<string> {
  const collectionId = parseCollectionId(target);
  const format = (opts.format ?? "canonical") as ExportFormat;
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) {
    throw new CliError(`--format must be one of: ${EXPORT_FORMATS.join(", ")}`);
  }
  const replacements = (opts.replacements ?? "surrogates") as ReplacementMode;
  if (!(REPLACEMENT_MODES as readonly string[]).includes(replacements)) {
    throw new CliError(`--replacements must be one of: ${REPLACEMENT_MODES.join(", ")}`);
  }
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const status = new StatusLine();
  const req: CreateExportRequest = { collectionId, format, includeReasoning: true, replacements };
  status.start("Requesting export…");
  try {
    let job = await ctx.client.post(ROUTES.exports, req, { schema: ExportJob });
    const start = now();
    while (job.status === "queued" || job.status === "building") {
      if (now() - start > EXPORT_TIMEOUT_MS)
        throw new CliError(`Export ${job.id} is still building; try again later.`);
      status.update(`Building export (${job.status})…`);
      await sleep(EXPORT_POLL_MS);
      job = await ctx.client.get(ROUTES.export(job.id), { schema: ExportJob });
    }
    if (job.status !== "ready" || !job.downloadUrl) {
      throw new CliError(`Export ${job.status}${job.error ? `: ${job.error}` : ""}.`);
    }
    const date = new Date(now()).toISOString().slice(0, 10);
    const outPath = resolve(opts.out ?? `traces-host-${collectionId}-${date}.zip`);
    // Presigned bucket URL: never send our bearer token there.
    let res: Response;
    try {
      res = await ctx.client.fetch(job.downloadUrl, { redirect: "follow" });
    } catch (e) {
      throw new NetworkError(job.downloadUrl, e);
    }
    if (!res.ok || !res.body) throw new CliError(`Download failed (HTTP ${res.status}).`);
    const total = Number(res.headers.get("content-length")) || job.sizeBytes || null;
    let received = 0;
    const tmp = `${outPath}.part`;
    const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>);
    body.on("data", (chunk: Buffer) => {
      received += chunk.length;
      status.update(
        `Downloading ${formatBytes(received)}${total ? ` / ${formatBytes(total)} (${Math.floor((received / total) * 100)}%)` : ""}`,
      );
    });
    try {
      await pipeline(body, createWriteStream(tmp));
      await rename(tmp, outPath);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    status.stop();
    const excluded = job.excludedCount ? ` (${job.excludedCount} excluded by filters)` : "";
    process.stdout.write(
      `Saved ${job.traceCount ?? "?"} traces${excluded} to ${outPath} (${formatBytes(received)})\n`,
    );
    return outPath;
  } finally {
    status.stop();
  }
}
