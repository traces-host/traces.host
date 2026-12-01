import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadNerBackend } from "../src/index.js";
import { configureWasm, loadOrtRuntime, type OrtModule, wasmPathPrefix } from "../src/runtime.js";

type WasmEnv = { numThreads?: number; wasmPaths?: unknown; proxy?: boolean };

function fakeOrt(label: string, wasm?: WasmEnv): OrtModule & { label: string } {
  return {
    label,
    InferenceSession: { create: async () => ({}) },
    Tensor: class {} as unknown as OrtModule["Tensor"],
    ...(wasm ? { env: { wasm } } : {}),
  };
}

const failing = async (): Promise<unknown> => {
  throw new Error("Cannot find module 'onnxruntime_binding.node'");
};

describe("loadOrtRuntime", () => {
  it("auto prefers onnxruntime-node and never touches the WASM runtime when it loads", async () => {
    let webLoaded = false;
    const rt = await loadOrtRuntime({
      importOrtNode: async () => fakeOrt("node"),
      importOrtWeb: async () => {
        webLoaded = true;
        return fakeOrt("web", {});
      },
    });
    expect(rt?.kind).toBe("node");
    expect((rt?.ort as { label?: string } | undefined)?.label).toBe("node");
    expect(webLoaded).toBe(false);
  });

  it("auto falls back to onnxruntime-web when the native package fails to import", async () => {
    const wasm: WasmEnv = { numThreads: 0 };
    const rt = await loadOrtRuntime({
      importOrtNode: failing,
      importOrtWeb: async () => fakeOrt("web", wasm),
      resolveWasmDir: () => "/opt/ort/dist",
    });
    expect(rt?.kind).toBe("wasm");
    expect(wasm.numThreads).toBe(1);
    expect(wasm.proxy).toBe(false);
    expect(wasm.wasmPaths).toBe("file:///opt/ort/dist/");
  });

  it("accepts a module that only has a default export (CJS interop)", async () => {
    const rt = await loadOrtRuntime({ importOrtNode: async () => ({ default: fakeOrt("node") }) });
    expect(rt?.kind).toBe("node");
  });

  it("treats a module without InferenceSession/Tensor as unavailable", async () => {
    const rt = await loadOrtRuntime({
      importOrtNode: async () => ({ something: 1 }),
      importOrtWeb: async () => fakeOrt("web", {}),
      resolveWasmDir: () => null,
    });
    expect(rt?.kind).toBe("wasm");
  });

  it("node-only returns null when onnxruntime-node can't load", async () => {
    let webLoaded = false;
    const rt = await loadOrtRuntime({
      runtime: "node",
      importOrtNode: failing,
      importOrtWeb: async () => {
        webLoaded = true;
        return fakeOrt("web", {});
      },
    });
    expect(rt).toBeNull();
    expect(webLoaded).toBe(false);
  });

  it("wasm-only skips onnxruntime-node", async () => {
    let nodeLoaded = false;
    const rt = await loadOrtRuntime({
      runtime: "wasm",
      importOrtNode: async () => {
        nodeLoaded = true;
        return fakeOrt("node");
      },
      importOrtWeb: async () => fakeOrt("web", {}),
      resolveWasmDir: () => null,
    });
    expect(rt?.kind).toBe("wasm");
    expect(nodeLoaded).toBe(false);
  });

  it("returns null when neither runtime loads", async () => {
    expect(await loadOrtRuntime({ importOrtNode: failing, importOrtWeb: failing })).toBeNull();
  });

  it("an explicit wasmPaths override wins over the package lookup", async () => {
    const wasm: WasmEnv = {};
    let looked = false;
    await loadOrtRuntime({
      runtime: "wasm",
      importOrtWeb: async () => fakeOrt("web", wasm),
      wasmPaths: "/tmp/extracted/ort",
      wasmThreads: 2,
      resolveWasmDir: () => {
        looked = true;
        return "/elsewhere";
      },
    });
    expect(looked).toBe(false);
    expect(wasm.wasmPaths).toBe(`${pathToFileURL("/tmp/extracted/ort").href}/`);
    expect(wasm.numThreads).toBe(2);
  });

  it("leaves wasmPaths unset when the WASM files can't be located", () => {
    const wasm: WasmEnv = {};
    configureWasm(fakeOrt("web", wasm), { resolveWasmDir: () => null });
    expect(wasm.wasmPaths).toBeUndefined();
    expect(wasm.numThreads).toBe(1);
  });

  it("finds the installed onnxruntime-web dist directory by default", () => {
    const wasm: WasmEnv = {};
    configureWasm(fakeOrt("web", wasm), {});
    expect(String(wasm.wasmPaths)).toMatch(/^file:\/\/.*onnxruntime-web\/dist\/$/);
  });
});

describe("wasmPathPrefix", () => {
  it("turns paths into file URLs with a trailing slash and keeps URLs", () => {
    expect(wasmPathPrefix("/a/b")).toBe("file:///a/b/");
    expect(wasmPathPrefix("/a/b/")).toBe("file:///a/b/");
    expect(wasmPathPrefix("file:///x/y")).toBe("file:///x/y/");
    expect(wasmPathPrefix("https://cdn.example/ort/")).toBe("https://cdn.example/ort/");
  });
});

describe("loadNerBackend runtime option", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "redact-ner-rt-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns null before asking to download when no runtime loads", async () => {
    let asked = false;
    const backend = await loadNerBackend({
      model: "bert-base-ner",
      cacheDir: dir,
      importOrtNode: failing,
      importOrtWeb: failing,
      confirmDownload: async () => {
        asked = true;
        return false;
      },
      fetchImpl: async () => {
        throw new Error("network access in a test");
      },
    });
    expect(backend).toBeNull();
    expect(asked).toBe(false);
  });

  it("asks before downloading when only the WASM runtime loads", async () => {
    let asked = false;
    const backend = await loadNerBackend({
      model: "bert-base-ner",
      cacheDir: dir,
      importOrtNode: failing,
      importOrtWeb: async () => fakeOrt("web", {}),
      resolveWasmDir: () => null,
      confirmDownload: async () => {
        asked = true;
        return false;
      },
      fetchImpl: async () => {
        throw new Error("network access in a test");
      },
    });
    expect(backend).toBeNull();
    expect(asked).toBe(true);
  });
});
