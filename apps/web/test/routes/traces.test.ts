import { type BucketSpec, blobKeys, schema } from "@traces-host/core-server";
import {
  gzipTrace,
  sourceKey,
  type TestContext,
  uploadTrace,
} from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { GET as searchCollections } from "@/app/api/v1/collections/search/route";
import { GET as getContent } from "@/app/api/v1/traces/[id]/content/route";
import { GET as download } from "@/app/api/v1/traces/[id]/download/route";
import { POST as publish } from "@/app/api/v1/traces/[id]/publish/route";
import { POST as report, GET as reportForm } from "@/app/api/v1/traces/[id]/report/route";
import {
  DELETE as deleteTrace,
  GET as getTrace,
  PATCH as patchTrace,
} from "@/app/api/v1/traces/[id]/route";
import { POST as unpublish } from "@/app/api/v1/traces/[id]/unpublish/route";
import { DELETE as unvote, PUT as vote } from "@/app/api/v1/traces/[id]/vote/route";
import { GET as search } from "@/app/api/v1/traces/route";
import { POST as completeUpload } from "@/app/api/v1/uploads/[id]/complete/route";
import { POST as createUpload } from "@/app/api/v1/uploads/route";
import { IP_RATE_LIMITS, localIpBuckets } from "@/server/http";
import { issueReportFormToken } from "@/server/report-form";
import { call, createUser, makeTrace, seedTrace, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk, signInAs, signOut } from "../mocks/clerk-server";

const CLI = { "x-traces-client": "cli/0.2.0 redact/0.1.0" };

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
  vi.unstubAllEnvs();
});

describe("uploads", () => {
  it("creates an upload, completes it and processes it into a draft", async () => {
    await userAndSignIn(t, "octocat", "oauth_token");
    const { body: gz, sha256 } = gzipTrace(makeTrace({ title: "Retry fix" }));
    const created = await call(createUpload, "/api/v1/uploads", {
      method: "POST",
      headers: CLI,
      body: {
        agent: "claude-code",
        sourceKeyHash: sourceKey("claude-code:s1"),
        sizeBytes: gz.length,
        sha256,
      },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ isUpdate: false });
    expect(created.body.putUrl).toBeTruthy();

    await t.blobs.put(blobKeys.incoming(created.body.uploadId), gz);
    const done = await call(completeUpload, "/api/v1/uploads/x/complete", {
      method: "POST",
      headers: CLI,
      params: { id: created.body.uploadId },
    });
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ traceId: created.body.traceId, status: "processing" });

    await t.drain();
    const detail = await call(getTrace, "/api/v1/traces/x", {
      params: { id: created.body.traceId },
    });
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ status: "draft", title: "Retry fix", isOwner: true });
  });

  it("rejects uploads over the size limit with 413", async () => {
    await userAndSignIn(t, "octocat", "api_key");
    const r = await call(createUpload, "/api/v1/uploads", {
      method: "POST",
      headers: CLI,
      body: {
        agent: "codex",
        sourceKeyHash: sourceKey("codex:big"),
        sizeBytes: 10 * 1024 * 1024 * 1024,
        sha256: "a".repeat(64),
      },
    });
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe("payload_too_large");
  });

  it("validates the request body", async () => {
    await userAndSignIn(t, "octocat", "api_key");
    const r = await call(createUpload, "/api/v1/uploads", {
      method: "POST",
      headers: CLI,
      body: { agent: "vim" },
    });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("bad_request");
    const bad = await call(createUpload, "/api/v1/uploads", {
      method: "POST",
      headers: CLI,
      body: "{not json",
    });
    expect(bad.status).toBe(400);
  });

  it("answers 426 to uploads without a traces CLI x-traces-client header", async () => {
    await userAndSignIn(t, "octocat", "api_key");
    const { body: gz, sha256 } = gzipTrace(makeTrace());
    const body = {
      agent: "claude-code",
      sourceKeyHash: sourceKey("claude-code:noheader"),
      sizeBytes: gz.length,
      sha256,
    };
    for (const headers of [
      {},
      { "x-traces-client": "" },
      { "x-traces-client": "traces-code/0.1.1" },
      { "x-traces-client": "cli/0.2.0" },
      { "x-traces-client": "curl/8.0" },
    ] as Record<string, string>[]) {
      const r = await call(createUpload, "/api/v1/uploads", { method: "POST", headers, body });
      expect(r.status, JSON.stringify(headers)).toBe(426);
      expect(r.body.error.code).toBe("upgrade_required");
      expect(r.body.error.details).toMatchObject({ reason: "client_required" });
    }
    const done = await call(completeUpload, "/api/v1/uploads/x/complete", {
      method: "POST",
      params: { id: "upload_missing" },
    });
    expect(done.status).toBe(426);
    expect(await t.pg.query("select id from uploads")).toMatchObject({ rows: [] });
  });

  it("fails processing when the trace's own redactor is below MIN_REDACTOR_VERSION", async () => {
    vi.stubEnv("MIN_REDACTOR_VERSION", "0.2.0");
    try {
      await userAndSignIn(t, "octocat", "oauth_token");
      // The header claims a new redactor; the trace says redact@0.1.0.
      const headers = { "x-traces-client": "cli/0.3.0 redact/0.3.0" };
      const { body: gz, sha256 } = gzipTrace(makeTrace());
      const created = await call(createUpload, "/api/v1/uploads", {
        method: "POST",
        headers,
        body: {
          agent: "claude-code",
          sourceKeyHash: sourceKey("claude-code:forged"),
          sizeBytes: gz.length,
          sha256,
        },
      });
      expect(created.status).toBe(201);
      await t.blobs.put(blobKeys.incoming(created.body.uploadId), gz);
      const done = await call(completeUpload, "/api/v1/uploads/x/complete", {
        method: "POST",
        headers,
        params: { id: created.body.uploadId },
      });
      expect(done.status).toBe(200);
      await t.drain();
      const detail = await call(getTrace, "/api/v1/traces/x", {
        params: { id: created.body.traceId },
      });
      expect(detail.body).toMatchObject({ status: "failed" });
      expect(detail.body.lastError).toMatch(/older than the minimum redact@0\.2\.0/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("search", () => {
  it("parses filters from the query string, including includeHidden=false", async () => {
    const alice = await createUser(t, "alice");
    const visible = await seedTrace(t, alice.id, { publish: true, title: "Visible trace" });
    const hidden = await seedTrace(t, alice.id, { publish: true, title: "Hidden trace" });
    await seedTrace(t, alice.id, { publish: true, title: "Codex trace", agent: "codex" });
    await t.pg.query("update traces set quality = 0.1, up_w = 3, down_w = 3 where id = $1", [
      hidden,
    ]);

    const def = await call(search, "/api/v1/traces?agent=claude-code&sort=new&includeHidden=false");
    expect(def.status).toBe(200);
    expect(def.body.items.map((i: { id: string }) => i.id)).toEqual([visible]);

    const withHidden = await call(
      search,
      "/api/v1/traces?agent=claude-code&sort=new&includeHidden=true",
    );
    expect(withHidden.body.items.map((i: { id: string }) => i.id).sort()).toEqual(
      [visible, hidden].sort(),
    );

    const repeated = await call(search, "/api/v1/traces?agent=claude-code&agent=codex&sort=new");
    expect(repeated.body.items).toHaveLength(2);
  });

  it("returns 400 for invalid parameters", async () => {
    expect((await call(search, "/api/v1/traces?limit=1000")).status).toBe(400);
    expect((await call(search, "/api/v1/traces?agent=vim")).status).toBe(400);
    expect((await call(search, "/api/v1/traces?includeHidden=maybe")).status).toBe(400);
  });

  it("never lists drafts", async () => {
    const alice = await createUser(t, "alice");
    await seedTrace(t, alice.id, { title: "Draft only" });
    signInAs("clerk_alice");
    const r = await call(search, "/api/v1/traces?sort=new");
    expect(r.body.items).toEqual([]);
  });
});

describe("anonymous read limits", () => {
  type Limits = Record<"search" | "collectionSearch" | "content", unknown>;
  const limits = IP_RATE_LIMITS as unknown as Limits;
  let saved: Limits;
  beforeEach(() => {
    saved = { ...limits };
    localIpBuckets.clear();
  });
  afterEach(() => {
    Object.assign(limits, saved);
    localIpBuckets.clear();
  });
  const fromIp = (ip: string) => ({ headers: { "x-forwarded-for": ip } });

  it("use the owner's values (docs/plans/PRODUCTION_READINESS_PLAN.md § Owner values)", () => {
    expect(IP_RATE_LIMITS.search).toEqual({ capacity: 30, refillPerSec: 0.5 });
    expect(IP_RATE_LIMITS.collectionSearch).toEqual({ capacity: 30, refillPerSec: 0.5 });
    expect(IP_RATE_LIMITS.content).toEqual({
      capacity: 120,
      refillPerSec: 2,
      bytesPerToken: 1_048_576,
    });
    expect(IP_RATE_LIMITS.convert).toEqual({ capacity: 20, refillPerSec: 20 / 3600 });
  });

  it("allow a burst of 30 searches per IP, then refill one every 2 seconds", async () => {
    // Only Date is faked: the in-process buckets read Date.now(), and time stands still.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const [handler, path] of [
        [search, "/api/v1/traces"],
        [searchCollections, "/api/v1/collections/search"],
      ] as const) {
        const start = Date.parse("2026-12-02T12:00:00Z");
        vi.setSystemTime(start);
        for (let i = 0; i < 30; i++)
          expect((await call(handler, path, fromIp("203.0.113.1"))).status).toBe(200);
        const limited = await call(handler, path, fromIp("203.0.113.1"));
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toBe("2");
        expect((await call(handler, path, fromIp("203.0.113.2"))).status).toBe(200);
        vi.setSystemTime(start + 1_900);
        expect((await call(handler, path, fromIp("203.0.113.1"))).status).toBe(429);
        vi.setSystemTime(start + 2_000);
        expect((await call(handler, path, fromIp("203.0.113.1"))).status).toBe(200);
        expect((await call(handler, path, fromIp("203.0.113.1"))).status).toBe(429);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("limit searches per IP with 429 and retry-after", async () => {
    limits.search = { capacity: 2, refillPerSec: 1 / 60 };
    limits.collectionSearch = { capacity: 1, refillPerSec: 1 / 60 };
    expect((await call(search, "/api/v1/traces", fromIp("203.0.113.1"))).status).toBe(200);
    expect((await call(search, "/api/v1/traces", fromIp("203.0.113.1"))).status).toBe(200);
    const limited = await call(search, "/api/v1/traces", fromIp("203.0.113.1"));
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("rate_limited");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await call(search, "/api/v1/traces", fromIp("203.0.113.2"))).status).toBe(200);

    const path = "/api/v1/collections/search";
    expect((await call(searchCollections, path, fromIp("203.0.113.1"))).status).toBe(200);
    expect((await call(searchCollections, path, fromIp("203.0.113.1"))).status).toBe(429);
  });

  it("weight content requests by the size of the trace sent", async () => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id, { publish: true });
    signOut();
    const {
      rows: [row],
    } = await t.pg.query<{ compressed_bytes: number }>(
      "select compressed_bytes from traces where id = $1",
      [id],
    );
    const size = Number(row!.compressed_bytes);
    // Each 200 costs 1 + floor(4.5) = 5 tokens: two fit in 10, the third has to wait a second.
    limits.content = { capacity: 10, refillPerSec: 1, bytesPerToken: size / 4.5 };
    const opts = { params: { id }, ...fromIp("203.0.113.1") };
    const first = await call(getContent, "/api/v1/traces/x/content", opts);
    expect(first.status).toBe(200);
    expect((await call(getContent, "/api/v1/traces/x/content", opts)).status).toBe(200);
    const limited = await call(getContent, "/api/v1/traces/x/content", opts);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    // A 304 costs only the request.
    localIpBuckets.clear();
    const etag = first.headers.get("etag")!;
    for (let i = 0; i < 10; i++) {
      const r = await call(getContent, "/api/v1/traces/x/content", {
        params: { id },
        headers: { "x-forwarded-for": "203.0.113.1", "if-none-match": etag },
      });
      expect(r.status).toBe(304);
    }
  });
});

describe("trace visibility and downloads", () => {
  it("hides drafts from everyone but the owner", async () => {
    const owner = await createUser(t, "owner");
    await createUser(t, "other");
    const id = await seedTrace(t, owner.id);

    signOut();
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id } })).status).toBe(404);
    signInAs("clerk_other");
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id } })).status).toBe(404);
    expect((await call(getContent, "/api/v1/traces/x/content", { params: { id } })).status).toBe(
      404,
    );
    signInAs("clerk_owner");
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id } })).status).toBe(200);
    const content = await call(getContent, "/api/v1/traces/x/content", { params: { id } });
    expect(content.status).toBe(200);
    expect(content.body.schema).toBe("traces.host/v1");
  });

  it("serves published content with an ETag and 304s", async () => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id, { publish: true });
    signOut();
    const first = await call(getContent, "/api/v1/traces/x/content", { params: { id } });
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"r\d+-/);
    const again = await call(getContent, "/api/v1/traces/x/content", {
      params: { id },
      headers: { "if-none-match": etag! },
    });
    expect(again.status).toBe(304);
  });

  it("streams the stored gzip as is when the client accepts gzip", async () => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id, { publish: true });
    signOut();
    const {
      rows: [row],
    } = await t.pg.query<{ blob_key: string }>("select blob_key from traces where id = $1", [id]);
    const stored = await t.blobs.head(row!.blob_key);
    const gz = await call(getContent, "/api/v1/traces/x/content", {
      params: { id },
      headers: { "accept-encoding": "gzip, deflate, br" },
    });
    expect(gz.status).toBe(200);
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    expect(gz.headers.get("content-length")).toBe(String(stored!.size));
    expect(gz.headers.get("vary")).toBe("accept-encoding");
    expect(gz.headers.get("content-type")).toBe("application/json");
    expect(gz.body.schema).toBe("traces.host/v1");

    const cached = await call(getContent, "/api/v1/traces/x/content", {
      params: { id },
      headers: { "accept-encoding": "gzip", "if-none-match": gz.headers.get("etag")! },
    });
    expect(cached.status).toBe(304);
  });

  it("gunzips content for clients that don't accept gzip", async () => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id, { publish: true });
    signOut();
    for (const acceptEncoding of [undefined, "identity", "gzip;q=0, br"]) {
      const r = await call(getContent, "/api/v1/traces/x/content", {
        params: { id },
        headers: acceptEncoding ? { "accept-encoding": acceptEncoding } : {},
      });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-encoding")).toBeNull();
      expect(r.headers.get("vary")).toBe("accept-encoding");
      expect(r.body.schema).toBe("traces.host/v1");
    }
  });

  it("refuses to convert very large traces on download and serves the stored file", async () => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id, { publish: true });
    signOut();
    t.ctx.config.limits.maxSyncParseBytes = 10;
    const big = await call(download, "/api/v1/traces/x/download?format=openai-chat", {
      params: { id },
    });
    expect(big.status).toBe(409);
    expect(big.body.error.details).toMatchObject({ reason: "too_large" });
    const stored = await call(
      download,
      "/api/v1/traces/x/download?format=canonical&replacements=placeholders",
      { params: { id } },
    );
    expect(stored.status).toBe(302);
  });

  it("rate-limits uncached conversions per IP", async () => {
    const limits = IP_RATE_LIMITS as { convert: BucketSpec | null };
    const before = limits.convert;
    limits.convert = { capacity: 1, refillPerSec: 1 / 3600 };
    try {
      const owner = await createUser(t, "owner");
      const id = await seedTrace(t, owner.id, { publish: true });
      signOut();
      const path = "/api/v1/traces/x/download?format=openai-chat";
      expect((await call(download, path, { params: { id } })).status).toBe(302);
      // Cached now, so it costs nothing.
      expect((await call(download, path, { params: { id } })).status).toBe(302);
      const other = await call(download, `${path}&includeReasoning=false`, { params: { id } });
      expect(other.status).toBe(429);
      expect(Number(other.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      limits.convert = before;
    }
  });

  it("redirects downloads, or returns JSON with Accept: application/json", async () => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id, { publish: true });
    signOut();
    const redirect = await call(download, "/api/v1/traces/x/download", { params: { id } });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toContain("op=get");

    const asJson = await call(
      download,
      "/api/v1/traces/x/download?format=openai-chat&includeReasoning=false",
      {
        params: { id },
        headers: { accept: "application/json" },
      },
    );
    expect(asJson.status).toBe(200);
    expect(asJson.body).toMatchObject({ url: expect.any(String), filename: expect.any(String) });

    const bad = await call(download, "/api/v1/traces/x/download?format=sharegpt", {
      params: { id },
    });
    expect(bad.status).toBe(400);
  });

  it("does not let anonymous users download drafts", async () => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id);
    signOut();
    expect((await call(download, "/api/v1/traces/x/download", { params: { id } })).status).toBe(
      404,
    );
  });
});

describe("owner actions", () => {
  it("needs acknowledgeNerNotRun to publish a draft redacted without name detection", async () => {
    const owner = await userAndSignIn(t, "owner");
    const base = makeTrace();
    const trace = {
      ...base,
      redaction: {
        ...base.redaction!,
        risk_flags: [
          { code: "ner_not_run", severity: "high" as const, message: "NER did not run" },
        ],
      },
    };
    const { traceId: id } = await uploadTrace(t, owner.id, trace);
    const refused = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: { acceptCc0: true },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toEqual({ reason: "ner_not_run" });
    const ok = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: { acceptCc0: true, acknowledgeNerNotRun: true },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe("published");
  });

  it("needs acknowledgeNerNotRun to publish a draft name detection only partly scanned", async () => {
    const owner = await userAndSignIn(t, "owner");
    const base = makeTrace();
    const trace = {
      ...base,
      redaction: {
        ...base.redaction!,
        risk_flags: [
          {
            code: "ner_budget_exceeded",
            severity: "high" as const,
            message: "NER scanned part of the trace",
          },
        ],
      },
    };
    const { traceId: id } = await uploadTrace(t, owner.id, trace);
    const refused = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: { acceptCc0: true },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toEqual({ reason: "ner_budget_exceeded" });
    expect(refused.body.error.message).toMatch(/only part of this trace/);
    const detail = await call(getTrace, "/api/v1/traces/x", { params: { id } });
    expect(detail.body.status).toBe("draft");
    const ok = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: { acceptCc0: true, acknowledgeNerNotRun: true },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe("published");
  });

  it("reports ner_not_run when name detection both didn't run and ran out of budget", async () => {
    const owner = await userAndSignIn(t, "owner");
    const base = makeTrace();
    const trace = {
      ...base,
      redaction: {
        ...base.redaction!,
        risk_flags: [
          { code: "ner_budget_exceeded", severity: "high" as const, message: "partial" },
          { code: "ner_failed", severity: "high" as const, message: "NER failed" },
        ],
      },
    };
    const { traceId: id } = await uploadTrace(t, owner.id, trace);
    const refused = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: { acceptCc0: true },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toEqual({ reason: "ner_not_run" });
  });

  it("still publishes at upload time: the CLI checks NER itself (--allow-partial-ner)", async () => {
    const owner = await userAndSignIn(t, "owner");
    const base = makeTrace();
    const trace = {
      ...base,
      redaction: {
        ...base.redaction!,
        risk_flags: [
          { code: "ner_budget_exceeded", severity: "high" as const, message: "partial" },
        ],
      },
    };
    const { traceId: id } = await uploadTrace(t, owner.id, trace, { publish: true });
    const detail = await call(getTrace, "/api/v1/traces/x", { params: { id } });
    expect(detail.body.status).toBe("published");
  });

  it("publishes a draft without NER flags with only the CC0 acceptance", async () => {
    const owner = await userAndSignIn(t, "owner");
    const base = makeTrace();
    const trace = {
      ...base,
      redaction: {
        ...base.redaction!,
        // --no-ner: the user turned NER off on purpose, which needs no acknowledgement.
        risk_flags: [{ code: "ner_disabled", severity: "info" as const, message: "NER off" }],
      },
    };
    const { traceId: id } = await uploadTrace(t, owner.id, trace);
    const ok = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: { acceptCc0: true },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe("published");
  });

  it("requires the CC0 acceptance to publish", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await seedTrace(t, owner.id);
    const missing = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: {},
    });
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toMatch(/CC0/);
    const falsy = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: { acceptCc0: false },
    });
    expect(falsy.status).toBe(400);
    const ok = await call(publish, "/api/v1/traces/x/publish", {
      method: "POST",
      params: { id },
      body: { acceptCc0: true },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe("published");

    const back = await call(unpublish, "/api/v1/traces/x/unpublish", {
      method: "POST",
      params: { id },
    });
    expect(back.body.status).toBe("draft");
  });

  it("only lets the owner publish, edit or delete", async () => {
    const owner = await createUser(t, "owner");
    await userAndSignIn(t, "intruder");
    const id = await seedTrace(t, owner.id, { publish: true });
    const r = await call(patchTrace, "/api/v1/traces/x", {
      method: "PATCH",
      params: { id },
      body: { title: "pwned" },
    });
    expect(r.status).toBe(403);
    expect(
      (await call(deleteTrace, "/api/v1/traces/x", { method: "DELETE", params: { id } })).status,
    ).toBe(403);
  });

  it("applies manual redactions as a new revision", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await seedTrace(t, owner.id);
    const r = await call(patchTrace, "/api/v1/traces/x", {
      method: "PATCH",
      params: { id },
      body: { redactStrings: ["retry logic"], tags: ["debugging", "debugging"] },
    });
    expect(r.status).toBe(200);
    expect(r.body.revision).toBe(2);
    expect(r.body.tags).toEqual(["debugging"]);
    expect(r.body.redactionCounts.manual).toBe(1);
    const content = await call(getContent, "/api/v1/traces/x/content", { params: { id } });
    expect(JSON.stringify(content.body)).not.toContain("retry logic");
  });

  it("applies manual redactions to traces above maxSyncParseBytes", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await seedTrace(t, owner.id);
    t.ctx.config.limits.maxSyncParseBytes = 1;
    const r = await call(patchTrace, "/api/v1/traces/x", {
      method: "PATCH",
      params: { id },
      body: { redactStrings: ["retry logic"] },
    });
    expect(r.status).toBe(200);
    expect(r.body.redactionCounts.manual).toBe(1);
  });

  it("deletes a trace", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await seedTrace(t, owner.id);
    expect(
      (await call(deleteTrace, "/api/v1/traces/x", { method: "DELETE", params: { id } })).status,
    ).toBe(204);
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id } })).status).toBe(404);
  });
});

describe("votes and reports", () => {
  it("votes and unvotes", async () => {
    const author = await createUser(t, "author");
    const id = await seedTrace(t, author.id, { publish: true });
    await userAndSignIn(t, "fan");
    const up = await call(vote, "/api/v1/traces/x/vote", {
      method: "PUT",
      params: { id },
      body: { value: 1 },
    });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ upvotes: 1, downvotes: 0, myVote: 1 });
    const flip = await call(vote, "/api/v1/traces/x/vote", {
      method: "PUT",
      params: { id },
      body: { value: -1 },
    });
    expect(flip.body).toMatchObject({ upvotes: 0, downvotes: 1, myVote: -1 });
    const removed = await call(unvote, "/api/v1/traces/x/vote", {
      method: "DELETE",
      params: { id },
    });
    expect(removed.body).toMatchObject({ upvotes: 0, downvotes: 0, myVote: null });
    const invalid = await call(vote, "/api/v1/traces/x/vote", {
      method: "PUT",
      params: { id },
      body: { value: 2 },
    });
    expect(invalid.status).toBe(400);
  });

  it("refuses votes on your own trace and from brand-new accounts", async () => {
    const author = await userAndSignIn(t, "author");
    const id = await seedTrace(t, author.id, { publish: true });
    expect(
      (
        await call(vote, "/api/v1/traces/x/vote", {
          method: "PUT",
          params: { id },
          body: { value: 1 },
        })
      ).status,
    ).toBe(403);
    await userAndSignIn(t, "newbie", "session_token", { eligible: false });
    expect(
      (
        await call(vote, "/api/v1/traces/x/vote", {
          method: "PUT",
          params: { id },
          body: { value: 1 },
        })
      ).status,
    ).toBe(403);
  });

  it("quarantines immediately on a leak report from a trusted user", async () => {
    const author = await createUser(t, "author");
    const id = await seedTrace(t, author.id, { publish: true });
    await userAndSignIn(t, "trusted", "session_token", { reputation: 100 });
    const r = await call(report, "/api/v1/traces/x/report", {
      method: "POST",
      params: { id },
      body: { reason: "secret_leak", details: "AWS key in turn 3" },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ quarantined: true, status: "auto_quarantined" });
    signOut();
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id } })).status).toBe(404);
  });

  it("files a normal report without quarantining for low-rep reporters", async () => {
    const author = await createUser(t, "author");
    const id = await seedTrace(t, author.id, { publish: true });
    await userAndSignIn(t, "newcomer", "session_token", { reputation: 0 });
    const r = await call(report, "/api/v1/traces/x/report", {
      method: "POST",
      params: { id },
      body: { reason: "pii_leak" },
    });
    expect(r.body).toMatchObject({ quarantined: false, status: "open" });
    const bad = await call(report, "/api/v1/traces/x/report", {
      method: "POST",
      params: { id },
      body: { reason: "meh" },
    });
    expect(bad.status).toBe(400);
  });
});

describe("bearer credentials never act as admin (docs/plans/PRODUCTION_READINESS_PLAN.md W10)", () => {
  const BEARERS = ["api_key", "oauth_token"] as const;
  const asAdmin = (id: string) => ({ userId: id, role: "admin" as const });
  const unpublishIt = (id: string) =>
    call(unpublish, "/api/v1/traces/x/unpublish", { method: "POST", params: { id } });
  const deleteIt = (id: string) =>
    call(deleteTrace, "/api/v1/traces/x", { method: "DELETE", params: { id } });
  const readAll = async (id: string) => [
    (await call(getTrace, "/api/v1/traces/x", { params: { id } })).status,
    (await call(getContent, "/api/v1/traces/x/content", { params: { id } })).status,
    (await call(download, "/api/v1/traces/x/download", { params: { id } })).status,
  ];

  it.each(BEARERS)("an admin's %s cannot unpublish or delete another user's trace", async (via) => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id, { publish: true });
    await userAndSignIn(t, "root", via, { admin: true });
    expect((await unpublishIt(id)).status).toBe(403);
    expect((await deleteIt(id)).status).toBe(403);
    expect((await t.services.traces.get(id, null)).trace.status).toBe("published");
  });

  it("ADMIN_GITHUB_IDS does not give an API key admin powers either", async () => {
    const owner = await createUser(t, "owner");
    const id = await seedTrace(t, owner.id, { publish: true });
    const boss = await userAndSignIn(t, "boss", "api_key");
    vi.stubEnv("ADMIN_GITHUB_IDS", boss.githubId ?? "");
    expect((await unpublishIt(id)).status).toBe(403);
    expect((await deleteIt(id)).status).toBe(403);
  });

  it.each(BEARERS)("an admin's %s cannot read removed or quarantined traces", async (via) => {
    const owner = await createUser(t, "owner");
    const admin = await createUser(t, "root", { admin: true });
    const removed = await seedTrace(t, owner.id, { publish: true });
    const quarantined = await seedTrace(t, owner.id, { publish: true });
    await t.services.moderation.remove(removed, asAdmin(admin.id), "spam");
    await t.services.moderation.quarantine(quarantined, asAdmin(admin.id), "leak");

    signInAs("clerk_root", via);
    expect(await readAll(removed)).toEqual([404, 404, 404]);
    expect(await readAll(quarantined)).toEqual([404, 404, 404]);
  });

  it("an admin's browser session still reads, unpublishes and deletes others' traces", async () => {
    const owner = await createUser(t, "owner");
    const admin = await userAndSignIn(t, "root", "session_token", { admin: true });
    const removed = await seedTrace(t, owner.id, { publish: true });
    const quarantined = await seedTrace(t, owner.id, { publish: true });
    await t.services.moderation.remove(removed, asAdmin(admin.id), "spam");
    await t.services.moderation.quarantine(quarantined, asAdmin(admin.id), "leak");
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id: removed } })).status).toBe(
      200,
    );
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id: quarantined } })).status).toBe(
      200,
    );

    const id = await seedTrace(t, owner.id, { publish: true });
    const r = await unpublishIt(id);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("draft");
    expect((await deleteIt(id)).status).toBe(204);
  });

  it.each(BEARERS)("a user's own %s still manages their own traces", async (via) => {
    const owner = await userAndSignIn(t, "owner", via);
    const id = await seedTrace(t, owner.id, { publish: true });
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id } })).status).toBe(200);
    const edited = await call(patchTrace, "/api/v1/traces/x", {
      method: "PATCH",
      params: { id },
      body: { title: "Renamed" },
    });
    expect(edited.status).toBe(200);
    expect((await unpublishIt(id)).status).toBe(200);
    expect((await call(getContent, "/api/v1/traces/x/content", { params: { id } })).status).toBe(
      200,
    );
    expect((await deleteIt(id)).status).toBe(204);
  });
});

describe("anonymous reports", () => {
  type Limits = Record<"reportAnon" | "report", unknown>;
  const limits = IP_RATE_LIMITS as unknown as Limits;
  let saved: Limits;
  const KEY = Buffer.alloc(32, 9).toString("base64");
  const fromIp = (ip: string) => ({ "x-forwarded-for": ip });
  /** A token issued long enough ago to pass the minimum delay. */
  const tokenFor = (id: string, ageMs = 10_000) => issueReportFormToken(id, Date.now() - ageMs);
  const post = (id: string, body: Record<string, unknown>, ip = "203.0.113.7") =>
    call(report, "/api/v1/traces/x/report", {
      method: "POST",
      params: { id },
      body,
      headers: fromIp(ip),
    });

  beforeEach(() => {
    saved = { ...limits };
    localIpBuckets.clear();
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", KEY);
  });
  afterEach(() => {
    Object.assign(limits, saved);
    localIpBuckets.clear();
    vi.unstubAllEnvs();
  });

  it("files a report without an account, never quarantining, with a contact address", async () => {
    const author = await createUser(t, "author");
    const id = await seedTrace(t, author.id, { publish: true });
    signOut();
    const form = await call(reportForm, "/api/v1/traces/x/report", { params: { id } });
    expect(form.status).toBe(200);
    expect(form.body).toMatchObject({ minDelayMs: 3000, maxAgeMs: 7_200_000 });
    expect(form.body.formToken).toMatch(/^v1\.\d+\./);

    const r = await post(id, {
      reason: "pii_leak",
      details: "my name in turn 4",
      contact: " me@example.com ",
      formToken: tokenFor(id),
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ status: "open", quarantined: false });
    expect((await call(getTrace, "/api/v1/traces/x", { params: { id } })).status).toBe(200);
    const [row] = await t.db.select().from(schema.reports);
    expect(row).toMatchObject({ reporterId: null, reporterContact: "me@example.com" });
    // A keyed hash, never the address itself.
    expect(row?.reporterIpHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.reporterIpHash).not.toContain("203.0.113.7");
  });

  it("refuses missing, forged, instant, expired and other-trace tokens", async () => {
    const author = await createUser(t, "author");
    const id = await seedTrace(t, author.id, { publish: true });
    const other = await seedTrace(t, author.id, { publish: true });
    signOut();
    const reasonOf = async (formToken?: string) => {
      const r = await post(id, { reason: "spam", formToken });
      expect(r.status).toBe(400);
      return r.body.error.details?.reason;
    };
    expect(await reasonOf(undefined)).toBe("form_token_invalid");
    expect(await reasonOf("v1.123.abc")).toBe("form_token_invalid");
    expect(await reasonOf(tokenFor(other))).toBe("form_token_invalid");
    const fresh = await call(reportForm, "/api/v1/traces/x/report", { params: { id } });
    expect(await reasonOf(fresh.body.formToken)).toBe("form_too_fast");
    expect(await reasonOf(tokenFor(id, 3 * 3_600_000))).toBe("form_token_expired");
    // A token with its timestamp moved back keeps the old signature and fails.
    const [, issued, mac] = tokenFor(id).split(".");
    expect(await reasonOf(`v1.${Number(issued) - 60_000}.${mac}`)).toBe("form_token_invalid");
    expect(await t.db.select().from(schema.reports)).toHaveLength(0);
  });

  it("refuses a filled-in honeypot and an invalid contact", async () => {
    const author = await createUser(t, "author");
    const id = await seedTrace(t, author.id, { publish: true });
    signOut();
    const bot = await post(id, {
      reason: "spam",
      formToken: tokenFor(id),
      website: "https://spam.example",
    });
    expect(bot.status).toBe(400);
    const badContact = await post(id, {
      reason: "spam",
      formToken: tokenFor(id),
      contact: "not an email",
    });
    expect(badContact.status).toBe(400);
    const long = await post(id, {
      reason: "spam",
      formToken: tokenFor(id),
      contact: `${"a".repeat(250)}@example.com`,
    });
    expect(long.status).toBe(400);
    expect(await t.db.select().from(schema.reports)).toHaveLength(0);
  });

  it("can't report drafts", async () => {
    const author = await createUser(t, "author");
    const id = await seedTrace(t, author.id);
    signOut();
    expect((await post(id, { reason: "pii_leak", formToken: tokenFor(id) })).status).toBe(404);
  });

  it("limits anonymous reports to 10 per day per IP, in process and in Postgres", async () => {
    expect(limits.reportAnon).toEqual({ capacity: 10, refillPerSec: 10 / 86_400 });
    const author = await createUser(t, "author");
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push(await seedTrace(t, author.id, { publish: true }));
    const last = ids[10]!;
    signOut();
    for (const id of ids.slice(0, 10))
      expect((await post(id, { reason: "spam", formToken: tokenFor(id) })).status).toBe(201);
    const limited = await post(last, { reason: "spam", formToken: tokenFor(last) });
    expect(limited.status).toBe(429);
    // A fresh process (empty local buckets) still hits the Postgres bucket.
    localIpBuckets.clear();
    expect((await post(last, { reason: "spam", formToken: tokenFor(last) })).status).toBe(429);
    // Another IP is unaffected.
    expect(
      (await post(last, { reason: "spam", formToken: tokenFor(last) }, "203.0.113.8")).status,
    ).toBe(201);
  });

  it("answers 503 without a server key, while signed-in reports keep working", async () => {
    const author = await createUser(t, "author");
    const id = await seedTrace(t, author.id, { publish: true });
    vi.stubEnv("SECRETS_ENCRYPTION_KEY", "");
    signOut();
    expect((await call(reportForm, "/api/v1/traces/x/report", { params: { id } })).status).toBe(
      503,
    );
    await userAndSignIn(t, "member");
    expect((await post(id, { reason: "spam" })).status).toBe(201);
  });
});
