import { readFile, utimes } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import type { SessionRef } from "@traces-host/parsers";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config.js";
import { type PreparedTrace, prepareTrace, RedactionContext } from "../src/core/redaction.js";
import { discover, sessionState } from "../src/core/sessions.js";
import { sourceKeyHash } from "../src/core/state.js";
import { BlockedTraceError, uploadPrepared } from "../src/core/upload.js";
import { sha256Hex } from "../src/util/hash.js";
import {
  json,
  jsonBody,
  mockFetch,
  stageFixture,
  stubCollectHints,
  testContext,
} from "./helpers.js";

const SID = "11111111-1111-4111-8111-111111111111";
const API = "https://traces.test";
const PUT_URL = "https://bucket.test/incoming/up_1.json.gz?X-Amz-Signature=abc";

function traceDetail(status: string, over: Record<string, unknown> = {}) {
  return {
    id: "t_1",
    title: "x",
    status,
    author: { id: "u1", username: "jdoe", displayName: null, avatarUrl: null, reputation: 0 },
    agent: "claude-code",
    primaryModel: null,
    models: [],
    languages: [],
    tags: [],
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    messageCount: 4,
    toolCallCount: 0,
    turnCount: 1,
    upvotes: 0,
    downvotes: 0,
    quality: 0.5,
    myVote: null,
    publishedAt: null,
    createdAt: "2026-11-28T00:00:00Z",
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
    sizeBytes: 100,
    redactionCounts: {},
    riskFlags: [],
    redactorVersions: [],
    blocked: false,
    lastError: null,
    downloadCount: 0,
    revision: 1,
    isOwner: true,
    ...over,
  };
}

function fakeServer(opts: { statuses?: string[]; putStatus?: number } = {}) {
  const statuses = [...(opts.statuses ?? ["processing", "draft"])];
  return mockFetch({
    [`POST ${API}/api/v1/uploads/up_1/complete`]: () =>
      json(200, { traceId: "t_1", status: "processing" }),
    [`POST ${API}/api/v1/uploads`]: (req) => {
      const b = jsonBody<{ sizeBytes: number; sha256: string }>(req);
      return json(200, {
        uploadId: "up_1",
        traceId: "t_1",
        isUpdate: false,
        putUrl: PUT_URL,
        putHeaders: {
          "content-length": String(b.sizeBytes),
          "content-type": "application/gzip",
          "x-amz-checksum-sha256": Buffer.from(b.sha256, "hex").toString("base64"),
        },
        expiresAt: "2026-11-28T01:00:00Z",
      });
    },
    [`PUT ${PUT_URL}`]: () => new Response("", { status: opts.putStatus ?? 200 }),
    [`GET ${API}/api/v1/traces/t_1`]: () =>
      json(200, traceDetail(statuses.length > 1 ? statuses.shift()! : statuses[0]!)),
  });
}

describe("upload pipeline", () => {
  let refs: SessionRef[];
  let ref: SessionRef;
  let prepared: PreparedTrace;
  const rctx = new RedactionContext(DEFAULT_CONFIG, "jdoe", null, stubCollectHints as never);

  beforeAll(async () => {
    const { tmp, root } = await stageFixture("claude-code", "claude");
    refs = await discover({ home: tmp, env: { CLAUDE_CONFIG_DIR: root }, agents: ["claude-code"] });
    ref = refs.find((r) => r.sessionId === SID)!;
    prepared = await prepareTrace(ref, rctx);
  });

  it("prepares a redacted canonical trace with stable hashes", async () => {
    expect(prepared.trace.schema).toBe("traces.host/v1");
    expect(prepared.trace.redaction?.passes.at(-1)).toMatch(/\(client\)$/);
    expect(prepared.keyHash).toBe(sha256Hex(`claude-code:${SID}`));
    expect(prepared.json).toBe(JSON.stringify(prepared.trace));
    expect(prepared.contentSha256).toBe(sha256Hex(prepared.json));
    expect(prepared.json).not.toContain(ref.projectPath!);
    const again = await prepareTrace(ref, rctx);
    expect(again.sourceSha256).toBe(prepared.sourceSha256);
  });

  it("uploads gzip with a matching sha256, forwards presigned headers and records state", async () => {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const server = fakeServer();
    const phases: string[] = [];
    const sleeps: number[] = [];
    const r = await uploadPrepared(prepared, {
      client: new (await import("../src/api/client.js")).ApiClient({
        baseUrl: API,
        fetch: server.fetch,
        tokens: ctx.auth,
      }),
      state: ctx.state,
      publish: false,
      onProgress: (p) => phases.push(p.phase),
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(r).toMatchObject({
      traceId: "t_1",
      status: "draft",
      url: `${API}/drafts/t_1`,
      timedOut: false,
    });

    const create = server.calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/api/v1/uploads"),
    )!;
    const put = server.calls.find((c) => c.method === "PUT")!;
    const body = jsonBody<Record<string, unknown>>(create);
    expect(body).toEqual({
      agent: "claude-code",
      sourceKeyHash: sourceKeyHash("claude-code", SID),
      sizeBytes: put.body!.length,
      sha256: sha256Hex(put.body!),
      publish: false,
    });
    expect(gunzipSync(put.body!).toString("utf8")).toBe(prepared.json);
    expect(put.headers["content-length"]).toBe(String(put.body!.length));
    expect(put.headers["x-amz-checksum-sha256"]).toBe(
      Buffer.from(sha256Hex(put.body!), "hex").toString("base64"),
    );
    expect(put.headers.authorization).toBeUndefined();
    expect(create.headers.authorization).toBe("Bearer tok");
    expect(phases).toContain("upload");
    expect(phases.at(-1)).toBe("done");
    expect(sleeps).toEqual([2000]);

    const st = JSON.parse(await readFile(ctx.paths.uploadsState, "utf8"));
    expect(st.uploads[prepared.keyHash]).toMatchObject({
      traceId: "t_1",
      contentSha256: prepared.contentSha256,
      sourceSha256: prepared.sourceSha256,
      sourceMtimeMs: ref.mtimeMs,
      published: false,
    });
    const local = await ctx.state.read();
    expect(sessionState(ref, local, ref.mtimeMs + 10 * 60_000)).toBe("uploaded");
    expect(
      sessionState({ ...ref, mtimeMs: ref.mtimeMs + 5000 }, local, ref.mtimeMs + 10 * 60_000),
    ).toBe("changed");
    expect(sessionState(ref, local, ref.mtimeMs + 1000)).toBe("active");
  });

  it("detects a changed session after the file is modified", async () => {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const server = fakeServer({ statuses: ["published"] });
    const { ApiClient } = await import("../src/api/client.js");
    const r = await uploadPrepared(prepared, {
      client: new ApiClient({ baseUrl: API, fetch: server.fetch, tokens: ctx.auth }),
      state: ctx.state,
      publish: true,
      sleep: async () => {},
    });
    expect(r.url).toBe(`${API}/t/t_1`);
    expect((await ctx.state.read()).uploads[prepared.keyHash]?.published).toBe(true);
    const d = new Date(ref.mtimeMs + 60_000);
    await utimes(ref.path, d, d);
    const fresh = (
      await discover({
        home: "/nonexistent",
        env: { CLAUDE_CONFIG_DIR: ref.path.split("/projects/")[0] },
        agents: ["claude-code"],
      })
    ).find((x) => x.sessionId === SID)!;
    expect(sessionState(fresh, await ctx.state.read(), fresh.mtimeMs + 10 * 60_000)).toBe(
      "changed",
    );
  });

  it("stops polling after the timeout and still links the draft", async () => {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const server = fakeServer({ statuses: ["processing"] });
    const { ApiClient } = await import("../src/api/client.js");
    let t = 0;
    const r = await uploadPrepared(prepared, {
      client: new ApiClient({ baseUrl: API, fetch: server.fetch, tokens: ctx.auth }),
      state: ctx.state,
      publish: false,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      pollTimeoutMs: 10_000,
    });
    expect(r).toMatchObject({ timedOut: true, status: "processing", url: `${API}/drafts/t_1` });
  });

  it("refuses blocked traces without any network call", async () => {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const server = fakeServer();
    const { ApiClient } = await import("../src/api/client.js");
    const blocked: PreparedTrace = {
      ...prepared,
      blocked: true,
      report: {
        ...prepared.report,
        verification: {
          passed: false,
          findings: [
            { category: "secret", rule: "aws", field: "tool_result", preview: "AKIA…(20 chars)" },
          ],
        },
      },
    };
    await expect(
      uploadPrepared(blocked, {
        client: new ApiClient({ baseUrl: API, fetch: server.fetch, tokens: ctx.auth }),
        state: ctx.state,
        publish: false,
      }),
    ).rejects.toBeInstanceOf(BlockedTraceError);
    expect(server.calls).toHaveLength(0);
    expect((await ctx.state.read()).uploads).toEqual({});
  });

  it("surfaces storage failures", async () => {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const server = fakeServer({ putStatus: 403 });
    const { ApiClient } = await import("../src/api/client.js");
    await expect(
      uploadPrepared(prepared, {
        client: new ApiClient({ baseUrl: API, fetch: server.fetch, tokens: ctx.auth }),
        state: ctx.state,
        publish: false,
      }),
    ).rejects.toThrow(/HTTP 403/);
    expect((await ctx.state.read()).uploads).toEqual({});
  });
});
