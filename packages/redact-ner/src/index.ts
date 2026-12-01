import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { NerBackend } from "@traces-host/redact";
import { createNerBackend, type SessionLike, type TensorLike } from "./backend.js";
import { parseCalibration, ZERO_BIASES } from "./decode.js";
import { ensureModelFiles, type FetchLike, missingFiles, modelDir } from "./download.js";
import { importOptional, loadOrtRuntime, type RuntimeOptions } from "./runtime.js";
import { MODELS, modelSpec, type NerModelFile, type NerModelSpec } from "./specs.js";

export {
  type BackendParts,
  createNerBackend,
  type SessionLike,
  type TensorLike,
  type TokenizerLike,
} from "./backend.js";
export { DownloadError } from "./download.js";
export {
  configureWasm,
  defaultWasmDir,
  type LoadedRuntime,
  loadOrtRuntime,
  type NerRuntime,
  ORT_WASM_FILE,
  type OrtModule,
  type RuntimeOptions,
  wasmPathPrefix,
} from "./runtime.js";
export type { NerModelFile, NerModelSpec };
export { modelSpec };

export interface LoadNerOptions extends RuntimeOptions {
  model: NerModelSpec["id"];
  cacheDir: string;
  /** Called before downloading weights; return false to abort. */
  confirmDownload?: (spec: NerModelSpec, totalBytes: number | null) => Promise<boolean>;
  onProgress?: (downloaded: number, total: number | null) => void;
  /** Test hook / proxy support. Defaults to global fetch. */
  fetchImpl?: FetchLike;
}

/**
 * Loads a local NER backend (onnxruntime + @huggingface/tokenizers). The runtime follows
 * `runtime` (default "auto": onnxruntime-node, else onnxruntime-web/WASM). Downloads and
 * verifies the model on first use (after `confirmDownload`). Returns null when no runtime can
 * load on this platform or the user declines the download; throws on download/verification
 * failures.
 */
export async function loadNerBackend(opts: LoadNerOptions): Promise<NerBackend | null> {
  const def = MODELS[opts.model];
  if (!def) throw new Error(`unknown NER model: ${String(opts.model)}`);
  const rt = await loadOrtRuntime(opts);
  if (!rt) return null;
  const { ort } = rt;
  const ok = await ensureModelFiles(def, opts.cacheDir, {
    confirmDownload: opts.confirmDownload
      ? (_spec, total) => opts.confirmDownload!(modelSpec(def.id), total)
      : undefined,
    onProgress: opts.onProgress,
    fetchImpl: opts.fetchImpl,
  });
  if (!ok) return null;
  const dir = modelDir(def, opts.cacheDir);
  const { Tokenizer } =
    await importOptional<typeof import("@huggingface/tokenizers")>("@huggingface/tokenizers");
  const tokenizerJson = JSON.parse(await readFile(join(dir, def.tokenizer), "utf8")) as object;
  const tokenizerConfig = JSON.parse(
    await readFile(join(dir, def.tokenizerConfig), "utf8"),
  ) as object;
  const tokenizer = new Tokenizer(tokenizerJson, tokenizerConfig);
  const biases = def.calibration
    ? parseCalibration(JSON.parse(await readFile(join(dir, def.calibration), "utf8")))
    : ZERO_BIASES;
  let session: unknown;
  try {
    if (rt.kind === "node") {
      session = await ort.InferenceSession.create(join(dir, def.model), {
        executionProviders: ["cpu"],
        graphOptimizationLevel: "all",
      });
    } else {
      // onnxruntime-web doesn't resolve paths next to the model: pass the graph's bytes and
      // mount its external weights file (if any) under the name the graph references.
      const external = def.files.filter(
        (f) => f.path !== def.model && f.path.startsWith(def.model),
      );
      session = await ort.InferenceSession.create(
        new Uint8Array(await readFile(join(dir, def.model))),
        {
          executionProviders: ["wasm"],
          graphOptimizationLevel: "all",
          ...(external.length
            ? {
                externalData: external.map((f) => ({
                  path: basename(f.path),
                  data: join(dir, f.path),
                })),
              }
            : {}),
        },
      );
    }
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
