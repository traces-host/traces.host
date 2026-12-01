/**
 * ONNX runtime selection. `onnxruntime-node` (native) is preferred; `onnxruntime-web` (WASM, same
 * InferenceSession/Tensor API) is the fallback for hosts where the native addon can't load, such as
 * a compiled Bun binary, which can't load onnxruntime-node's sibling shared library
 * (oven-sh/bun#44063).
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type NerRuntime = "auto" | "node" | "wasm";

/** The subset of the onnxruntime API both packages share and the loader uses. */
export interface OrtModule {
  InferenceSession: {
    create(model: string | Uint8Array, options?: Record<string, unknown>): Promise<unknown>;
  };
  Tensor: new (type: "int64", data: BigInt64Array, dims: readonly number[]) => unknown;
  env?: { wasm?: { numThreads?: number; wasmPaths?: unknown; proxy?: boolean } };
}

export interface LoadedRuntime {
  kind: "node" | "wasm";
  ort: OrtModule;
}

export interface RuntimeOptions {
  /** Default "auto": onnxruntime-node when it loads, otherwise onnxruntime-web. */
  runtime?: NerRuntime;
  /**
   * onnxruntime-web only: directory (absolute path or file:// URL) holding
   * `ort-wasm-simd-threaded.mjs` and `.wasm`. Default: the installed package's `dist` directory.
   * A compiled binary passes the directory it extracted those files to.
   */
  wasmPaths?: string;
  /** onnxruntime-web only: WASM threads. Default 1 (worker threads are not reliable in Bun). */
  wasmThreads?: number;
  /** Test hooks: module loaders. */
  importOrtNode?: () => Promise<unknown>;
  importOrtWeb?: () => Promise<unknown>;
  /** Test hook: the default WASM directory lookup. */
  resolveWasmDir?: () => string | null;
}

/** The WASM binary the Node build of onnxruntime-web loads (next to `ort-wasm-simd-threaded.mjs`). */
export const ORT_WASM_FILE = "ort-wasm-simd-threaded.wasm";

function asOrt(mod: unknown): OrtModule | null {
  if (!mod || typeof mod !== "object") return null;
  const m = mod as Partial<OrtModule> & { default?: Partial<OrtModule> };
  const ort = m.InferenceSession ? m : m.default;
  if (!ort?.InferenceSession || !ort.Tensor) return null;
  return ort as OrtModule;
}

async function tryImport(load: () => Promise<unknown>): Promise<OrtModule | null> {
  try {
    return asOrt(await load());
  } catch {
    return null;
  }
}

/** Finds onnxruntime-web's `dist` directory (where the WASM files live), or null. */
export function defaultWasmDir(): string | null {
  const candidates: Array<() => string> = [
    () => fileURLToPath(import.meta.resolve("onnxruntime-web")),
    () => createRequire(import.meta.url).resolve("onnxruntime-web"),
  ];
  for (const candidate of candidates) {
    try {
      const dir = dirname(candidate());
      if (existsSync(join(dir, ORT_WASM_FILE))) return dir;
    } catch {
      // try the next strategy
    }
  }
  return null;
}

/** `env.wasm.wasmPaths` prefix: a URL ending in `/` (file URLs work for both import and fs reads). */
export function wasmPathPrefix(dir: string): string {
  if (/^(file|https?):/i.test(dir)) return dir.endsWith("/") ? dir : `${dir}/`;
  const href = pathToFileURL(resolve(dir)).href;
  return href.endsWith("/") ? href : `${href}/`;
}

/** Applies the Node/Bun settings onnxruntime-web needs before its first session is created. */
export function configureWasm(ort: OrtModule, opts: RuntimeOptions): void {
  const wasm = ort.env?.wasm;
  if (!wasm) return;
  wasm.numThreads = opts.wasmThreads ?? 1;
  wasm.proxy = false;
  const dir = opts.wasmPaths ?? (opts.resolveWasmDir ?? defaultWasmDir)();
  if (dir) wasm.wasmPaths = wasmPathPrefix(dir);
}

/**
 * Imports an optional package by name at runtime. The specifier goes through a variable so
 * bundlers (the CLI's tsdown build, agent-core's bundle, Bun's compiler in the Traces Code fork)
 * leave the import alone instead of failing to resolve or inlining a native package.
 */
export function importOptional<T>(specifier: string): Promise<T> {
  return import(specifier) as Promise<T>;
}

/**
 * Loads the ONNX runtime. `auto` tries onnxruntime-node first and falls back to onnxruntime-web
 * only when the native package fails to import, so hosts where it loads behave exactly as before.
 * Returns null when no runtime can be loaded.
 */
export async function loadOrtRuntime(opts: RuntimeOptions = {}): Promise<LoadedRuntime | null> {
  const runtime = opts.runtime ?? "auto";
  if (runtime !== "wasm") {
    const ort = await tryImport(
      opts.importOrtNode ??
        (() => importOptional<typeof import("onnxruntime-node")>("onnxruntime-node")),
    );
    if (ort) return { kind: "node", ort };
    if (runtime === "node") return null;
  }
  const ort = await tryImport(
    opts.importOrtWeb ??
      (() => importOptional<typeof import("onnxruntime-web")>("onnxruntime-web")),
  );
  if (!ort) return null;
  configureWasm(ort, opts);
  return { kind: "wasm", ort };
}
