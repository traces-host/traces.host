import type { TestContext } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { POST as poll } from "@/app/api/v1/cli/device/poll/route";
import { POST as createCollection } from "@/app/api/v1/collections/route";
import { PATCH as patchTrace } from "@/app/api/v1/traces/[id]/route";
import { DEFAULT_MAX_BODY_BYTES, parseBody, route } from "@/server/http";
import { BASE, call, seedTrace, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk } from "../mocks/clerk-server";

/** A body sent in `chunks` pieces of `chunkBytes`, without content-length; counts pulls. */
function chunkedRequest(chunks: number, chunkBytes: number) {
  const state = { pulled: 0 };
  const chunk = new TextEncoder().encode("a".repeat(chunkBytes));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= chunks) return controller.close();
      state.pulled++;
      controller.enqueue(chunk);
    },
  });
  const req = new Request(`${BASE}/api/test`, {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  return { req, state };
}

const Any = z.unknown();
const handler = route(async (req) => Response.json({ ok: true, body: await parseBody(req, Any) }));

describe("parseBody byte cap", () => {
  it("parses JSON up to the cap and keeps empty bodies as {}", async () => {
    const value = "x".repeat(DEFAULT_MAX_BODY_BYTES - 20);
    const r = await call(handler, "/api/test", { method: "POST", body: { value } });
    expect(r.status).toBe(200);
    expect(r.body.body.value).toBe(value);
    const empty = await call(handler, "/api/test", { method: "POST" });
    expect(empty.body.body).toEqual({});
    expect((await call(handler, "/api/test", { method: "POST", body: "{nope" })).status).toBe(400);
  });

  it("answers 413 to a declared content-length above the cap", async () => {
    const r = await call(handler, "/api/test", {
      method: "POST",
      body: "x".repeat(DEFAULT_MAX_BODY_BYTES + 1),
    });
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe("payload_too_large");
    expect(r.body.error.details).toEqual({ maxBytes: DEFAULT_MAX_BODY_BYTES });
  });

  it("stops reading a chunked body without content-length once it passes the cap", async () => {
    // 1,000 chunks of 16 KiB (16 MB) offered; the reader stops after ~64 KiB.
    const { req, state } = chunkedRequest(1000, 16 * 1024);
    expect(req.headers.get("content-length")).toBeNull();
    const res = await handler(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(413);
    expect(state.pulled).toBeLessThan(10);

    const small = chunkedRequest(3, 10);
    const ok = await handler(small.req, { params: Promise.resolve({}) });
    // "aaaa…" is not JSON, but it was read in full.
    expect(ok.status).toBe(400);
    expect(small.state.pulled).toBe(3);
  });

  it("takes a larger cap per route", async () => {
    const big = route(async (req) =>
      Response.json(await parseBody(req, Any, { maxBytes: 1024 * 1024 })),
    );
    const value = "x".repeat(200_000);
    const r = await call(big, "/api/test", { method: "POST", body: { value } });
    expect(r.status).toBe(200);
  });
});

describe("route body caps", () => {
  let t: TestContext;
  beforeEach(async () => {
    resetClerk();
    t = await setup();
  });
  afterEach(async () => {
    await teardown(t);
  });

  it("refuses an oversized anonymous device poll", async () => {
    const r = await call(poll, "/api/v1/cli/device/poll", {
      method: "POST",
      body: { deviceCode: "x".repeat(DEFAULT_MAX_BODY_BYTES) },
    });
    expect(r.status).toBe(413);
    const { req } = chunkedRequest(1000, 16 * 1024);
    expect((await poll(req, { params: Promise.resolve({}) })).status).toBe(413);
  });

  it("still accepts the largest edits and collection readmes the schemas allow", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await seedTrace(t, owner.id);
    // 100 strings of 2,000 characters: ~200 KB, above the default cap.
    const redactStrings = Array.from(
      { length: 100 },
      (_, i) => `${String(i).padStart(3, "0")}${"é".repeat(1997)}`,
    );
    const r = await call(patchTrace, "/api/v1/traces/x", {
      method: "PATCH",
      params: { id },
      body: { redactStrings },
    });
    expect(r.status).toBe(200);

    const c = await call(createCollection, "/api/v1/collections", {
      method: "POST",
      body: { title: "Big readme", visibility: "public", readme: "é".repeat(50_000) },
    });
    expect(c.status).toBe(201);
  });
});
