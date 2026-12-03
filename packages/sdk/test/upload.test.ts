import { mkdir, readFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { sessionKey as agentSessionKey } from "@traces-host/agent-protocol";
import { parseSession, type SessionRef } from "@traces-host/parsers";
import type { NerBackend } from "@traces-host/redact";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config.js";
import {
  nerPartial,
  nerRequiredForPublish,
  type PreparedTrace,
  prepareTrace,
  RedactionContext,
} from "../src/core/redaction.js";
import { discover, sessionState } from "../src/core/sessions.js";
import { sourceKeyHash } from "../src/core/state.js";
import {
  BlockedTraceError,
  NerRequiredForPublishError,
  uploadPrepared,
} from "../src/core/upload.js";
import { sha256Hex } from "../src/util/hash.js";
import {
  FIXTURES,
  json,
  jsonBody,
  mockFetch,
  stageFixture,
  stubCollectHints,
  TEST_CLIENT,
  tempDir,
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
  // A deliberate --no-ner run, so these tests may publish.
  const rctx = new RedactionContext(DEFAULT_CONFIG, "jdoe", null, {
    collect: stubCollectHints as never,
    nerOptOut: true,
  });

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

  it("rewrites the other working directories the parser reports", async () => {
    const p = await prepareTrace(ref, rctx, {
      parse: async (r) => {
        const parsed = await parseSession(r);
        const m = parsed.trace.messages[0]!;
        if (m.role === "user")
          m.content.push({ type: "text", text: "see /srv/zz-client/rocket-wt/a.ts" });
        return { ...parsed, extraRoots: ["/srv/zz-client/rocket-wt"] };
      },
    });
    expect(p.json).toContain("/workspace/project-2/a.ts");
    expect(p.json).not.toContain("zz-client");
  });

  it("uploads gzip with a matching sha256, forwards presigned headers and records state", async () => {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const server = fakeServer();
    const phases: string[] = [];
    const sleeps: number[] = [];
    const r = await uploadPrepared(prepared, {
      client: new (await import("../src/api/client.js")).ApiClient({
        baseUrl: API,
        client: TEST_CLIENT,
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
      client: new ApiClient({
        baseUrl: API,
        client: TEST_CLIENT,
        fetch: server.fetch,
        tokens: ctx.auth,
      }),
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
      client: new ApiClient({
        baseUrl: API,
        client: TEST_CLIENT,
        fetch: server.fetch,
        tokens: ctx.auth,
      }),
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
        client: new ApiClient({
          baseUrl: API,
          client: TEST_CLIENT,
          fetch: server.fetch,
          tokens: ctx.auth,
        }),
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
        client: new ApiClient({
          baseUrl: API,
          client: TEST_CLIENT,
          fetch: server.fetch,
          tokens: ctx.auth,
        }),
        state: ctx.state,
        publish: false,
      }),
    ).rejects.toThrow(/HTTP 403/);
    expect((await ctx.state.read()).uploads).toEqual({});
  });
});

describe("publishing needs name detection unless the user opted out", () => {
  let ref: SessionRef;
  beforeAll(async () => {
    const { tmp, root } = await stageFixture("claude-code", "claude");
    const refs = await discover({
      home: tmp,
      env: { CLAUDE_CONFIG_DIR: root },
      agents: ["claude-code"],
    });
    ref = refs.find((r) => r.sessionId === SID)!;
  });

  const quiet: NerBackend = {
    name: "fake-ner",
    labels: ["person"],
    detect: async (t) => t.map(() => []),
  };
  const broken: NerBackend = {
    name: "broken-ner",
    labels: ["person"],
    detect: async () => Promise.reject(new Error("onnx exploded at /Users/jdoe/x")),
  };
  const cases: {
    name: string;
    ner: NerBackend | null;
    opts: {
      nerStatus?: "disabled" | "declined" | "not-downloaded" | "unavailable";
      nerOptOut?: boolean;
    };
    publish: boolean;
    flag: string;
    message?: RegExp;
  }[] = [
    { name: "loaded", ner: quiet, opts: {}, publish: true, flag: "" },
    {
      name: "disabled on purpose",
      ner: null,
      opts: { nerStatus: "disabled", nerOptOut: true },
      publish: true,
      flag: "ner_disabled",
    },
    {
      name: "declined",
      ner: null,
      opts: { nerStatus: "declined" },
      publish: false,
      flag: "ner_not_run",
      message:
        /you declined downloading the low-strength name detector, bert-base-NER \(~110 MB\).*--download-ner/,
    },
    {
      name: "not downloaded",
      ner: null,
      opts: { nerStatus: "not-downloaded" },
      publish: false,
      flag: "ner_not_run",
      message: /bert-base-NER \(~110 MB\), isn't downloaded.*--download-ner.*--no-ner/,
    },
    {
      name: "unavailable",
      ner: null,
      opts: { nerStatus: "unavailable" },
      publish: false,
      flag: "ner_not_run",
      message: /can't run on this computer.*--no-ner/,
    },
    {
      name: "failed",
      ner: broken,
      opts: {},
      publish: false,
      flag: "ner_failed",
      message: /failed while redacting.*--no-ner/,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: ${c.publish ? "publishes" : "refuses to publish"}, drafts always upload`, async () => {
      const rctx = new RedactionContext(DEFAULT_CONFIG, "jdoe", c.ner, {
        collect: stubCollectHints as never,
        ...c.opts,
      });
      const p = await prepareTrace(ref, rctx);
      if (c.flag) expect(p.trace.redaction?.risk_flags?.map((f) => f.code)).toContain(c.flag);
      const { ApiClient } = await import("../src/api/client.js");
      const run = async (publish: boolean) => {
        const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
        const server = fakeServer({ statuses: [publish ? "published" : "draft"] });
        const result = uploadPrepared(p, {
          client: new ApiClient({
            baseUrl: API,
            client: TEST_CLIENT,
            fetch: server.fetch,
            tokens: ctx.auth,
          }),
          state: ctx.state,
          publish,
          sleep: async () => {},
        });
        return { result, server, ctx };
      };
      const draft = await run(false);
      expect((await draft.result).status).toBe("draft");
      const pub = await run(true);
      if (c.publish) {
        expect((await pub.result).status).toBe("published");
      } else {
        const err = await pub.result.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NerRequiredForPublishError);
        expect((err as Error).message).toMatch(c.message!);
        expect((err as Error).message).not.toContain("/Users/jdoe");
        expect(pub.server.calls).toHaveLength(0);
        expect((await pub.ctx.state.read()).uploads).toEqual({});
      }
    });
  }
});

describe("publishing a trace NER only partly scanned (ner_budget_exceeded)", () => {
  let ref: SessionRef;
  beforeAll(async () => {
    const { tmp, root } = await stageFixture("claude-code", "claude");
    const refs = await discover({
      home: tmp,
      env: { CLAUDE_CONFIG_DIR: root },
      agents: ["claude-code"],
    });
    ref = refs.find((r) => r.sessionId === SID)!;
  });
  const quiet: NerBackend = {
    name: "fake-ner",
    labels: ["person"],
    detect: async (t) => t.map(() => []),
  };
  /** The fixture is far below the 2 MB budget, so the flag is added as the redactor would. */
  async function partial(allowPartialNer?: boolean) {
    const rctx = new RedactionContext(DEFAULT_CONFIG, "jdoe", quiet, {
      collect: stubCollectHints as never,
      allowPartialNer,
    });
    const p = await prepareTrace(ref, rctx);
    expect(nerPartial(p)).toBe(false);
    expect(nerRequiredForPublish(p)).toBe(false);
    p.report.riskFlags.push({
      code: "ner_budget_exceeded",
      severity: "high",
      message: "10 bytes of text exceeded the NER budget",
    });
    return p;
  }
  async function upload(p: PreparedTrace, publish: boolean) {
    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const server = fakeServer({ statuses: [publish ? "published" : "draft"] });
    const { ApiClient } = await import("../src/api/client.js");
    const result = uploadPrepared(p, {
      client: new ApiClient({
        baseUrl: API,
        client: TEST_CLIENT,
        fetch: server.fetch,
        tokens: ctx.auth,
      }),
      state: ctx.state,
      publish,
      sleep: async () => {},
    });
    return { result, server };
  }

  it("refuses to publish unless the user accepted it; drafts always upload", async () => {
    const p = await partial();
    expect(nerPartial(p)).toBe(true);
    expect(nerRequiredForPublish(p)).toBe(true);
    expect((await (await upload(p, false)).result).status).toBe("draft");
    const pub = await upload(p, true);
    const err = await pub.result.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NerRequiredForPublishError);
    expect((err as NerRequiredForPublishError).nerStatus).toBe("partial");
    expect((err as Error).message).toMatch(
      /more text than name detection scans.*--allow-partial-ner/,
    );
    expect((err as Error).message).not.toMatch(/--no-ner/);
    expect(pub.server.calls).toHaveLength(0);
  });

  it("publishes with allowPartialNer", async () => {
    const p = await partial(true);
    expect(p.allowPartialNer).toBe(true);
    expect(nerRequiredForPublish(p)).toBe(false);
    expect((await (await upload(p, true)).result).status).toBe("published");
  });

  it("a failed NER run still needs --no-ner, partial or not", async () => {
    const p = await partial(true);
    p.report.riskFlags.push({ code: "ner_failed", severity: "high", message: "x" });
    expect(nerRequiredForPublish(p)).toBe(true);
    expect(new NerRequiredForPublishError(p).nerStatus).toBe("failed");
  });
});

/**
 * A Traces Code database (upstream's session tables, pinned in fixtures/traces-code/schema.sql)
 * holding a root session whose subagent made a signed inference request of its own.
 */
async function tracesCodeHome(): Promise<string> {
  const home = await tempDir();
  const dir = join(home, "xdg", "traces-code");
  await mkdir(dir, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "opencode.db"), { enableForeignKeyConstraints: false });
  db.exec(await readFile(join(FIXTURES, "traces-code", "schema.sql"), "utf8"));
  const t = 1764547200000;
  const session = db.prepare(
    "insert into session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) values (?, 'prj', ?, ?, '/home/dev/demo', ?, '0.1.0', ?, ?)",
  );
  session.run("ses_tc_root", null, "root", "Fix the parser", t, t);
  session.run("ses_tc_child", "ses_tc_root", "child", "Explore callers", t + 10, t + 10);
  const message = db.prepare(
    "insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?)",
  );
  const part = db.prepare(
    "insert into session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) values (?, ?, 0, 'text', null, ?, ?, ?)",
  );
  for (const [sid, n, prompt, answer] of [
    ["ses_tc_root", 0, "Fix the date parser.", "Fixed."],
    ["ses_tc_child", 10, "Find the callers.", "Two callers."],
  ] as const) {
    message.run(
      `msg_${sid}_1`,
      sid,
      "user",
      1,
      t + n,
      t + n,
      JSON.stringify({ text: prompt, time: { created: t + n } }),
    );
    message.run(
      `msg_${sid}_2`,
      sid,
      "assistant",
      2,
      t + n + 1,
      t + n + 1,
      JSON.stringify({
        agent: "build",
        model: { id: "tc-sonnet", providerID: "traces" },
        content: [],
        time: { created: t + n + 1, completed: t + n + 2 },
      }),
    );
    part.run(
      `msg_${sid}_2`,
      sid,
      t + n + 1,
      t + n + 1,
      JSON.stringify({ type: "text", text: answer }),
    );
  }
  db.close();
  return home;
}

describe("Traces Code sessions", () => {
  it("upload under the key the agent signs the root session's inference with", async () => {
    const home = await tracesCodeHome();
    const refs = await discover({
      home,
      env: { XDG_DATA_HOME: join(home, "xdg") },
      agents: ["traces-code"],
    });
    expect(refs.map((r) => r.sessionId)).toEqual(["ses_tc_root"]);
    const rctx = new RedactionContext(DEFAULT_CONFIG, "jdoe", null, {
      collect: stubCollectHints as never,
    });
    const prepared = await prepareTrace(refs[0]!, rctx);
    // The subagent is uploaded inside its root's trace (its id pseudonymized like any other).
    expect(prepared.trace.subagents).toHaveLength(1);
    expect(JSON.stringify(prepared.trace.subagents[0]!.messages)).toContain("Two callers.");
    // Credit for a published Traces Code trace joins on this key (`x-tc-session`), which the agent
    // sends for the root session's requests and for every subagent's.
    expect(prepared.keyHash).toBe(await agentSessionKey("ses_tc_root"));

    const ctx = await testContext({ env: { TRACES_TOKEN: "tok" } });
    const server = fakeServer();
    const { ApiClient } = await import("../src/api/client.js");
    await uploadPrepared(prepared, {
      client: new ApiClient({
        baseUrl: API,
        client: TEST_CLIENT,
        fetch: server.fetch,
        tokens: ctx.auth,
      }),
      state: ctx.state,
      publish: false,
      sleep: async () => {},
    });
    const create = server.calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/api/v1/uploads"),
    )!;
    expect(jsonBody(create)).toMatchObject({
      agent: "traces-code",
      sourceKeyHash: await agentSessionKey("ses_tc_root"),
    });
  });
});
