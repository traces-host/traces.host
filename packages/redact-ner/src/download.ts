import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { NerModelFile, NerModelSpec } from "./specs.js";

/**
 * Model file cache: `<cacheDir>/<owner>--<repo>/<revision>/<path>`. Downloads are resumable
 * (`<file>.part` + HTTP Range), SHA-256 verified against pinned hashes, and moved into
 * place with an atomic rename. A `<file>.sha256` sidecar (hash, size, mtime) lets later
 * presence checks skip re-hashing unchanged files.
 */

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<Response>;

export function modelDir(spec: NerModelSpec, cacheDir: string): string {
  return join(cacheDir, spec.repo.replace("/", "--"), spec.revision);
}

export function fileUrl(spec: NerModelSpec, path: string): string {
  return `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${path}`;
}

async function sha256File(path: string, h = createHash("sha256")): Promise<string> {
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

interface Sidecar {
  sha256: string;
  size: number;
  mtimeMs: number;
}

/** True when the file exists with the expected size and hash (sidecar fast path). */
export async function fileVerified(path: string, f: NerModelFile): Promise<boolean> {
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(path);
  } catch {
    return false;
  }
  if (!st.isFile() || (f.bytes !== null && st.size !== f.bytes)) return false;
  if (!f.sha256) return true;
  try {
    const side = JSON.parse(await readFile(`${path}.sha256`, "utf8")) as Sidecar;
    if (side.sha256 === f.sha256 && side.size === st.size && side.mtimeMs === st.mtimeMs)
      return true;
  } catch {
    // no sidecar: hash below
  }
  const digest = await sha256File(path);
  if (digest !== f.sha256) return false;
  await writeFile(
    `${path}.sha256`,
    JSON.stringify({ sha256: digest, size: st.size, mtimeMs: st.mtimeMs } satisfies Sidecar),
  );
  return true;
}

export async function missingFiles(spec: NerModelSpec, cacheDir: string): Promise<NerModelFile[]> {
  const dir = modelDir(spec, cacheDir);
  const out: NerModelFile[] = [];
  for (const f of spec.files) if (!(await fileVerified(join(dir, f.path), f))) out.push(f);
  return out;
}

export class DownloadError extends Error {}

/** Downloads one file with resume + verification. `onBytes` receives newly written byte counts. */
export async function downloadFile(
  spec: NerModelSpec,
  f: NerModelFile,
  cacheDir: string,
  onBytes: (n: number) => void,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const dest = join(modelDir(spec, cacheDir), f.path);
  const part = `${dest}.part`;
  await mkdir(dirname(dest), { recursive: true });
  let have = 0;
  try {
    have = (await stat(part)).size;
  } catch {
    have = 0;
  }
  if (f.bytes !== null && have > f.bytes) {
    await rm(part, { force: true });
    have = 0;
  }
  const hash = createHash("sha256");
  if (have > 0) {
    await sha256Stream(part, hash);
    onBytes(have);
  }
  if (f.bytes === null || have < f.bytes) {
    const res = await fetchImpl(
      fileUrl(spec, f.path),
      have > 0 ? { headers: { Range: `bytes=${have}-` } } : undefined,
    );
    if (res.status === 200 && have > 0) {
      // Server ignored the range: restart from scratch.
      await rm(part, { force: true });
      onBytes(-have);
      have = 0;
      return downloadFile(spec, f, cacheDir, onBytes, async () => res);
    }
    if (res.status !== 200 && res.status !== 206)
      throw new DownloadError(`GET ${f.path}: HTTP ${res.status}`);
    if (!res.body) throw new DownloadError(`GET ${f.path}: empty body`);
    const out = createWriteStream(part, { flags: have > 0 ? "a" : "w" });
    const body = Readable.fromWeb(
      res.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
    );
    await pipeline(
      body,
      async function* (src) {
        for await (const chunk of src) {
          const b = chunk as Buffer;
          hash.update(b);
          onBytes(b.length);
          yield b;
        }
      },
      out,
    );
  }
  const digest = hash.digest("hex");
  const size = (await stat(part)).size;
  if ((f.bytes !== null && size !== f.bytes) || (f.sha256 !== null && digest !== f.sha256)) {
    await rm(part, { force: true });
    throw new DownloadError(`${f.path}: checksum/size mismatch (got ${size} bytes)`);
  }
  await rename(part, dest);
  const st = await stat(dest);
  await writeFile(
    `${dest}.sha256`,
    JSON.stringify({ sha256: digest, size: st.size, mtimeMs: st.mtimeMs } satisfies Sidecar),
  );
}

async function sha256Stream(path: string, h: ReturnType<typeof createHash>): Promise<void> {
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
}

export interface EnsureOptions {
  confirmDownload?: (spec: NerModelSpec, totalBytes: number | null) => Promise<boolean>;
  onProgress?: (downloaded: number, total: number | null) => void;
  fetchImpl?: FetchLike;
}

/** Ensures every file of `spec` is cached and verified. Returns false if the user declined. */
export async function ensureModelFiles(
  spec: NerModelSpec,
  cacheDir: string,
  opts: EnsureOptions = {},
): Promise<boolean> {
  const missing = await missingFiles(spec, cacheDir);
  if (missing.length === 0) return true;
  const total = missing.every((f) => f.bytes !== null)
    ? missing.reduce((n, f) => n + (f.bytes ?? 0), 0)
    : null;
  if (opts.confirmDownload && !(await opts.confirmDownload(spec, total))) return false;
  let done = 0;
  for (const f of missing) {
    await downloadFile(
      spec,
      f,
      cacheDir,
      (n) => {
        done += n;
        opts.onProgress?.(done, total);
      },
      opts.fetchImpl,
    );
  }
  return true;
}
