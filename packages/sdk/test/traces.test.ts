import type { Me } from "@traces-host/api-contract";
import type { SessionRef } from "@traces-host/parsers";
import { REDACTOR_VERSION } from "@traces-host/redact";
import { beforeAll, describe, expect, it } from "vitest";
import { ConsentRequiredError } from "../src/api/errors.js";
import { rememberUsername } from "../src/core/auth.js";
import { DEFAULT_CONFIG, saveRedactConfig } from "../src/core/config.js";
import { acceptDisclaimer, disclaimerAccepted, termsToAccept } from "../src/core/consent.js";
import {
  nerModelStatus,
  type PreparedTrace,
  prepareTrace,
  RedactionContext,
  type RedactionFingerprintInput,
  redactionFingerprint,
} from "../src/core/redaction.js";
import { discover } from "../src/core/sessions.js";
import { StateStore } from "../src/core/state.js";
import { unchangedUpload } from "../src/core/upload.js";
import { Traces } from "../src/traces.js";
import { stageFixture, stubCollectHints, TEST_HINTS, tempDir, testContext } from "./helpers.js";

const SID = "11111111-1111-4111-8111-111111111111";

function me(over: Partial<Me> = {}): Me {
  return {
    id: "u1",
    username: "jdoe",
    displayName: null,
    avatarUrl: null,
    reputation: 0,
    role: "user",
    canVote: false,
    tosAcceptedAt: null,
    ...over,
  } as Me;
}

describe("unchangedUpload", () => {
  const p = { keyHash: "k", sourceSha256: "s1", redactionFingerprint: "f1" };
  const state = (
    published: boolean,
    sourceSha256 = "s1",
    /** null: recorded by an older CLI, without a fingerprint. */
    redactionFingerprint: string | null = "f1",
  ) => ({
    version: 1 as const,
    uploads: {
      k: {
        traceId: "t_1",
        contentSha256: "c",
        sourceSha256,
        ...(redactionFingerprint === null ? {} : { redactionFingerprint }),
        uploadedAt: "x",
        published,
      },
    },
    disclaimerAcceptedAt: null,
    githubUsername: null,
    nerDeclined: [],
  });

  it("repeats an earlier upload of the same content", () => {
    expect(unchangedUpload(p, state(false), { publish: false })?.traceId).toBe("t_1");
    expect(unchangedUpload(p, state(true), { publish: true })?.traceId).toBe("t_1");
  });

  it("uploads again when the content changed, when forced, or to publish a draft", () => {
    expect(unchangedUpload(p, state(false, "s2"), { publish: false })).toBeNull();
    expect(unchangedUpload(p, state(false), { publish: false, force: true })).toBeNull();
    expect(unchangedUpload(p, state(false), { publish: true })).toBeNull();
    expect(
      unchangedUpload({ ...p, keyHash: "other" }, state(false), { publish: false }),
    ).toBeNull();
  });

  it("uploads again when the redaction settings changed", () => {
    expect(unchangedUpload(p, state(false, "s1", "f2"), { publish: false })).toBeNull();
    expect(unchangedUpload(p, state(true, "s1", "f2"), { publish: true })).toBeNull();
  });

  it("uploads once more when an older CLI recorded the upload without a fingerprint", () => {
    expect(unchangedUpload(p, state(false, "s1", null), { publish: false })).toBeNull();
    expect(unchangedUpload(p, state(true, "s1", null), { publish: true })).toBeNull();
  });
});

describe("redactionFingerprint", () => {
  const base: RedactionFingerprintInput = {
    hints: { ...TEST_HINTS, projectRoot: "/Users/jdoe/proj", deny: ["Acme"], allow: [] },
    keepProjectName: false,
    ner: { name: "bert-base-ner", labels: ["person", "org", "location"] },
    nerFailed: false,
    strength: "low",
  };
  const fp = (over: Partial<RedactionFingerprintInput> = {}) =>
    redactionFingerprint({ ...base, ...over });
  const withHints = (over: Partial<RedactionFingerprintInput["hints"]>) =>
    fp({ hints: { ...base.hints, ...over } });

  it("is stable for the same inputs, whatever order the lists were collected in", () => {
    expect(fp()).toMatch(/^[0-9a-f]{64}$/);
    expect(fp()).toBe(fp());
    expect(withHints({ deny: ["Acme", "Zeta"] })).toBe(withHints({ deny: ["Zeta", "Acme"] }));
    expect(fp({ ner: { name: "bert-base-ner", labels: ["location", "org", "person"] } })).toBe(
      fp(),
    );
  });

  it("changes with every setting that changes the redaction", () => {
    const changed = [
      withHints({ deny: ["Acme", "project-falcon"] }),
      withHints({ allow: ["my-oss-name"] }),
      withHints({ fullNames: ["Jane Doe", "J. Doe"] }),
      withHints({ githubUsername: "jdoe" }),
      withHints({ projectRoot: "/Users/jdoe/other" }),
      fp({ keepProjectName: true }),
      fp({ strength: "high" }),
      fp({ ner: null }),
      fp({ ner: { name: "bert-base-ner + privacy-filter", labels: ["person"] } }),
      fp({ nerFailed: true }),
    ];
    for (const f of changed) expect(f).not.toBe(fp());
    expect(new Set(changed).size).toBe(changed.length);
  });

  it("covers the redactor version", () => {
    expect(fp({ redactorVersion: REDACTOR_VERSION })).toBe(fp());
    expect(fp({ redactorVersion: "redact@999.0.0" })).not.toBe(fp());
  });
});

describe("consent", () => {
  it("records the disclaimer only when accepted", async () => {
    const store = new StateStore(`${await tempDir()}/uploads.json`);
    expect(await disclaimerAccepted(store)).toBe(false);
    await acceptDisclaimer(store, () => Date.parse("2026-12-01T00:00:00Z"));
    expect(await disclaimerAccepted(store)).toBe(true);
    expect((await store.read()).disclaimerAcceptedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("asks for the Terms only when the server says they aren't accepted", () => {
    expect(termsToAccept(me({ termsAccepted: true, termsVersion: "v2" }), "https://t.test")).toBe(
      null,
    );
    expect(termsToAccept(me(), "https://t.test")).toBe(null);
    expect(
      termsToAccept(me({ termsAccepted: false, termsVersion: "v2" }), "https://t.test"),
    ).toEqual({
      version: "v2",
      links: {
        terms: "https://t.test/terms",
        disclaimer: "https://t.test/disclaimer",
        privacy: "https://t.test/privacy",
        account: "https://t.test/settings/account",
      },
    });
  });

  it("remembers the GitHub username for offline redaction hints", async () => {
    const store = new StateStore(`${await tempDir()}/uploads.json`);
    await rememberUsername(store, "jdoe");
    await rememberUsername(store, "jdoe");
    expect((await store.read()).githubUsername).toBe("jdoe");
  });
});

describe("nerModelStatus", () => {
  it("reports each model of the strength without downloading", async () => {
    const cached = new Set(["bert-base-ner"]);
    const fake = async () =>
      ({
        isNerModelCached: async (id: string) => cached.has(id),
      }) as never;
    const high = await nerModelStatus("high", "/m", fake);
    expect(high.available).toBe(true);
    expect(high.models.map((m) => [m.model.key, m.cached])).toEqual([
      ["small", true],
      ["large", false],
    ]);
  });

  it("is unavailable when local NER can't load", async () => {
    const r = await nerModelStatus("low", "/m", async () => {
      throw new Error("no onnxruntime");
    });
    expect(r).toEqual({ available: false, models: [expect.objectContaining({ cached: false })] });
  });
});

describe("Traces", () => {
  let ref: SessionRef;
  let prepared: PreparedTrace;
  let home: string;
  let claudeDir: string;

  beforeAll(async () => {
    const { tmp, root } = await stageFixture("claude-code", "claude");
    home = tmp;
    claudeDir = root;
    const refs = await discover({
      home,
      env: { CLAUDE_CONFIG_DIR: root },
      agents: ["claude-code"],
    });
    ref = refs.find((r) => r.sessionId === SID)!;
    const rctx = new RedactionContext(DEFAULT_CONFIG, "jdoe", null, {
      collect: stubCollectHints as never,
    });
    prepared = await prepareTrace(ref, rctx);
  });

  it("fingerprints the redaction so a deny-list change isn't skipped as unchanged", async () => {
    const again = await prepareTrace(
      ref,
      new RedactionContext(DEFAULT_CONFIG, "jdoe", null, { collect: stubCollectHints as never }),
    );
    expect(again.redactionFingerprint).toBe(prepared.redactionFingerprint);
    const denied = await prepareTrace(
      ref,
      new RedactionContext({ ...DEFAULT_CONFIG, deny: ["fixture-term"] }, "jdoe", null, {
        collect: stubCollectHints as never,
      }),
    );
    expect(denied.sourceSha256).toBe(prepared.sourceSha256);
    expect(denied.redactionFingerprint).not.toBe(prepared.redactionFingerprint);

    const store = new StateStore(`${await tempDir()}/uploads.json`);
    await store.recordUpload(prepared.keyHash, {
      traceId: "t_1",
      contentSha256: prepared.contentSha256,
      sourceSha256: prepared.sourceSha256,
      redactionFingerprint: prepared.redactionFingerprint,
      uploadedAt: "2026-12-01T00:00:00.000Z",
      published: false,
    });
    const state = await store.read();
    expect(unchangedUpload(again, state, { publish: false })?.traceId).toBe("t_1");
    expect(unchangedUpload(denied, state, { publish: false })).toBeNull();
  });

  it("refuses to upload before the disclaimer is accepted", async () => {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const traces = new Traces(ctx);
    await expect(traces.upload(prepared, { publish: false })).rejects.toBeInstanceOf(
      ConsentRequiredError,
    );
  });

  it("resolves sessions where it was told to look", async () => {
    const ctx = await testContext();
    const traces = new Traces(ctx, { home, env: { CLAUDE_CONFIG_DIR: claudeDir } });
    const found = await traces.resolveSession(SID.slice(0, 8), { agent: "claude-code" });
    expect(found.sessionId).toBe(SID);
  });

  it("applies redact.toml and the caller's overrides", async () => {
    const ctx = await testContext();
    await saveRedactConfig(ctx.paths.redactConfig, { ...DEFAULT_CONFIG, strength: "high" });
    await ctx.state.update((s) => {
      s.nerDeclined = ["high"];
    });
    const traces = new Traces(ctx);
    expect(await traces.redactionSettings()).toMatchObject({
      strength: "high",
      nerEnabled: true,
      declined: true,
    });
    // Naming a strength explicitly offers it again.
    expect(await traces.redactionSettings({ strength: "high", ner: false })).toMatchObject({
      strength: "high",
      nerEnabled: false,
      declined: false,
    });
  });

  it("tells a declined download apart from a deliberate --no-ner", async () => {
    const ctx = await testContext();
    await ctx.state.update((s) => {
      s.nerDeclined = ["low"];
    });
    const traces = new Traces(ctx);
    const warnings: string[] = [];
    const declined = await traces.redactionContext(await traces.redactionSettings(), {
      warn: (m) => warnings.push(m),
    });
    expect(declined.ner).toBe("declined");
    expect(declined.context.nerStatus).toBe("declined");
    expect(declined.context.nerOptOut).toBe(false);
    expect(warnings.join("\n")).toMatch(/declined downloading the low-strength name detector/);

    const optedOut = await traces.redactionContext(await traces.redactionSettings({ ner: false }));
    expect(optedOut.ner).toBe("disabled");
    expect(optedOut.context.nerOptOut).toBe(true);

    await saveRedactConfig(ctx.paths.redactConfig, { ...DEFAULT_CONFIG, ner: false });
    const viaConfig = await traces.redactionContext(await traces.redactionSettings());
    expect(viaConfig.context.nerOptOut).toBe(true);
  });
});
