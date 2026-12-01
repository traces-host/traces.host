import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isNerModelCached, loadNerBackend, modelSpec, nerModelMissingBytes } from "../src/index.js";
import { MODELS } from "../src/specs.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "redact-ner-load-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const noNetwork = async (): Promise<Response> => {
  throw new Error("network access in a test");
};

describe("loadNerBackend / isNerModelCached (offline)", () => {
  it("reports an empty cache as not cached", async () => {
    expect(await isNerModelCached("bert-base-ner", dir)).toBe(false);
    expect(await isNerModelCached("privacy-filter", dir)).toBe(false);
  });

  it("reports the full pinned size as missing for an empty cache", async () => {
    for (const id of ["bert-base-ner", "privacy-filter"] as const) {
      const full = MODELS[id].files.reduce((n, f) => n + (f.bytes ?? 0), 0);
      expect(await nerModelMissingBytes(id, dir)).toBe(full);
    }
  });

  it("asks before downloading and returns null when declined", async () => {
    let seen: { repo: string; total: number | null } | null = null;
    const backend = await loadNerBackend({
      model: "bert-base-ner",
      cacheDir: dir,
      fetchImpl: noNetwork,
      confirmDownload: async (spec, total) => {
        seen = { repo: spec.repo, total };
        return false;
      },
    });
    expect(backend).toBeNull();
    // Either onnxruntime-node failed to load (null before asking) or we were asked with the full size.
    if (seen)
      expect(seen).toEqual({
        repo: "Xenova/bert-base-NER",
        total: MODELS["bert-base-ner"].files.reduce((n, f) => n + (f.bytes ?? 0), 0),
      });
  });

  it("pins every model file to a revision, size and sha256", () => {
    for (const id of ["bert-base-ner", "privacy-filter"] as const) {
      const spec = modelSpec(id);
      expect(spec.revision).toMatch(/^[0-9a-f]{40}$/);
      for (const f of spec.files) {
        expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(f.bytes).toBeGreaterThan(0);
      }
      expect(spec.files.map((f) => f.path)).toContain(MODELS[id].model);
    }
    expect(MODELS["privacy-filter"].id2label).toHaveLength(33);
    expect(MODELS["bert-base-ner"].id2label).toHaveLength(9);
  });
});
