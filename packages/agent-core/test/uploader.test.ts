import { gunzipSync } from "node:zlib";
import { sessionKey } from "@traces-host/agent-protocol";
import { describe, expect, it } from "vitest";
import { clientHeaderValue } from "../src/api.js";
import {
  ApiError,
  DetachedError,
  NetworkError,
  UnauthorizedError,
  UpgradeRequiredError,
} from "../src/errors.js";
import { Uploader } from "../src/uploader.js";
import { sha256Hex, silentLogger } from "../src/util.js";
import { apiError, FakeServer, jsonResponse, makeApi, T0 } from "./helpers.js";

const PUT_URL = "https://bucket.test/incoming/up_1.json.gz?X-Amz-Signature=abc";

function happyServer(): FakeServer {
  return new FakeServer()
    .on("POST /api/v1/uploads", (req) =>
      jsonResponse(200, {
        uploadId: "up_1",
        traceId: "trc_1",
        isUpdate: false,
        putUrl: PUT_URL,
        putHeaders: {
          "content-length": String((req.json as { sizeBytes: number }).sizeBytes),
          "content-type": "application/gzip",
        },
        expiresAt: new Date(T0 + 600_000).toISOString(),
      }),
    )
    .on("PUT /incoming/up_1.json.gz", () => new Response(null, { status: 200 }))
    .on("POST /api/v1/uploads/up_1/complete", () =>
      jsonResponse(200, { traceId: "trc_1", status: "processing" }),
    );
}

const uploader = (server: FakeServer, onUnauthorized?: () => void) =>
  new Uploader({
    api: makeApi(server, { onUnauthorized }),
    logger: silentLogger,
    sleep: async () => {},
  });

const JSON_BODY = JSON.stringify({ schema: "traces.host/v1", title: "hello" });

describe("Uploader", () => {
  it("gzips, creates a private draft upload, PUTs to storage and completes", async () => {
    const server = happyServer();
    const result = await uploader(server).upload({ sessionId: "ses_abc", json: JSON_BODY });
    expect(result).toEqual({
      traceId: "trc_1",
      uploadId: "up_1",
      status: "processing",
      isUpdate: false,
    });

    const [create, put, complete] = server.requests;
    expect(create?.headers.authorization).toBe("Bearer th_key_123");
    expect(create?.headers["x-traces-client"]).toBe(clientHeaderValue("1.2.3"));
    expect(create?.headers["x-traces-client"]).toMatch(
      /^traces-code\/1\.2\.3 redact\/\d+\.\d+\.\d+$/,
    );
    const body = create?.json as Record<string, unknown>;
    expect(body.agent).toBe("traces-code");
    expect(body.publish).toBe(false);
    expect(body.sourceKeyHash).toBe(await sessionKey("ses_abc"));

    expect(put?.url).toBe(PUT_URL);
    expect(put?.headers["content-type"]).toBe("application/gzip");
    expect(put?.headers.authorization).toBeUndefined();
    expect(put?.body?.byteLength).toBe(body.sizeBytes);
    expect(sha256Hex(put!.body!)).toBe(body.sha256);
    expect(gunzipSync(put!.body!).toString("utf8")).toBe(JSON_BODY);

    expect(complete?.path).toBe("/api/v1/uploads/up_1/complete");
  });

  it("retries a failed storage PUT", async () => {
    let puts = 0;
    const server = happyServer().on("PUT /incoming/up_1.json.gz", () => {
      puts++;
      return new Response("busy", { status: puts === 1 ? 503 : 200 });
    });
    await uploader(server).upload({ sessionId: "ses_abc", json: JSON_BODY });
    expect(puts).toBe(2);
  });

  it("maps a 409 (previous upload still processing) to a retryable error", async () => {
    const server = happyServer().on("POST /api/v1/uploads", () =>
      apiError(409, "conflict", "A previous upload of this trace is still being processed"),
    );
    const err = await uploader(server)
      .upload({ sessionId: "ses_abc", json: JSON_BODY })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).retryable).toBe(true);
    expect((err as ApiError).status).toBe(409);
    expect(server.count("PUT /incoming/up_1.json.gz")).toBe(0);
  });

  it("maps a 429 to a retryable error carrying Retry-After", async () => {
    const server = happyServer().on("POST /api/v1/uploads", () =>
      apiError(429, "rate_limited", "Slow down", { "retry-after": "42" }),
    );
    const err = (await uploader(server)
      .upload({ sessionId: "ses_abc", json: JSON_BODY })
      .catch((e: unknown) => e)) as ApiError;
    expect(err.retryable).toBe(true);
    expect(err.retryAfterMs).toBe(42_000);
  });

  it("maps a 403 on a removed trace to DetachedError", async () => {
    const server = happyServer().on("POST /api/v1/uploads", () =>
      apiError(403, "forbidden", "This trace was removed by a moderator and cannot be re-uploaded"),
    );
    const err = await uploader(server)
      .upload({ sessionId: "ses_abc", json: JSON_BODY })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DetachedError);
  });

  it("calls onUnauthorized and throws UnauthorizedError on a 401", async () => {
    let called = 0;
    const server = happyServer().on("POST /api/v1/uploads", () =>
      apiError(401, "unauthorized", "Invalid API key"),
    );
    const err = await uploader(server, () => called++)
      .upload({ sessionId: "ses_abc", json: JSON_BODY })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(called).toBe(1);
  });

  it("explains a 426 as 'update Traces Code'", async () => {
    const server = happyServer().on("POST /api/v1/uploads", () =>
      apiError(426, "upgrade_required", "Minimum client version is 2.0.0"),
    );
    const err = await uploader(server)
      .upload({ sessionId: "ses_abc", json: JSON_BODY })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpgradeRequiredError);
    expect((err as Error).message).toContain("Update Traces Code");
    expect((err as Error).message).toContain("1.2.3");
  });

  it("treats network failures as retryable", async () => {
    const server = new FakeServer();
    server.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const err = await uploader(server)
      .upload({ sessionId: "ses_abc", json: JSON_BODY })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as ApiError).retryable).toBe(true);
  });
});
