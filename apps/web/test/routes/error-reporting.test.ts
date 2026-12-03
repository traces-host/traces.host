import type { MemoryBlobStore } from "@traces-host/core-server";
import type { TestContext } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { POST as clientError } from "@/app/api/errors/client/route";
import { GET as ready } from "@/app/api/health/ready/route";
import { resetClientErrorLimitsForTesting } from "@/server/client-errors";
import { setErrorReportersForTesting } from "@/server/error-sink";
import { CACHE_MS, CHECK_TIMEOUT_MS, resetReadinessForTesting } from "@/server/readiness";
import { BASE, call, setup, teardown } from "../helpers";
import { type RecordingReporter, recordingReporter } from "../mocks/reporter";

let t: TestContext | undefined;
afterEach(async () => {
  await teardown(t);
  t = undefined;
  setErrorReportersForTesting(null);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("GET /api/health/ready", () => {
  beforeEach(() => resetReadinessForTesting());

  it("is 200 when Postgres and the bucket answer, 503 naming the failure otherwise", async () => {
    t = await setup();
    const ok = await call(ready, "/api/health/ready");
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, database: "ok", bucket: "ok" });
    expect(ok.headers.get("cache-control")).toBe("private, no-store");

    resetReadinessForTesting();
    (t.ctx.blobs as MemoryBlobStore).missing = true;
    const down = await call(ready, "/api/health/ready");
    expect(down.status).toBe(503);
    expect(down.body).toEqual({ ok: false, database: "ok", bucket: "fail" });
  });

  it("caches the result for 10 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    t = await setup();
    expect((await call(ready, "/api/health/ready")).status).toBe(200);
    (t.ctx.blobs as MemoryBlobStore).missing = true;
    expect((await call(ready, "/api/health/ready")).status).toBe(200);
    vi.setSystemTime(Date.now() + CACHE_MS);
    expect((await call(ready, "/api/health/ready")).status).toBe(503);
  });

  it("shares one round trip between concurrent probes, and times a hung check out", async () => {
    t = await setup();
    const blobs = t.ctx.blobs as MemoryBlobStore;
    const ping = vi.spyOn(blobs, "ping").mockImplementation(() => new Promise<void>(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const probes = Promise.all([1, 2, 3].map(() => call(ready, "/api/health/ready")));
    await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
    const results = await probes;
    expect(ping).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ ok: false, database: "ok", bucket: "fail" });
    }
  });

  it("is 503 when the services can't be built", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const r = await call(ready, "/api/health/ready");
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ ok: false, database: "fail", bucket: "fail" });
  });
});

describe("POST /api/errors/client", () => {
  let client: RecordingReporter;
  beforeEach(() => {
    resetClientErrorLimitsForTesting();
    client = recordingReporter();
    setErrorReportersForTesting({ server: recordingReporter(), client });
  });

  const report = {
    type: "TypeError",
    message: "x is undefined",
    stack:
      "TypeError: x is undefined\n    at render (https://traces.test/_next/static/chunks/app-1a2b3c4d5e.js?v=1:3:14)",
    path: "/t/tr_abc?tab=raw",
  };
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    call(clientError, "/api/errors/client", {
      method: "POST",
      body,
      headers: { "x-forwarded-for": "203.0.113.9", ...headers },
    });

  it("forwards a browser error as a web-client event with parsed frames", async () => {
    const r = await post(report, { "sec-fetch-site": "same-origin", origin: BASE });
    expect(r.status).toBe(204);
    expect(client.events).toHaveLength(1);
    expect(client.events[0]).toMatchObject({
      level: "error",
      message: "x is undefined",
      exception: {
        type: "TypeError",
        message: "x is undefined",
        frames: [
          {
            function: "render",
            file: "https://traces.test/_next/static/chunks/app-1a2b3c4d5e.js",
            line: 3,
            column: 14,
            inApp: true,
          },
        ],
      },
      context: { path: "/t/tr_abc" },
    });
  });

  it("does nothing while the tracker isn't configured", async () => {
    const disabled = recordingReporter(false);
    setErrorReportersForTesting({ server: recordingReporter(), client: disabled });
    expect((await post(report)).status).toBe(204);
    expect(disabled.events).toHaveLength(0);
  });

  it("refuses cross-site posts, bad bodies and oversized bodies", async () => {
    expect((await post(report, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post(report, { origin: "https://evil.test" })).status).toBe(403);
    expect((await post("not json")).status).toBe(400);
    expect((await post({ type: "E" })).status).toBe(400);
    expect((await post({ ...report, stack: "x".repeat(17_000) })).status).toBe(413);
    expect(client.events).toHaveLength(0);
  });

  it("stops reading a chunked body at the cap", async () => {
    const chunk = new TextEncoder().encode("x".repeat(4096));
    let pulls = 0;
    // Endless, no Content-Length: the handler must stop pulling once past 16 KiB.
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(chunk);
      },
    });
    const req = new Request(`${BASE}/api/errors/client`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
      body: endless,
      duplex: "half",
    } as RequestInit);
    expect(req.headers.get("content-length")).toBeNull();
    const res = await clientError(req);
    expect(res.status).toBe(413);
    expect(pulls).toBeLessThan(10);
    expect(client.events).toHaveLength(0);

    // A chunked body under the cap still goes through.
    const bytes = new TextEncoder().encode(JSON.stringify(report));
    const small = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 10));
        c.enqueue(bytes.slice(10));
        c.close();
      },
    });
    const ok = await clientError(
      new Request(`${BASE}/api/errors/client`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.9" },
        body: small,
        duplex: "half",
      } as RequestInit),
    );
    expect(ok.status).toBe(204);
    expect(client.events).toHaveLength(1);
  });

  it("limits reports per IP in process", async () => {
    vi.stubEnv("ERRORS_CLIENT_REPORTS_PER_MIN", "3");
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await post(report)).status);
    expect(statuses).toEqual([204, 204, 204, 429, 429]);
    expect((await post(report, { "x-forwarded-for": "198.51.100.1" })).status).toBe(204);
    expect(client.events).toHaveLength(4);
  });
});
