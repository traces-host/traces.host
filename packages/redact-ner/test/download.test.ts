import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DownloadError,
  ensureModelFiles,
  type FetchLike,
  fileUrl,
  fileVerified,
  missingFiles,
  modelDir,
} from "../src/download.js";
import type { NerModelSpec } from "../src/specs.js";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "redact-ner-dl-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function fixture(sizes: number[]) {
  const blobs = sizes.map((n) => new Uint8Array(randomBytes(n)));
  const spec: NerModelSpec = {
    id: "bert-base-ner",
    repo: "example/tiny-model",
    revision: "0123456789abcdef0123456789abcdef01234567",
    files: blobs.map((b, i) => ({
      path: i === 0 ? "config.json" : `onnx/model_${i}.onnx`,
      sha256: sha(b),
      bytes: b.length,
    })),
  };
  return { spec, blobs };
}

interface Req {
  url: string;
  range?: string;
}

/** In-memory HF server: honours Range unless `ignoreRange`; `chunk` splits bodies. */
function server(
  spec: NerModelSpec,
  blobs: Uint8Array[],
  opts: { ignoreRange?: boolean; corrupt?: boolean; status?: number } = {},
) {
  const reqs: Req[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const range = init?.headers?.Range;
    reqs.push({ url, range });
    if (opts.status) return new Response("nope", { status: opts.status });
    const i = spec.files.findIndex((f) => fileUrl(spec, f.path) === url);
    if (i < 0) return new Response("missing", { status: 404 });
    let body = blobs[i]!;
    if (opts.corrupt) {
      body = body.slice();
      body[0] = body[0]! ^ 0xff;
    }
    const m = range && !opts.ignoreRange ? /^bytes=(\d+)-$/.exec(range) : null;
    if (m) return new Response(body.slice(Number(m[1])), { status: 206 });
    return new Response(body, { status: 200 });
  };
  return { fetchImpl, reqs };
}

describe("model downloader", () => {
  it("downloads, verifies, writes sidecars and reports progress", async () => {
    const { spec, blobs } = fixture([300, 70_000]);
    const { fetchImpl, reqs } = server(spec, blobs);
    const progress: [number, number | null][] = [];
    let asked: number | null | undefined;
    const ok = await ensureModelFiles(spec, dir, {
      fetchImpl,
      confirmDownload: async (_s, total) => {
        asked = total;
        return true;
      },
      onProgress: (d, t) => progress.push([d, t]),
    });
    expect(ok).toBe(true);
    expect(asked).toBe(70_300);
    expect(progress.at(-1)).toEqual([70_300, 70_300]);
    expect(reqs.map((r) => r.url)).toEqual(
      spec.files.map(
        (f) => `https://huggingface.co/example/tiny-model/resolve/${spec.revision}/${f.path}`,
      ),
    );
    const base = modelDir(spec, dir);
    expect(base).toBe(join(dir, "example--tiny-model", spec.revision));
    expect(new Uint8Array(await readFile(join(base, spec.files[1]!.path)))).toEqual(blobs[1]);
    expect(existsSync(join(base, `${spec.files[1]!.path}.part`))).toBe(false);
    expect(
      JSON.parse(await readFile(join(base, `${spec.files[1]!.path}.sha256`), "utf8")).sha256,
    ).toBe(spec.files[1]!.sha256);
    expect(await missingFiles(spec, dir)).toEqual([]);
    // Second call is a no-op: nothing fetched, no confirmation asked.
    const again = server(spec, blobs);
    expect(
      await ensureModelFiles(spec, dir, {
        fetchImpl: again.fetchImpl,
        confirmDownload: async () => false,
      }),
    ).toBe(true);
    expect(again.reqs).toEqual([]);
  });

  it("resumes a partial download with an HTTP Range request", async () => {
    const { spec, blobs } = fixture([50_000]);
    const part = join(modelDir(spec, dir), `${spec.files[0]!.path}.part`);
    await mkdir(dirname(part), { recursive: true });
    await writeFile(part, blobs[0]!.slice(0, 20_000));
    const { fetchImpl, reqs } = server(spec, blobs);
    const progress: number[] = [];
    await ensureModelFiles(spec, dir, { fetchImpl, onProgress: (d) => progress.push(d) });
    expect(reqs[0]!.range).toBe("bytes=20000-");
    expect(progress[0]).toBe(20_000);
    expect(progress.at(-1)).toBe(50_000);
    expect(await fileVerified(join(modelDir(spec, dir), spec.files[0]!.path), spec.files[0]!)).toBe(
      true,
    );
  });

  it("restarts when the server ignores the Range header", async () => {
    const { spec, blobs } = fixture([40_000]);
    const part = join(modelDir(spec, dir), `${spec.files[0]!.path}.part`);
    await mkdir(dirname(part), { recursive: true });
    await writeFile(part, blobs[0]!.slice(0, 10_000));
    const { fetchImpl } = server(spec, blobs, { ignoreRange: true });
    const progress: number[] = [];
    await ensureModelFiles(spec, dir, { fetchImpl, onProgress: (d) => progress.push(d) });
    expect(progress.at(-1)).toBe(40_000);
    expect(await missingFiles(spec, dir)).toEqual([]);
  });

  it("discards an oversized partial file", async () => {
    const { spec, blobs } = fixture([1_000]);
    const part = join(modelDir(spec, dir), `${spec.files[0]!.path}.part`);
    await mkdir(dirname(part), { recursive: true });
    await writeFile(part, new Uint8Array(5_000));
    const { fetchImpl, reqs } = server(spec, blobs);
    await ensureModelFiles(spec, dir, { fetchImpl });
    expect(reqs[0]!.range).toBeUndefined();
    expect(await missingFiles(spec, dir)).toEqual([]);
  });

  it("rejects a checksum mismatch and leaves nothing behind", async () => {
    const { spec, blobs } = fixture([2_000]);
    const { fetchImpl } = server(spec, blobs, { corrupt: true });
    await expect(ensureModelFiles(spec, dir, { fetchImpl })).rejects.toBeInstanceOf(DownloadError);
    const dest = join(modelDir(spec, dir), spec.files[0]!.path);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it("surfaces HTTP errors", async () => {
    const { spec, blobs } = fixture([10]);
    const { fetchImpl } = server(spec, blobs, { status: 503 });
    await expect(ensureModelFiles(spec, dir, { fetchImpl })).rejects.toThrow(/HTTP 503/);
  });

  it("returns false without fetching when the user declines", async () => {
    const { spec, blobs } = fixture([10]);
    const { fetchImpl, reqs } = server(spec, blobs);
    expect(
      await ensureModelFiles(spec, dir, { fetchImpl, confirmDownload: async () => false }),
    ).toBe(false);
    expect(reqs).toEqual([]);
  });

  it("detects a cached file that was modified after verification", async () => {
    const { spec, blobs } = fixture([4_096]);
    await ensureModelFiles(spec, dir, { fetchImpl: server(spec, blobs).fetchImpl });
    const dest = join(modelDir(spec, dir), spec.files[0]!.path);
    const tampered = blobs[0]!.slice();
    tampered[100] = tampered[100]! ^ 1;
    await writeFile(dest, tampered);
    const later = new Date(Date.now() + 5_000);
    await utimes(dest, later, later);
    expect(await fileVerified(dest, spec.files[0]!)).toBe(false);
    expect((await missingFiles(spec, dir)).map((f) => f.path)).toEqual([spec.files[0]!.path]);
  });
});
