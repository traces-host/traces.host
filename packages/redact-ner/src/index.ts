import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { NerBackend } from "@traces-host/redact";
import { createNerBackend, type SessionLike, type TensorLike } from "./backend.js";
import { parseCalibration, ZERO_BIASES } from "./decode.js";
import { ensureModelFiles, type FetchLike, missingFiles, modelDir } from "./download.js";
import { MODELS, modelSpec, type NerModelFile, type NerModelSpec } from "./specs.js";

export {
  type BackendParts,
  createNerBackend,
  type SessionLike,
  type TensorLike,
  type TokenizerLike,
} from "./backend.js";
export { DownloadError } from "./download.js";
export type { NerModelFile, NerModelSpec };
export { modelSpec };

export interface LoadNerOptions {
  model: NerModelSpec["id"];
  cacheDir: string;
  /** Called before downloading weights; return false to abort. */
  confirmDownload?: (spec: NerModelSpec, totalBytes: number | null) => Promise<boolean>;
  onProgress?: (downloaded: number, total: number | null) => void;
  /** Test hook / proxy support. Defaults to global fetch. */
  fetchImpl?: FetchLike;
}

type Ort = typeof import("onnxruntime-node");

async function loadOrt(): Promise<Ort | null> {
  try {
    const ort = (await import("onnxruntime-node")) as Ort & { default?: Ort };
    const mod = ort.InferenceSession ? ort : ort.default;
    if (!mod?.InferenceSession || !mod.Tensor) return null;
    return mod;
  } catch {
    return null;
  }
}

/**
 * Loads a local NER backend (onnxruntime-node + @huggingface/tokenizers). Downloads and
 * verifies the model on first use (after `confirmDownload`). Returns null when
 * onnxruntime-node cannot load on this platform or the user declines the download;
 * throws on download/verification failures.
 */
export async function loadNerBackend(opts: LoadNerOptions): Promise<NerBackend | null> {
  const def = MODELS[opts.model];
  if (!def) throw new Error(`unknown NER model: ${String(opts.model)}`);
  const ort = await loadOrt();
  if (!ort) return null;
  const ok = await ensureModelFiles(def, opts.cacheDir, {
    confirmDownload: opts.confirmDownload
      ? (_spec, total) => opts.confirmDownload!(modelSpec(def.id), total)
      : undefined,
    onProgress: opts.onProgress,
    fetchImpl: opts.fetchImpl,
  });
  if (!ok) return null;
  const dir = modelDir(def, opts.cacheDir);
  const { Tokenizer } = await import("@huggingface/tokenizers");
  const tokenizerJson = JSON.parse(await readFile(join(dir, def.tokenizer), "utf8")) as object;
  const tokenizerConfig = JSON.parse(
    await readFile(join(dir, def.tokenizerConfig), "utf8"),
  ) as object;
  const tokenizer = new Tokenizer(tokenizerJson, tokenizerConfig);
  const biases = def.calibration
    ? parseCalibration(JSON.parse(await readFile(join(dir, def.calibration), "utf8")))
    : ZERO_BIASES;
  let session: Awaited<ReturnType<Ort["InferenceSession"]["create"]>>;
  try {
    session = await ort.InferenceSession.create(join(dir, def.model), {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
    });
  } catch {
    // Native runtime present but unable to run this graph (unsupported ops / CPU features).
    return null;
  }
  return createNerBackend({
    def,
    tokenizer,
    session: session as unknown as SessionLike,
    tensor: (data, dims) => new ort.Tensor("int64", data, dims) as unknown as TensorLike,
    biases,
  });
}

/** True when every file of the model is present in `cacheDir` with the pinned size/hash. */
export async function isNerModelCached(
  model: NerModelSpec["id"],
  cacheDir: string,
): Promise<boolean> {
  const def = MODELS[model];
  if (!def) return false;
  return (await missingFiles(def, cacheDir)).length === 0;
}

/**
 * Bytes still to download for the model (0 when cached), or null when a missing file has no
 * pinned size.
 */
export async function nerModelMissingBytes(
  model: NerModelSpec["id"],
  cacheDir: string,
): Promise<number | null> {
  const def = MODELS[model];
  if (!def) return null;
  let total = 0;
  for (const f of await missingFiles(def, cacheDir)) {
    if (f.bytes === null) return null;
    total += f.bytes;
  }
  return total;
}
