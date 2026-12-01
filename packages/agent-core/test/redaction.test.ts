import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Trace } from "@traces-host/format";
import { emptyHints, type NerBackend, type NerEntity } from "@traces-host/redact";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRedactConfig } from "../src/config.js";
import { convertSession } from "../src/convert.js";
import { RedactConfigError } from "../src/errors.js";
import { CachedNerBackend, Redactor, type RedactorOptions, sourceHash } from "../src/redaction.js";
import type { SessionBundle } from "../src/types.js";
import { sha256Hex, silentLogger } from "../src/util.js";
import { makeSession, tempDir } from "./helpers.js";

/** Finds "Jamie Doak" as a person in any text; records every text it was asked about. */
function fakeNer(): NerBackend & { seen: string[]; calls: number } {
  const backend = {
    name: "fake-ner@test",
    labels: ["person"] as NerBackend["labels"],
    seen: [] as string[],
    calls: 0,
    async detect(texts: string[]): Promise<NerEntity[][]> {
      backend.calls++;
      backend.seen.push(...texts);
      return texts.map((t) => {
        const i = t.indexOf("Jamie Doak");
        return i >= 0 ? [{ start: i, end: i + 10, label: "person", score: 0.99 }] : [];
      });
    },
  };
  return backend;
}

interface FakeNerModule {
  cached: boolean;
  loads: Array<{ model: string; runtime?: string }>;
  backend: ReturnType<typeof fakeNer>;
  mod: NonNullable<RedactorOptions["importNer"]> extends () => Promise<infer M> ? M : never;
}

function fakeNerModule(cached: boolean): FakeNerModule {
  const backend = fakeNer();
  const state: FakeNerModule = {
    cached,
    loads: [],
    backend,
    mod: {
      isNerModelCached: async () => state.cached,
      loadNerBackend: async (opts) => {
        state.loads.push({ model: opts.model, runtime: opts.runtime });
        if (!state.cached) {
          const ok = await opts.confirmDownload?.(
            { id: opts.model, repo: "test/model", revision: "0".repeat(40), files: [] },
            123_456_789,
          );
          if (!ok) return null;
          state.cached = true;
        }
        return backend;
      },
    },
  };
  return state;
}

function traceOf(bundle: SessionBundle): Trace {
  return convertSession(bundle).trace;
}

let tmp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  tmp = await tempDir("agent-core-redact-");
});
afterEach(async () => {
  await tmp.cleanup();
});

function makeRedactor(overrides: Partial<RedactorOptions> & { ner?: FakeNerModule } = {}): {
  redactor: Redactor;
  declined: string[];
  hintCalls: Array<string | null>;
} {
  const declined: string[] = [];
  const hintCalls: Array<string | null> = [];
  const redactor = new Redactor({
    redactConfigPath: join(tmp.dir, "redact.toml"),
    modelCacheDir: join(tmp.dir, "models"),
    isNerDeclined: (c) => declined.includes(c),
    recordNerDeclined: (c) => declined.push(c),
    githubUsername: () => "octo-dev",
    logger: silentLogger,
    importNer: overrides.ner ? async () => overrides.ner!.mod : undefined,
    collectHints: async (o) => {
      hintCalls.push(o?.projectRoot ?? null);
      return {
        ...emptyHints(),
        projectRoot: o?.projectRoot ?? null,
        githubUsername: o?.githubUsername ?? null,
        deny: o?.deny ?? [],
        allow: o?.allow ?? [],
      };
    },
    ...overrides,
  });
  return { redactor, declined, hintCalls };
}

describe("Redactor", () => {
  it("redacts with the NER backend and caches results per text", async () => {
    const ner = fakeNerModule(true);
    const { redactor } = makeRedactor({ ner });
    const bundle = makeSession("ses_r1", ["Please email Jamie Doak about the release"]);

    const first = await redactor.redact(traceOf(bundle), "/work/project");
    expect(first.blocked).toBe(false);
    expect(first.json).not.toContain("Jamie Doak");
    expect(first.report.ner.backend).toBe("fake-ner@test");
    expect(first.report.riskFlags.map((f) => f.code)).not.toContain("ner_disabled");
    expect(ner.loads).toEqual([{ model: "bert-base-ner", runtime: "auto" }]);
    const firstSeen = ner.backend.seen.length;
    expect(firstSeen).toBeGreaterThan(0);

    // Same session again: every text is a cache hit, the model isn't called.
    const second = await redactor.redact(traceOf(bundle), "/work/project");
    expect(ner.backend.seen.length).toBe(firstSeen);
    expect(second.json).toBe(first.json);
    expect(second.contentSha256).toBe(sha256Hex(second.json));

    // A new turn: only the new text goes to the model.
    const next = makeSession("ses_r1", [
      "Please email Jamie Doak about the release",
      "Also add a changelog entry",
    ]);
    await redactor.redact(traceOf(next), "/work/project");
    const newTexts = ner.backend.seen.slice(firstSeen);
    expect(newTexts.length).toBeGreaterThan(0);
    expect(newTexts.join("\n")).not.toContain("Jamie Doak");
    expect(newTexts.join("\n")).toContain("changelog");
    expect(ner.loads).toHaveLength(1);
  });

  it("computes the source hash from the unredacted trace", async () => {
    const { redactor } = makeRedactor();
    const trace = traceOf(makeSession("ses_r2", ["hello there"]));
    const r = await redactor.redact(trace, null);
    expect(r.sourceSha256).toBe(sourceHash(trace));
    expect(r.sourceSha256).toBe(sha256Hex(JSON.stringify(trace)));
    expect(r.contentSha256).toBe(sha256Hex(r.json));
  });

  it("continues without NER (ner_disabled) when the download is refused, and remembers it", async () => {
    const ner = fakeNerModule(false);
    const asked: Array<{ model: string; bytes: number }> = [];
    const { redactor, declined } = makeRedactor({
      ner,
      confirmModelDownload: async (info) => {
        asked.push(info);
        return false;
      },
    });
    const trace = traceOf(makeSession("ses_r3", ["Ping Jamie Doak"]));
    const r = await redactor.redact(trace, null);
    expect(asked).toEqual([{ model: "bert-base-NER", bytes: 123_456_789 }]);
    expect(declined).toEqual(["small"]);
    expect(r.report.riskFlags.map((f) => f.code)).toContain("ner_disabled");
    expect(r.report.ner.backend).toBeNull();

    // Not asked again on the next turn.
    await redactor.redact(trace, null);
    expect(asked).toHaveLength(1);
    expect(ner.loads).toHaveLength(1);
  });

  it("downloads after consent and then uses the model", async () => {
    const ner = fakeNerModule(false);
    const { redactor } = makeRedactor({ ner, confirmModelDownload: async () => true });
    const r = await redactor.redact(traceOf(makeSession("ses_r4", ["Ping Jamie Doak"])), null);
    expect(r.report.ner.backend).toBe("fake-ner@test");
    expect(r.json).not.toContain("Jamie Doak");
  });

  it("never downloads without confirmModelDownload", async () => {
    const ner = fakeNerModule(false);
    const { redactor } = makeRedactor({ ner });
    const r = await redactor.redact(traceOf(makeSession("ses_r5", ["hi"])), null);
    expect(ner.loads).toHaveLength(0);
    expect(r.report.riskFlags.map((f) => f.code)).toContain("ner_disabled");
  });

  it("follows redact.toml: ner = false, ner_model, deny list", async () => {
    const ner = fakeNerModule(true);
    const { redactor, hintCalls } = makeRedactor({ ner });
    await writeFile(join(tmp.dir, "redact.toml"), 'ner = false\ndeny = ["Project Falcon"]\n');
    const r = await redactor.redact(
      traceOf(makeSession("ses_r6", ["Status of Project Falcon?"])),
      "/work/project",
    );
    expect(ner.loads).toHaveLength(0);
    expect(r.json).not.toContain("Project Falcon");
    expect(r.report.riskFlags.map((f) => f.code)).toContain("ner_disabled");

    await writeFile(join(tmp.dir, "redact.toml"), 'ner_model = "large"\n# changed\n');
    await redactor.redact(traceOf(makeSession("ses_r6", ["hello"])), "/work/project");
    expect(ner.loads.map((l) => l.model)).toEqual(["privacy-filter"]);
    // Hints are collected once per (project, lists): two different deny lists → two calls.
    expect(hintCalls).toEqual(["/work/project", "/work/project"]);
  });

  it("caches identity hints per project root", async () => {
    const { redactor, hintCalls } = makeRedactor();
    const trace = traceOf(makeSession("ses_r7", ["hello"]));
    await redactor.redact(trace, "/a");
    await redactor.redact(trace, "/a");
    await redactor.redact(trace, "/b");
    expect(hintCalls).toEqual(["/a", "/b"]);
  });

  it("rejects an invalid redact.toml instead of ignoring it", async () => {
    const { redactor } = makeRedactor();
    await writeFile(join(tmp.dir, "redact.toml"), "nerr = true\n");
    await expect(redactor.redact(traceOf(makeSession("s", ["x"])), null)).rejects.toBeInstanceOf(
      RedactConfigError,
    );
  });
});

describe("parseRedactConfig", () => {
  it("applies the CLI defaults and validates like the CLI", () => {
    expect(parseRedactConfig("")).toEqual({
      deny: [],
      allow: [],
      ner: true,
      ner_model: "small",
      keep_project_name: false,
    });
    expect(parseRedactConfig('deny = [" Acme "]\nkeep_project_name = true').deny).toEqual(["Acme"]);
    expect(() => parseRedactConfig('ner_model = "huge"')).toThrow(/ner_model/);
    expect(() => parseRedactConfig('deny = [""]')).toThrow(/empty entries/);
    expect(() => parseRedactConfig("ner = 1")).toThrow(/ner: expected a boolean/);
    expect(() => parseRedactConfig("x = [")).toThrow(/invalid TOML/);
  });

  it("parses the CLI's own serialized file", () => {
    // Same header + body packages/cli writes with saveRedactConfig.
    const cliFile = readFileSync(join(import.meta.dirname, "fixtures", "redact.toml"), "utf8");
    expect(parseRedactConfig(cliFile)).toEqual({
      deny: ["Acme Corp", "falcon.internal"],
      allow: ["traces"],
      ner: true,
      ner_model: "large",
      keep_project_name: false,
    });
  });
});

describe("CachedNerBackend", () => {
  it("dedupes texts within a batch and evicts the least recently used entries", async () => {
    const inner = fakeNer();
    const cache = new CachedNerBackend(inner, 30);
    await cache.detect(["aaaaaaaaaa", "bbbbbbbbbb", "aaaaaaaaaa"]);
    expect(inner.seen).toEqual(["aaaaaaaaaa", "bbbbbbbbbb"]);
    expect(cache.size).toBe(20);
    await cache.detect(["cccccccccc"]);
    await cache.detect(["aaaaaaaaaa"]); // refreshes "a"
    await cache.detect(["dddddddddd"]); // evicts "b" (least recently used)
    expect(cache.size).toBeLessThanOrEqual(30);
    inner.seen.length = 0;
    await cache.detect(["aaaaaaaaaa", "bbbbbbbbbb"]);
    expect(inner.seen).toEqual(["bbbbbbbbbb"]);
  });

  it("returns copies so callers can't corrupt the cache", async () => {
    const cache = new CachedNerBackend(fakeNer());
    const [first] = await cache.detect(["call Jamie Doak"]);
    first![0]!.start = 999;
    const [again] = await cache.detect(["call Jamie Doak"]);
    expect(again![0]!.start).toBe(5);
    expect(cache.hits).toBe(1);
  });

  it("does not cache a text larger than the whole budget", async () => {
    const inner = fakeNer();
    const cache = new CachedNerBackend(inner, 5);
    await cache.detect(["longer than five"]);
    await cache.detect(["longer than five"]);
    expect(inner.calls).toBe(2);
    expect(cache.entries).toBe(0);
  });
});
