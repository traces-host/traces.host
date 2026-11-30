import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NerBackend } from "@traces-host/redact";
import { modelSpec } from "@traces-host/redact-ner";
import { describe, expect, it, vi } from "vitest";
import { downloadQuestion } from "../src/commands/common.js";
import { NER_MODEL_CHOICES } from "../src/core/config.js";
import { loadNer, NER_MODELS, nerModelInfo } from "../src/core/redaction.js";
import { StateStore } from "../src/core/state.js";
import { tempDir } from "./helpers.js";

type NerModule = typeof import("@traces-host/redact-ner");

const BACKEND: NerBackend = { name: "fake", labels: ["person"], detect: async () => [] };

function fakeNerModule(cached: boolean) {
  const isNerModelCached = vi.fn(async () => cached);
  const loadNerBackend = vi.fn(async () => BACKEND);
  const mod = { isNerModelCached, loadNerBackend } as unknown as NerModule;
  return { mod, isNerModelCached, loadNerBackend };
}

describe("NER model choices", () => {
  it("maps small/large to the redact-ner models with sizes close to the pinned specs", () => {
    expect(Object.keys(NER_MODELS).sort()).toEqual([...NER_MODEL_CHOICES].sort());
    expect(NER_MODELS.small.id).toBe("bert-base-ner");
    expect(NER_MODELS.large.id).toBe("privacy-filter");
    for (const m of Object.values(NER_MODELS)) {
      const bytes = modelSpec(m.id).files.reduce((n, f) => n + (f.bytes ?? 0), 0);
      const mb = bytes / 1_000_000;
      // The prompt's "~N MB" stays within 10% of what is actually downloaded.
      expect(Math.abs(m.approxMb - mb) / mb).toBeLessThan(0.1);
    }
  });

  it("asks about the chosen model, with a resource warning for the large one", () => {
    const small = downloadQuestion(nerModelInfo("small"), null, "/m");
    expect(small).toContain("small local NER model bert-base-NER (~110 MB");
    expect(small).not.toContain("memory");
    const large = downloadQuestion(nerModelInfo("large"), 945_152_182, "/m");
    expect(large).toContain("large local NER model openai/privacy-filter (901.4 MB");
    expect(large).toContain("4 GB of memory");
    expect(large).toContain("secrets");
  });
});

describe("loadNer", () => {
  it("loads the model it is asked for", async () => {
    for (const choice of NER_MODEL_CHOICES) {
      const f = fakeNerModule(true);
      const r = await loadNer({
        enabled: true,
        model: choice,
        modelsDir: "/models",
        warn: () => {},
        importNer: async () => f.mod,
      });
      expect(r).toEqual({ backend: BACKEND, status: "loaded" });
      expect(f.isNerModelCached).toHaveBeenCalledWith(NER_MODELS[choice].id, "/models");
      expect(f.loadNerBackend).toHaveBeenCalledWith(
        expect.objectContaining({ model: NER_MODELS[choice].id, cacheDir: "/models" }),
      );
    }
  });

  it("warns without mentioning a server pass when the model isn't downloaded", async () => {
    const f = fakeNerModule(false);
    const warn = vi.fn();
    const r = await loadNer({
      enabled: true,
      model: "large",
      modelsDir: "/models",
      warn,
      importNer: async () => f.mod,
    });
    expect(r.status).toBe("not-downloaded");
    expect(f.loadNerBackend).not.toHaveBeenCalled();
    const message = warn.mock.calls[0]?.[0] as string;
    expect(message).toContain("openai/privacy-filter");
    expect(message).toContain("no server-side pass");
  });

  it("reports a declined download", async () => {
    const f = fakeNerModule(false);
    f.loadNerBackend.mockImplementation((async (o: {
      confirmDownload?: (spec: unknown, total: number | null) => Promise<boolean>;
    }) => ((await o.confirmDownload?.({}, 1)) ? BACKEND : null)) as never);
    const r = await loadNer({
      enabled: true,
      model: "small",
      modelsDir: "/models",
      warn: () => {},
      confirmDownload: async () => false,
      importNer: async () => f.mod,
    });
    expect(r).toEqual({ backend: null, status: "declined" });
  });

  it("does nothing when disabled", async () => {
    const f = fakeNerModule(true);
    const r = await loadNer({
      enabled: false,
      model: "large",
      modelsDir: "/models",
      warn: () => {},
      importNer: async () => f.mod,
    });
    expect(r).toEqual({ backend: null, status: "disabled" });
    expect(f.isNerModelCached).not.toHaveBeenCalled();
  });
});

describe("local state", () => {
  it("migrates the old single-model declined flag to the small model", async () => {
    const path = join(await tempDir(), "uploads.json");
    await writeFile(path, JSON.stringify({ version: 1, nerDownload: "declined" }));
    const store = new StateStore(path);
    expect((await store.read()).nerDeclined).toEqual(["small"]);
    const next = await store.update((s) => {
      s.nerDeclined.push("large");
    });
    expect(next.nerDeclined).toEqual(["small", "large"]);
    expect("nerDownload" in next).toBe(false);
  });
});
