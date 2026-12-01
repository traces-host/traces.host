import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NerBackend, NerEntity } from "@traces-host/redact";
import { modelSpec } from "@traces-host/redact-ner";
import { describe, expect, it, vi } from "vitest";
import { downloadQuestion } from "../src/commands/common.js";
import { STRENGTHS } from "../src/core/config.js";
import {
  combineNerBackends,
  loadNer,
  NER_MODELS,
  STRENGTH_INFO,
  strengthInfo,
} from "../src/core/redaction.js";
import { StateStore } from "../src/core/state.js";
import { tempDir } from "./helpers.js";

type NerModule = typeof import("@traces-host/redact-ner");
type ModelId = "bert-base-ner" | "privacy-filter";
type LoadOpts = {
  model: ModelId;
  confirmDownload?: (spec: unknown, total: number | null) => Promise<boolean>;
  onProgress?: (done: number, total: number | null) => void;
};

function backendFor(id: string): NerBackend {
  return { name: id, labels: ["person"], detect: async (texts) => texts.map(() => []) };
}

/** A fake redact-ner: `cached` lists the downloaded models; each missing one needs `bytes`. */
function fakeNerModule(
  cached: ModelId[],
  bytes: Record<ModelId, number | null> = { "bert-base-ner": 100, "privacy-filter": 900 },
) {
  const have = new Set(cached);
  const isNerModelCached = vi.fn(async (id: ModelId) => have.has(id));
  const nerModelMissingBytes = vi.fn(async (id: ModelId) => (have.has(id) ? 0 : bytes[id]));
  const loadNerBackend = vi.fn(async (o: LoadOpts): Promise<NerBackend | null> => {
    if (!have.has(o.model)) {
      if (!(await o.confirmDownload?.({}, bytes[o.model]))) return null;
      o.onProgress?.(bytes[o.model] ?? 0, bytes[o.model]);
      have.add(o.model);
    }
    return backendFor(o.model);
  });
  const mod = { isNerModelCached, nerModelMissingBytes, loadNerBackend } as unknown as NerModule;
  return { mod, isNerModelCached, nerModelMissingBytes, loadNerBackend };
}

describe("NER models and strengths", () => {
  it("maps small/large to the redact-ner models with sizes close to the pinned specs", () => {
    expect(NER_MODELS.small.id).toBe("bert-base-ner");
    expect(NER_MODELS.large.id).toBe("privacy-filter");
    for (const m of Object.values(NER_MODELS)) {
      const bytes = modelSpec(m.id).files.reduce((n, f) => n + (f.bytes ?? 0), 0);
      const mb = bytes / 1_000_000;
      // The prompt's "~N MB" stays within 10% of what is actually downloaded.
      expect(Math.abs(m.approxMb - mb) / mb).toBeLessThan(0.1);
    }
  });

  it("runs the small model at low strength and both models at high strength", () => {
    expect(Object.keys(STRENGTH_INFO).sort()).toEqual([...STRENGTHS].sort());
    expect(strengthInfo("low").models.map((m) => m.key)).toEqual(["small"]);
    expect(strengthInfo("high").models.map((m) => m.key)).toEqual(["small", "large"]);
  });

  it("asks once for the strength's missing models, warning about the large model's memory", () => {
    const low = downloadQuestion(strengthInfo("low"), [NER_MODELS.small], null, "/m");
    expect(low).toContain("Download the low-strength local NER model bert-base-NER (~110 MB");
    expect(low).not.toContain("memory");

    const both = downloadQuestion(
      strengthInfo("high"),
      [NER_MODELS.small, NER_MODELS.large],
      null,
      "/m",
    );
    expect(both).toContain(
      "Download the high-strength local NER models bert-base-NER and openai/privacy-filter (~1060 MB",
    );
    expect(both).toContain("Together they find");
    expect(both).toContain("4 GB of memory");

    const onlyLarge = downloadQuestion(strengthInfo("high"), [NER_MODELS.large], 945_152_182, "/m");
    expect(onlyLarge).toContain(
      "High strength also needs the local NER model openai/privacy-filter. Download it (901.4 MB",
    );
    expect(onlyLarge).toContain("4 GB of memory");

    const onlySmall = downloadQuestion(strengthInfo("high"), [NER_MODELS.small], null, "/m");
    expect(onlySmall).not.toContain("memory");
  });
});

describe("combineNerBackends", () => {
  const fixed = (name: string, per: NerEntity[][]): NerBackend => ({
    name,
    labels: name === "a" ? ["person", "org"] : ["person", "email"],
    detect: async () => per,
  });

  it("returns a single backend unchanged", () => {
    const b = backendFor("only");
    expect(combineNerBackends([b])).toBe(b);
  });

  it("merges entities per text, keeping one copy of a shared span with the higher score", async () => {
    const a = fixed("a", [
      [
        { start: 0, end: 5, label: "person", score: 0.9 },
        { start: 10, end: 14, label: "org", score: 0.95 },
      ],
      [],
    ]);
    const b = fixed("b", [
      [
        { start: 0, end: 5, label: "person", score: 0.97 },
        { start: 20, end: 30, label: "email", score: 0.99 },
      ],
      [{ start: 1, end: 3, label: "person", score: 0.88 }],
    ]);
    const c = combineNerBackends([a, b]);
    expect(c.name).toBe("a + b");
    expect(c.labels.sort()).toEqual(["email", "org", "person"]);
    expect(await c.detect(["x", "y"])).toEqual([
      [
        { start: 0, end: 5, label: "person", score: 0.97 },
        { start: 10, end: 14, label: "org", score: 0.95 },
        { start: 20, end: 30, label: "email", score: 0.99 },
      ],
      [{ start: 1, end: 3, label: "person", score: 0.88 }],
    ]);
  });
});

describe("loadNer", () => {
  it("loads every model of the strength", async () => {
    for (const strength of STRENGTHS) {
      const f = fakeNerModule(["bert-base-ner", "privacy-filter"]);
      const r = await loadNer({
        enabled: true,
        strength,
        modelsDir: "/models",
        warn: () => {},
        importNer: async () => f.mod,
      });
      const ids = strengthInfo(strength).models.map((m) => m.id);
      expect(r.status).toBe("loaded");
      expect(r.backend?.name).toBe(ids.join(" + "));
      expect(f.loadNerBackend.mock.calls.map((c) => c[0].model)).toEqual(ids);
      for (const c of f.loadNerBackend.mock.calls)
        expect(c[0]).toEqual(expect.objectContaining({ cacheDir: "/models" }));
    }
  });

  it("doesn't run high strength with only one model downloaded when it can't ask", async () => {
    const f = fakeNerModule(["bert-base-ner"]);
    const warn = vi.fn();
    const r = await loadNer({
      enabled: true,
      strength: "high",
      modelsDir: "/models",
      warn,
      importNer: async () => f.mod,
    });
    expect(r).toEqual({ backend: null, status: "not-downloaded" });
    expect(f.loadNerBackend).not.toHaveBeenCalled();
    const message = warn.mock.calls[0]?.[0] as string;
    expect(message).toContain("High strength needs all 2 NER models");
    expect(message).toContain("openai/privacy-filter");
    expect(message).not.toContain("bert-base-NER");
    expect(message).toContain("no server-side pass");
  });

  it("asks once for all missing models with their combined size and reports combined progress", async () => {
    const f = fakeNerModule([]);
    const confirm = vi.fn(async () => true);
    const progress: [number, number | null][] = [];
    const r = await loadNer({
      enabled: true,
      strength: "high",
      modelsDir: "/models",
      warn: () => {},
      confirmDownload: confirm,
      onProgress: (done, total) => progress.push([done, total]),
      importNer: async () => f.mod,
    });
    expect(r.status).toBe("loaded");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith([NER_MODELS.small, NER_MODELS.large], 1000);
    expect(progress).toEqual([
      [100, 1000],
      [1000, 1000],
    ]);
  });

  it("passes an unknown total when a missing model's size is unknown", async () => {
    const f = fakeNerModule([], { "bert-base-ner": 100, "privacy-filter": null });
    const confirm = vi.fn(async () => false);
    await loadNer({
      enabled: true,
      strength: "high",
      modelsDir: "/models",
      warn: () => {},
      confirmDownload: confirm,
      importNer: async () => f.mod,
    });
    expect(confirm).toHaveBeenCalledWith([NER_MODELS.small, NER_MODELS.large], null);
  });

  it("asks only about the missing model and runs neither when declined", async () => {
    const f = fakeNerModule(["bert-base-ner"]);
    const confirm = vi.fn(async () => false);
    const r = await loadNer({
      enabled: true,
      strength: "high",
      modelsDir: "/models",
      warn: () => {},
      confirmDownload: confirm,
      importNer: async () => f.mod,
    });
    expect(r).toEqual({ backend: null, status: "declined" });
    expect(confirm).toHaveBeenCalledWith([NER_MODELS.large], 900);
    expect(f.loadNerBackend).not.toHaveBeenCalled();
  });

  it("runs no NER when one of the high-strength models can't start", async () => {
    const f = fakeNerModule(["bert-base-ner", "privacy-filter"]);
    f.loadNerBackend.mockImplementation(async (o: LoadOpts) =>
      o.model === "privacy-filter" ? null : backendFor(o.model),
    );
    const warn = vi.fn();
    const r = await loadNer({
      enabled: true,
      strength: "high",
      modelsDir: "/models",
      warn,
      importNer: async () => f.mod,
    });
    expect(r).toEqual({ backend: null, status: "unavailable" });
    expect(warn.mock.calls[0]?.[0]).toContain("could not start");
  });

  it("never downloads a model that went missing after the cache check", async () => {
    // The cache check says yes, but the files are gone by the time the model loads.
    const f = fakeNerModule([]);
    f.isNerModelCached.mockImplementation(async () => true);
    const confirm = vi.fn(async () => true);
    const warn = vi.fn();
    const r = await loadNer({
      enabled: true,
      strength: "low",
      modelsDir: "/models",
      warn,
      confirmDownload: confirm,
      importNer: async () => f.mod,
    });
    expect(r).toEqual({ backend: null, status: "not-downloaded" });
    expect(confirm).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[0]).toContain("bert-base-NER");
  });

  it("does nothing when disabled", async () => {
    const f = fakeNerModule(["bert-base-ner", "privacy-filter"]);
    const r = await loadNer({
      enabled: false,
      strength: "high",
      modelsDir: "/models",
      warn: () => {},
      importNer: async () => f.mod,
    });
    expect(r).toEqual({ backend: null, status: "disabled" });
    expect(f.isNerModelCached).not.toHaveBeenCalled();
  });
});

describe("local state", () => {
  it("migrates the old single-model declined flag to low strength", async () => {
    const path = join(await tempDir(), "uploads.json");
    await writeFile(path, JSON.stringify({ version: 1, nerDownload: "declined" }));
    const store = new StateStore(path);
    expect((await store.read()).nerDeclined).toEqual(["low"]);
    const next = await store.update((s) => {
      s.nerDeclined.push("high");
    });
    expect(next.nerDeclined).toEqual(["low", "high"]);
    expect("nerDownload" in next).toBe(false);
  });

  it("migrates declined model names to the strengths that need them", async () => {
    const path = join(await tempDir(), "uploads.json");
    await writeFile(path, JSON.stringify({ version: 1, nerDeclined: ["small", "large"] }));
    expect((await new StateStore(path).read()).nerDeclined).toEqual(["low", "high"]);
    await writeFile(path, JSON.stringify({ version: 1, nerDeclined: ["large", "high"] }));
    expect((await new StateStore(path).read()).nerDeclined).toEqual(["high"]);
  });
});
