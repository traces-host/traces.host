import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runConfigEditList, runConfigGet, runConfigSet } from "../src/commands/config.js";
import { claudeRetentionDays, retentionWarning } from "../src/commands/doctor.js";
import { runPreview } from "../src/commands/preview.js";
import { parseCollectionTarget, runPull } from "../src/commands/pull.js";
import { runUpload } from "../src/commands/upload.js";
import { describeResult, type UploadResult } from "../src/core/upload.js";
import { json, jsonBody, mockFetch, stageFixture, tempDir, testContext } from "./helpers.js";

const SID = "11111111-1111-4111-8111-111111111111";
const API = "https://traces.test";

let stdout = "";
let stderr = "";
beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
    stdout += String(s);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
    stderr += String(s);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function collectionJson(over: Record<string, unknown> = {}) {
  return {
    id: "col_1",
    name: "rust-evals",
    title: "Rust evals",
    description: null,
    visibility: "public",
    owner: { id: "u1", username: "jdoe", displayName: null, avatarUrl: null, reputation: 0 },
    itemCount: 0,
    publishedCount: null,
    tags: [],
    likeCount: 0,
    downloadCount: 0,
    role: "owner",
    updatedAt: "2026-11-28",
    ...over,
  };
}

function server(
  extra: Parameters<typeof mockFetch>[0] = {},
  opts: { echoCollection?: boolean } = {},
) {
  let n = 0;
  return mockFetch({
    ...extra,
    [`GET ${API}/api/v1/me`]: () =>
      json(200, {
        id: "u1",
        username: "jdoe",
        displayName: null,
        avatarUrl: null,
        reputation: 0,
        role: "user",
        canVote: false,
        tosAcceptedAt: null,
      }),
    [`POST ${API}/api/v1/uploads/`]: () => json(200, { traceId: "t_1", status: "processing" }),
    [`POST ${API}/api/v1/uploads`]: (req) => {
      n++;
      const b = jsonBody<{ sizeBytes: number; collectionId?: string }>(req);
      return json(200, {
        ...(opts.echoCollection !== false && b.collectionId
          ? { collectionId: b.collectionId }
          : {}),
        uploadId: `up_${n}`,
        traceId: "t_1",
        isUpdate: n > 1,
        putUrl: `https://bucket.test/up_${n}`,
        putHeaders: { "content-length": String(b.sizeBytes) },
        expiresAt: "2026-11-28T01:00:00Z",
      });
    },
    "PUT https://bucket.test/": () => new Response(null, { status: 200 }),
    [`GET ${API}/api/v1/traces/t_1`]: () =>
      json(200, {
        id: "t_1",
        title: "t",
        status: "draft",
        author: { id: "u1", username: "jdoe", displayName: null, avatarUrl: null, reputation: 0 },
        agent: "claude-code",
        primaryModel: null,
        models: [],
        languages: [],
        tags: [],
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        messageCount: 1,
        toolCallCount: 0,
        turnCount: 1,
        upvotes: 0,
        downvotes: 0,
        quality: 0.5,
        myVote: null,
        publishedAt: null,
        createdAt: "2026-11-28",
        snippet: null,
        description: null,
        agentVersion: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        costUsd: null,
        estimatedCostUsd: null,
        costUnpricedModels: [],
        durationMs: null,
        toolKinds: {},
        sizeBytes: 1,
        redactionCounts: {},
        riskFlags: [],
        redactorVersions: [],
        blocked: false,
        lastError: null,
        downloadCount: 0,
        revision: 1,
        isOwner: true,
      }),
  });
}

describe("traces upload (non-interactive)", () => {
  it("uploads with --yes, records state, then skips unchanged sessions unless --force", async () => {
    const { root } = await stageFixture("claude-code", "claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    const srv = server();
    const ctx = await testContext({ fetch: srv.fetch, env: { TRACES_TOKEN: "tok" } });
    const opts = { yes: true, json: true, ner: false, agent: "claude-code" as const };

    expect(await runUpload(ctx, [SID.slice(0, 8)], opts)).toBe(0);
    const first = JSON.parse(stdout);
    expect(first).toEqual([
      expect.objectContaining({
        session: `claude-code:${SID}`,
        status: "uploaded",
        traceId: "t_1",
        url: `${API}/drafts/t_1`,
      }),
    ]);
    const st = await ctx.state.read();
    expect(st.disclaimerAcceptedAt).toBeTruthy();
    expect(st.githubUsername).toBe("jdoe");

    stdout = "";
    expect(await runUpload(ctx, [SID], opts)).toBe(0);
    expect(JSON.parse(stdout)[0]).toMatchObject({ status: "unchanged", traceId: "t_1" });
    expect(srv.calls.filter((c) => c.method === "PUT")).toHaveLength(1);

    stdout = "";
    expect(await runUpload(ctx, [SID], { ...opts, force: true })).toBe(0);
    expect(JSON.parse(stdout)[0]).toMatchObject({ status: "uploaded" });
    expect(srv.calls.filter((c) => c.method === "PUT")).toHaveLength(2);
  });

  it("requires --yes for the first upload when not interactive", async () => {
    const ctx = await testContext({ fetch: server().fetch, env: { TRACES_TOKEN: "tok" } });
    await expect(runUpload(ctx, [SID], { json: true, ner: false })).rejects.toThrow(/--yes/);
  });

  it("fails clearly when logged out", async () => {
    const ctx = await testContext({ fetch: server().fetch, env: {} });
    await expect(runUpload(ctx, [SID], { yes: true, json: true, ner: false })).rejects.toThrow(
      /not logged in/,
    );
  });

  it("rejects --title with several sessions", async () => {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    await expect(runUpload(ctx, ["a", "b"], { title: "x", ner: false })).rejects.toThrow(
      /single session/,
    );
  });
});

describe("traces upload --collection", () => {
  const opts = {
    yes: true,
    json: true,
    ner: false,
    agent: "claude-code" as const,
    collection: "jdoe/rust-evals",
  };

  it("resolves owner/name, uploads into it and bulk-adds unchanged sessions", async () => {
    const { root } = await stageFixture("claude-code", "claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    const srv = server({
      [`GET ${API}/api/v1/collections/resolve`]: () => json(200, collectionJson()),
      [`POST ${API}/api/v1/collections/col_1/items/bulk`]: [
        () => json(200, { added: ["t_1"], skipped: [], collection: collectionJson() }),
        () =>
          json(200, {
            added: [],
            skipped: [{ traceId: "t_1", reason: "already_added" }],
            collection: collectionJson(),
          }),
      ],
    });
    const ctx = await testContext({ fetch: srv.fetch, env: { TRACES_TOKEN: "tok" } });

    expect(await runUpload(ctx, [SID], opts)).toBe(0);
    expect(JSON.parse(stdout)[0]).toMatchObject({
      status: "uploaded",
      collection: "jdoe/rust-evals",
      message: expect.stringContaining("added to jdoe/rust-evals"),
    });
    const resolve = srv.calls.find((c) => c.url.includes("/collections/resolve"))!;
    expect(new URL(resolve.url).searchParams.get("owner")).toBe("jdoe");
    expect(new URL(resolve.url).searchParams.get("name")).toBe("rust-evals");
    const create = srv.calls.find((c) => c.method === "POST" && c.url.endsWith("/api/v1/uploads"))!;
    expect(jsonBody(create)).toMatchObject({ collectionId: "col_1" });

    // Unchanged: not re-uploaded, but added to the collection via the bulk endpoint.
    stdout = "";
    expect(await runUpload(ctx, [SID], opts)).toBe(0);
    expect(JSON.parse(stdout)[0]).toMatchObject({
      status: "unchanged",
      collection: "jdoe/rust-evals",
      message: "unchanged since the last upload · added to jdoe/rust-evals",
    });
    const bulk = srv.calls.filter((c) => c.url.endsWith("/items/bulk"));
    expect(bulk.map((c) => jsonBody(c))).toEqual([{ traceIds: ["t_1"] }]);
    expect(srv.calls.filter((c) => c.method === "PUT")).toHaveLength(1);

    stdout = "";
    await runUpload(ctx, [SID], opts);
    expect(JSON.parse(stdout)[0].message).toBe(
      "unchanged since the last upload · already in jdoe/rust-evals",
    );
  });

  it("flags servers that ignore collectionId", async () => {
    const { root } = await stageFixture("claude-code", "claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    const srv = server(
      { [`GET ${API}/api/v1/collections/resolve`]: () => json(200, collectionJson()) },
      { echoCollection: false },
    );
    const ctx = await testContext({ fetch: srv.fetch, env: { TRACES_TOKEN: "tok" } });
    expect(await runUpload(ctx, [SID], opts)).toBe(0);
    const out = JSON.parse(stdout)[0];
    expect(out.collection).toBeUndefined();
    expect(out.message).toMatch(/doesn't support uploading into collections/);
  });

  it("fails fast on unknown or read-only collections", async () => {
    const missing = await testContext({ fetch: server().fetch, env: { TRACES_TOKEN: "tok" } });
    await expect(runUpload(missing, [SID], opts)).rejects.toThrow(/was not found/);

    const readOnly = await testContext({
      fetch: server({
        [`GET ${API}/api/v1/collections/resolve`]: () => json(200, collectionJson({ role: null })),
      }).fetch,
      env: { TRACES_TOKEN: "tok" },
    });
    await expect(runUpload(readOnly, [SID], opts)).rejects.toThrow(
      /only its owner and contributors/,
    );

    const bad = await testContext({ fetch: server().fetch, env: { TRACES_TOKEN: "tok" } });
    await expect(runUpload(bad, [SID], { ...opts, collection: "not a ref" })).rejects.toThrow(
      /Not a collection/,
    );
  });
});

describe("describeResult", () => {
  const base: UploadResult = {
    traceId: "t_1",
    status: "draft",
    url: "https://x/drafts/t_1",
    isUpdate: false,
    timedOut: false,
    blocked: false,
    lastError: null,
    riskFlags: [],
  };
  it("appends where the trace went", () => {
    expect(describeResult({ ...base })).toBe("draft ready for review: https://x/drafts/t_1");
    expect(describeResult({ ...base, collectionId: "col_1" }, "a/b")).toBe(
      "draft ready for review: https://x/drafts/t_1 · added to a/b",
    );
    expect(describeResult({ ...base, collectionId: "col_1", timedOut: true }, "a/b")).toBe(
      "still processing; check https://x/drafts/t_1; it will be added to a/b",
    );
    expect(describeResult({ ...base, status: "failed", collectionId: "col_1" }, "a/b")).toBe(
      "processing failed",
    );
  });
});

describe("traces preview", () => {
  it("writes the redacted JSON without any network access", async () => {
    const { root } = await stageFixture("claude-code", "claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    const fetchSpy = vi.fn(async () => {
      throw new Error("network used");
    });
    const ctx = await testContext({ fetch: fetchSpy as never, env: {} });
    const out = join(await tempDir(), "preview.json");
    expect(await runPreview(ctx, SID, { out, ner: false, agent: "claude-code" })).toBe(0);
    const trace = JSON.parse(await readFile(out, "utf8"));
    expect(trace.schema).toBe("traces.host/v1");
    expect(trace.redaction.passes[0]).toMatch(/client/);
    expect(JSON.stringify(trace)).not.toContain(root);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(stderr).toContain("redacted:");
    expect((await stat(out)).mode & 0o777).toBe(0o600);
  });

  it("--surrogates prints the training-ready form with synthetic values", async () => {
    const { root } = await stageFixture("claude-code", "claude");
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    const ctx = await testContext({ env: {} });
    await runConfigSet(ctx, "deny", ["screenshot"]);
    const dir = await tempDir();
    const plain = join(dir, "plain.json");
    const syn = join(dir, "syn.json");
    expect(await runPreview(ctx, SID, { out: plain, ner: false, agent: "claude-code" })).toBe(0);
    expect(
      await runPreview(ctx, SID, { out: syn, ner: false, agent: "claude-code", surrogates: true }),
    ).toBe(0);
    const a = JSON.parse(await readFile(plain, "utf8"));
    const b = JSON.parse(await readFile(syn, "utf8"));
    const placeholders = JSON.stringify(a.messages).match(/\[REDACTED_[A-Z0-9_]+_\d+\]/g) ?? [];
    expect(placeholders.length).toBeGreaterThan(0);
    expect(JSON.stringify(b.messages)).not.toMatch(/\[REDACTED_[A-Z0-9_]+_\d+\]/);
    expect(b.redaction.surrogates.version).toBe("surrogates@1");
    expect(Object.keys(b.redaction.surrogates.map)).toEqual(
      expect.arrayContaining([...new Set(placeholders)]),
    );
  });
});

describe("traces config", () => {
  it("sets, validates and reads back values", async () => {
    const ctx = await testContext();
    await runConfigSet(ctx, "deny", ["Acme Corp", "falcon, Acme Corp"]);
    await runConfigSet(ctx, "ner", ["off"]);
    await runConfigEditList(ctx, "add", "allow", ["my-oss"]);
    stdout = "";
    await runConfigGet(ctx, "deny");
    expect(stdout).toBe("Acme Corp\nfalcon\n");
    const toml = await readFile(ctx.paths.redactConfig, "utf8");
    expect(toml).toMatch(/ner = false/);
    expect(toml).toMatch(/allow = \[ "my-oss" \]/);
    await expect(runConfigSet(ctx, "ner", ["maybe"])).rejects.toThrow(/true or false/);
    await expect(runConfigSet(ctx, "colour", ["x"])).rejects.toThrow(/unknown key/);
    await runConfigEditList(ctx, "remove", "deny", ["acme corp"]);
    expect((await ctx.loadConfig()).deny).toEqual(["falcon"]);
  });

  it("re-enabling NER clears every declined download", async () => {
    const ctx = await testContext();
    await ctx.state.update((s) => {
      s.nerDeclined = ["small", "large"];
    });
    await runConfigSet(ctx, "ner", ["true"]);
    expect((await ctx.state.read()).nerDeclined).toEqual([]);
  });

  it("choosing a NER model clears only that model's declined download", async () => {
    const ctx = await testContext();
    await ctx.state.update((s) => {
      s.nerDeclined = ["small", "large"];
    });
    await runConfigSet(ctx, "ner_model", ["large"]);
    expect((await ctx.loadConfig()).ner_model).toBe("large");
    expect((await ctx.state.read()).nerDeclined).toEqual(["small"]);
    await expect(runConfigSet(ctx, "ner_model", ["xl"])).rejects.toThrow(/small, large/);
  });
});

describe("traces doctor helpers", () => {
  it("warns about Claude Code's default 30-day retention", async () => {
    const dir = await tempDir();
    const r = await claudeRetentionDays({ CLAUDE_CONFIG_DIR: dir }, dir);
    expect(r).toMatchObject({ days: 30, explicit: false });
    expect(retentionWarning(r)).toMatch(/cleanupPeriodDays/);
    expect(retentionWarning({ days: 365, settingsPath: "x" })).toBeNull();
  });
});

describe("traces pull", () => {
  it("parses collection URLs and ids", () => {
    expect(parseCollectionTarget("https://traces.host/c/col_123")).toEqual({ id: "col_123" });
    expect(parseCollectionTarget("https://traces.host/c/c_AbCdEfGh1234")).toEqual({
      id: "c_AbCdEfGh1234",
    });
    expect(parseCollectionTarget("https://traces.host/c/ada/rust-evals/traces?x=1")).toEqual({
      owner: "ada",
      name: "rust-evals",
    });
    expect(parseCollectionTarget("ada/rust-evals")).toEqual({ owner: "ada", name: "rust-evals" });
    expect(parseCollectionTarget("col_abc")).toEqual({ id: "col_abc" });
    expect(() => parseCollectionTarget("https://traces.host/u/someone")).toThrow();
  });

  it("resolves owner/name before creating the export", async () => {
    const srv = mockFetch({
      [`GET ${API}/api/v1/collections/resolve`]: () => json(200, collectionJson()),
      [`POST ${API}/api/v1/exports`]: () =>
        json(200, {
          id: "ex_1",
          status: "ready",
          format: "canonical",
          collectionId: "col_1",
          traceCount: 1,
          excludedCount: 0,
          excludedReasons: null,
          sizeBytes: 2,
          downloadUrl: "https://bucket.test/ex_1.zip",
          error: null,
          createdAt: "2026-11-28",
          expiresAt: null,
        }),
      "GET https://bucket.test/ex_1.zip": () => new Response("PK", { status: 200 }),
    });
    const ctx = await testContext({ fetch: srv.fetch, env: { TRACES_TOKEN: "tok" } });
    const out = join(await tempDir(), "c.zip");
    expect(await runPull(ctx, "jdoe/rust-evals", { out, sleep: async () => {} })).toBe(out);
    const exp = srv.calls.find((c) => c.url.endsWith("/api/v1/exports"))!;
    expect(jsonBody(exp)).toMatchObject({ collectionId: "col_1" });
  });

  it("creates an export, polls until ready and downloads the zip without auth headers", async () => {
    const job = (status: string, over = {}) => ({
      id: "ex_1",
      status,
      format: "canonical",
      collectionId: "col_1",
      traceCount: 2,
      excludedCount: 0,
      excludedReasons: null,
      sizeBytes: 5,
      downloadUrl: null,
      error: null,
      createdAt: "2026-11-28",
      expiresAt: null,
      ...over,
    });
    const srv = mockFetch({
      [`POST ${API}/api/v1/exports`]: () => json(200, job("queued")),
      [`GET ${API}/api/v1/exports/ex_1`]: [
        () => json(200, job("building")),
        () => json(200, job("ready", { downloadUrl: "https://bucket.test/ex_1.zip?sig=1" })),
      ],
      "GET https://bucket.test/ex_1.zip": () =>
        new Response("PK\u0003\u0004z", { status: 200, headers: { "content-length": "5" } }),
    });
    const ctx = await testContext({ fetch: srv.fetch, env: { TRACES_TOKEN: "tok" } });
    const out = join(await tempDir(), "c.zip");
    const sleeps: number[] = [];
    expect(
      await runPull(ctx, "https://traces.host/c/col_1", {
        out,
        sleep: async (ms) => void sleeps.push(ms),
      }),
    ).toBe(out);
    expect(await readFile(out, "utf8")).toBe("PK\u0003\u0004z");
    expect(jsonBody(srv.calls[0]!)).toEqual({
      collectionId: "col_1",
      format: "canonical",
      includeReasoning: true,
      replacements: "surrogates",
    });
    const dl = srv.calls.find((c) => c.url.startsWith("https://bucket.test"))!;
    expect(dl.headers.authorization).toBeUndefined();
    expect(sleeps).toEqual([2000, 2000]);
  });
});
