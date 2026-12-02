import { HeadBucketCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildEvent,
  createErrorReporter,
  errorReporterFromEnv,
  IngestBatchSchema,
  parseStack,
} from "../src/errors/index.js";
import {
  BucketNotFoundError,
  CANARY_KEY,
  CanaryError,
  checkBucketCanary,
  createJobRunner,
  createLogger,
  JOB_NAMES,
  JOB_POLICIES,
  ManualClock,
  MemoryBlobStore,
  S3BlobStore,
  writeCanarySentinel,
} from "../src/index.js";
import { createTestContext } from "../src/testing.js";

const SECRET = "draft-secret-ghp_0123456789abcdefghijklmnopqrstuvwx";
const URL_ = "http://errors.internal:8080/api/ingest";

interface Posted {
  url: string;
  headers: Headers;
  body: { events: Record<string, unknown>[] };
}

function fakeFetch(respond: () => Response | Promise<Response> = () => new Response("{}")) {
  const posts: Posted[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    posts.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return respond();
  }) as unknown as typeof globalThis.fetch;
  return { posts, fetch };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("parseStack", () => {
  it("parses V8 frames and marks in-app code", () => {
    const frames = parseStack(
      [
        "TypeError: boom",
        "    at handler (/app/apps/web/.next/server/app/api/x/route.js:10:5)",
        "    at async Promise.all (index 0)",
        "    at Object.run (/app/node_modules/pg-boss/src/manager.js:1:2)",
        "    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
        "    at /app/apps/worker/dist/index.js:7:9",
      ].join("\n"),
    );
    expect(frames).toEqual([
      {
        function: "handler",
        file: "/app/apps/web/.next/server/app/api/x/route.js",
        line: 10,
        column: 5,
        inApp: true,
      },
      { function: "async Promise.all", file: "index 0", inApp: false },
      {
        function: "Object.run",
        file: "/app/node_modules/pg-boss/src/manager.js",
        line: 1,
        column: 2,
        inApp: false,
      },
      {
        function: "process.processTicksAndRejections",
        file: "node:internal/process/task_queues",
        line: 95,
        column: 5,
        inApp: false,
      },
      { file: "/app/apps/worker/dist/index.js", line: 7, column: 9, inApp: true },
    ]);
  });

  it("parses Firefox/Safari frames and strips query strings", () => {
    const frames = parseStack(
      "render@https://traces.host/_next/static/chunks/app.js?token=abc:3:14\n@https://traces.host/x.js:1:1",
    );
    expect(frames[0]).toEqual({
      function: "render",
      file: "https://traces.host/_next/static/chunks/app.js",
      line: 3,
      column: 14,
      inApp: true,
    });
    expect(frames[1]?.function).toBeUndefined();
    expect(parseStack("inject@chrome-extension://abc/content.js:1:2")[0]?.inApp).toBe(false);
  });
});

describe("buildEvent", () => {
  it("scrubs SQL parameters out of a failed query and its cause chain", () => {
    // The shape drizzle 0.45 throws for `select $1::int` (logger.test.ts runs the real query).
    const caught = Object.assign(
      new Error(`Failed query: select $1::int as n\nparams: ${SECRET}`),
      {
        query: "select $1::int as n",
        params: [SECRET],
        cause: Object.assign(new Error(`invalid input syntax for type integer: "${SECRET}"`), {
          code: "22P02",
        }),
      },
    );
    const event = buildEvent(caught, { path: "/api/v1/traces?token=abc", reqId: "req-1" });
    expect(JSON.stringify(event)).not.toContain(SECRET);
    expect(event.message).toContain("params: [redacted]");
    expect(event.exception?.cause?.code).toBe("22P02");
    expect(event.context).toEqual({ path: "/api/v1/traces", reqId: "req-1" });
    // What the reporter builds is what the tracker accepts.
    expect(IngestBatchSchema.safeParse({ events: [event] }).success).toBe(true);
  });

  it("handles non-errors and drops secret-looking or object tags", () => {
    const event = buildEvent("plain string", {
      tags: { traceId: "tr_1", putUrl: "https://s3/x?sig", apiKey: "k", nested: { a: 1 }, n: 3 },
    });
    expect(event.exception).toEqual({ type: "NonError", message: "plain string", frames: [] });
    expect(event.context?.tags).toEqual({ traceId: "tr_1", n: 3 });
  });
});

describe("createErrorReporter", () => {
  it("is a no-op without a URL or key", async () => {
    const { posts, fetch } = fakeFetch();
    for (const r of [
      createErrorReporter({ key: "k", fetch }),
      createErrorReporter({ url: URL_, fetch }),
      errorReporterFromEnv({}, { fetch }),
    ]) {
      expect(r.enabled).toBe(false);
      r.capture(new Error("x"));
      await r.flush();
    }
    expect(posts).toHaveLength(0);
  });

  it("batches events and posts them with the key, release and environment", async () => {
    vi.useFakeTimers();
    const { posts, fetch } = fakeFetch();
    const r = errorReporterFromEnv(
      {
        ERRORS_INGEST_URL: URL_,
        ERRORS_INGEST_KEY: "key-web",
        RAILWAY_GIT_COMMIT_SHA: "0123456789abcdef0123",
        RAILWAY_ENVIRONMENT_NAME: "staging",
      },
      { fetch, maxBatch: 3, flushIntervalMs: 1000 },
    );
    r.capture(new Error("one"));
    r.capture(new Error("two"));
    expect(posts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe(URL_);
    expect(posts[0]?.headers.get("authorization")).toBe("Bearer key-web");
    expect(posts[0]?.body.events.map((e) => e.message)).toEqual(["one", "two"]);
    expect(posts[0]?.body.events[0]).toMatchObject({
      release: "0123456789ab",
      environment: "staging",
      level: "error",
    });

    // A full batch goes out without waiting for the timer, and the post loop sends the rest.
    for (const m of ["a", "b", "c", "d"]) r.capture(new Error(m));
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.slice(1).map((p) => p.body.events.map((e) => e.message))).toEqual([
      ["a", "b", "c"],
      ["d"],
    ]);
    await r.close();
    expect(posts).toHaveLength(3);
    r.capture(new Error("after close"));
    await r.flush();
    expect(posts).toHaveLength(3);
  });

  it("times out, drops on failure and never throws", async () => {
    const drops: [number, string][] = [];
    const hang = fakeFetch(
      () =>
        new Promise<Response>((_resolve, reject) => {
          setTimeout(() => reject(new DOMException("timeout", "TimeoutError")), 60);
        }),
    );
    const slow = createErrorReporter({
      url: URL_,
      key: "k",
      fetch: hang.fetch,
      timeoutMs: 20,
      onDrop: (n, reason) => drops.push([n, reason]),
    });
    slow.capture(new Error("slow"));
    await expect(slow.flush()).resolves.toBeUndefined();
    expect(drops).toEqual([[1, "post_failed"]]);

    const failing = createErrorReporter({
      url: URL_,
      key: "k",
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
      onDrop: (n, reason) => drops.push([n, reason]),
    });
    failing.capture(new Error("x"));
    await failing.flush();
    const rejected = createErrorReporter({
      url: URL_,
      key: "k",
      fetch: (async () => new Response("no", { status: 429 })) as typeof fetch,
      onDrop: (n, reason) => drops.push([n, reason]),
    });
    rejected.capture(new Error("x"));
    await rejected.flush();
    expect(drops.slice(1)).toEqual([
      [1, "post_failed"],
      [1, "post_failed"],
    ]);

    // A value whose serialization throws doesn't escape either.
    const evil = {
      get message(): string {
        throw new Error("getter");
      },
      stack: "",
    };
    expect(() => failing.capture(evil)).not.toThrow();
  });

  it("drops new events once the queue is full", async () => {
    const drops: number[] = [];
    const never = fakeFetch(() => new Promise<Response>(() => {}));
    const r = createErrorReporter({
      url: URL_,
      key: "k",
      fetch: never.fetch,
      maxBatch: 2,
      maxQueue: 3,
      onDrop: (n) => drops.push(n),
    });
    // The first two go out (and hang); three wait; the rest are dropped.
    for (let i = 0; i < 8; i++) r.capture(new Error(String(i)));
    expect(never.posts).toHaveLength(1);
    expect(drops.reduce((a, b) => a + b, 0)).toBe(3);
  });

  it("reports error and fatal log lines through the logger hook, with bindings", async () => {
    const { posts, fetch } = fakeFetch();
    const r = createErrorReporter({ url: URL_, key: "k", fetch });
    const lines: string[] = [];
    const log = createLogger({
      destination: { write: (l: string) => void lines.push(l) },
      onError: r.captureLog,
    });
    const child = log.child({ reqId: "req-9" });
    child.warn({ err: new Error("warned") }, "not reported");
    child.error({ err: new Error("bad"), job: "cleanup", traceId: "tr_1" }, "job failed");
    child.fatal("bucket gone");
    log.error(new Error("bare error"));
    await r.flush();
    expect(lines).toHaveLength(4); // logging itself is unchanged
    const events = posts.flatMap((p) => p.body.events);
    expect(events.map((e) => e.message)).toEqual(["job failed: bad", "bucket gone", "bare error"]);
    expect(events[0]).toMatchObject({
      level: "error",
      context: { reqId: "req-9", job: "cleanup", tags: { traceId: "tr_1" } },
    });
    expect(events[1]).toMatchObject({ level: "fatal" });
    expect(events[1]?.exception).toBeUndefined();
  });

  it("keeps logging when the hook throws", () => {
    const lines: string[] = [];
    const log = createLogger({
      destination: { write: (l: string) => void lines.push(l) },
      onError: () => {
        throw new Error("hook");
      },
    });
    log.error("still logged");
    expect(lines).toHaveLength(1);
  });
});

describe("BlobStore.ping and the bucket canary", () => {
  it("passes with the sentinel and fails when it or the bucket is gone", async () => {
    const blobs = new MemoryBlobStore();
    await expect(checkBucketCanary(blobs)).rejects.toThrow("sentinel object is missing");
    await writeCanarySentinel(blobs, new ManualClock(new Date("2026-12-02T00:00:00Z")));
    expect(blobs.keys()).toEqual([CANARY_KEY]);
    await expect(checkBucketCanary(blobs)).resolves.toEqual({ ok: true });
    blobs.missing = true;
    const err = await checkBucketCanary(blobs).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CanaryError);
    expect((err as Error).cause).toBeInstanceOf(BucketNotFoundError);
  });

  it("is a job with no retries, run by the job runner", async () => {
    expect(JOB_NAMES.opsCanary).toBe("ops.canary");
    expect(JOB_POLICIES["ops.canary"].retryLimit).toBe(0);
    const t = await createTestContext();
    try {
      const runner = createJobRunner(t.services);
      await expect(runner["ops.canary"]({}, { finalAttempt: true })).rejects.toThrow(CanaryError);
      await writeCanarySentinel(t.ctx.blobs, t.clock);
      await expect(runner["ops.canary"]({}, { finalAttempt: true })).resolves.toEqual({ ok: true });
    } finally {
      await t.close();
    }
  });

  it("maps a 404 HeadBucket to BucketNotFoundError on S3", async () => {
    const client = new S3Client({ region: "us-east-1" });
    const mock = mockClient(client);
    const store = new S3BlobStore({
      bucket: "b",
      accessKeyId: "a",
      secretAccessKey: "s",
      region: "us-east-1",
      client,
    });
    mock.on(HeadBucketCommand).resolves({});
    await expect(store.ping()).resolves.toBeUndefined();
    mock.on(HeadBucketCommand).rejects(
      new S3ServiceException({
        name: "NotFound",
        $fault: "client",
        $metadata: { httpStatusCode: 404 },
      }),
    );
    await expect(store.ping()).rejects.toBeInstanceOf(BucketNotFoundError);
    mock.on(HeadBucketCommand).rejects(new Error("network down"));
    await expect(store.ping()).rejects.toThrow("network down");
  });
});
