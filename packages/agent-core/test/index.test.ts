import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseTrace } from "@traces-host/format";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentCore } from "../src/index.js";
import type { SyncEvent } from "../src/types.js";
import { FakeServer, jsonResponse, makeSession, T0, tempDir } from "./helpers.js";

let tmp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  tmp = await tempDir("agent-core-index-");
});
afterEach(async () => {
  await tmp.cleanup();
});

function server(): FakeServer {
  return new FakeServer()
    .on("GET /api/v1/me", () =>
      jsonResponse(200, {
        id: "u_1",
        username: "octo-dev",
        displayName: null,
        avatarUrl: null,
        reputation: 0,
        role: "user",
        canVote: false,
        tosAcceptedAt: null,
      }),
    )
    .on("POST /api/v1/uploads", (req) =>
      jsonResponse(200, {
        uploadId: "up_1",
        traceId: "trc_1",
        isUpdate: false,
        putUrl: "https://bucket.test/up_1.json.gz",
        putHeaders: {
          "content-length": String((req.json as { sizeBytes: number }).sizeBytes),
          "content-type": "application/gzip",
        },
        expiresAt: new Date(T0 + 600_000).toISOString(),
      }),
    )
    .on("PUT /up_1.json.gz", () => new Response(null, { status: 200 }))
    .on("POST /api/v1/uploads/up_1/complete", () =>
      jsonResponse(200, { traceId: "trc_1", status: "processing" }),
    );
}

describe("createAgentCore", () => {
  it("syncs a session end to end: identity, conversion, redaction, upload, persisted state", async () => {
    const fake = server();
    const events: SyncEvent[] = [];
    const core = createAgentCore({
      apiUrl: "https://traces.test",
      clientVersion: "1.2.3",
      stateDir: join(tmp.dir, "state"),
      modelCacheDir: join(tmp.dir, "models"),
      redactConfigPath: join(tmp.dir, "redact.toml"),
      getApiKey: async () => "th_key_123",
      loadSession: async (id) =>
        makeSession(id, ["Contact me at jamie.doak@doakfamily-mail.net about the deploy"]),
      onStatus: (e) => events.push(e),
      fetch: fake.fetch,
      now: () => new Date(T0),
    });

    const status = await core.sync.syncNow("ses_e2e");
    expect(status).toMatchObject({
      state: "synced",
      traceId: "trc_1",
      traceUrl: "https://traces.test/drafts/trc_1",
      lastSyncedAt: new Date(T0).toISOString(),
    });
    // ner_disabled: no model is cached and there's no confirmModelDownload, so nothing downloads.
    expect(status.riskFlags.map((f) => f.code)).toContain("ner_disabled");
    expect(events.map((e) => e.status.state)).toEqual(["syncing", "synced"]);
    expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /api/v1/me",
      "POST /api/v1/uploads",
      "PUT /up_1.json.gz",
      "POST /api/v1/uploads/up_1/complete",
    ]);

    const put = fake.requests[2]!;
    const uploaded = gunzipSync(put.body!).toString("utf8");
    expect(uploaded).not.toContain("jamie.doak@doakfamily-mail.net");
    const parsed = parseTrace(JSON.parse(uploaded));
    expect(parsed.ok && parsed.trace.source.agent).toBe("traces-code");

    // whoami runs once per sign-in, not per sync.
    await core.sync.syncNow("ses_other");
    expect(fake.count("GET /api/v1/me")).toBe(1);

    await core.dispose();
    const state = JSON.parse(readFileSync(join(tmp.dir, "state", "traces-sync.json"), "utf8"));
    expect(state.githubUsername).toBe("octo-dev");
    expect(state.sessions.ses_e2e.traceId).toBe("trc_1");
  });

  it("exposes the contract surface", async () => {
    const core = createAgentCore({
      apiUrl: "https://traces.test",
      clientVersion: "1.2.3",
      stateDir: join(tmp.dir, "state"),
      getApiKey: async () => null,
      loadSession: async () => null,
      fetch: server().fetch,
    });
    expect(typeof core.auth.startDeviceLogin).toBe("function");
    expect(typeof core.gateway.sign).toBe("function");
    expect(core.sync.list()).toEqual([]);
    expect(await core.auth.whoami()).toBeNull();
    await core.dispose();
  });
});
