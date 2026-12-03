import { makeTrace, type TestContext, uploadTrace } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { GET as getContent } from "@/app/api/v1/traces/[id]/content/route";
import { POST as publishPending } from "@/app/api/v1/traces/[id]/pending/publish/route";
import { DELETE as discardPending } from "@/app/api/v1/traces/[id]/pending/route";
import { GET as getTrace, PATCH as patchTrace } from "@/app/api/v1/traces/[id]/route";
import { call, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk, signInAs, signOut } from "../mocks/clerk-server";

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
});

/** A published trace with a pending re-upload; returns its id. */
async function publishedWithPending(ownerId: string) {
  const { traceId } = await uploadTrace(t, ownerId, makeTrace({ reply: "live answer" }), {
    key: "sess",
    publish: true,
  });
  await uploadTrace(t, ownerId, makeTrace({ reply: "pending answer" }), { key: "sess" });
  return traceId;
}

describe("pending revisions over REST", () => {
  it("exposes the pending revision to the owner only", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await publishedWithPending(owner.id);

    const detail = await call(getTrace, "/api/v1/traces/x", { params: { id } });
    expect(detail.body).toMatchObject({ status: "published", revision: 1, pendingRevision: 2 });
    const live = await call(getContent, "/api/v1/traces/x/content", { params: { id } });
    expect(JSON.stringify(live.body)).toContain("live answer");
    const pending = await call(getContent, "/api/v1/traces/x/content?revision=pending", {
      params: { id },
    });
    expect(pending.status).toBe(200);
    expect(pending.headers.get("etag")).toMatch(/^"p2-/);
    expect(JSON.stringify(pending.body)).toContain("pending answer");
    const gz = await call(getContent, "/api/v1/traces/x/content?revision=pending", {
      params: { id },
      headers: { "accept-encoding": "gzip" },
    });
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    expect(gz.headers.get("etag")).toBe(pending.headers.get("etag"));
    expect(JSON.stringify(gz.body)).toContain("pending answer");
    const cached = await call(getContent, "/api/v1/traces/x/content?revision=pending", {
      params: { id },
      headers: { "if-none-match": pending.headers.get("etag")! },
    });
    expect(cached.status).toBe(304);
    const bad = await call(getContent, "/api/v1/traces/x/content?revision=3", { params: { id } });
    expect(bad.status).toBe(400);

    await userAndSignIn(t, "visitor");
    const other = await call(getTrace, "/api/v1/traces/x", { params: { id } });
    expect(other.body.pendingRevision).toBeNull();
    const forbidden = await call(getContent, "/api/v1/traces/x/content?revision=pending", {
      params: { id },
    });
    expect(forbidden.status).toBe(403);
    expect(
      (
        await call(publishPending, "/api/v1/traces/x/pending/publish", {
          method: "POST",
          params: { id },
        })
      ).status,
    ).toBe(403);
    expect(
      (await call(discardPending, "/api/v1/traces/x/pending", { method: "DELETE", params: { id } }))
        .status,
    ).toBe(403);
    signOut();
    const anon = await call(getContent, "/api/v1/traces/x/content?revision=pending", {
      params: { id },
    });
    expect(anon.status).toBe(401);
  });

  it("publishes the pending revision", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await publishedWithPending(owner.id);
    const r = await call(publishPending, "/api/v1/traces/x/pending/publish", {
      method: "POST",
      params: { id },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "published", revision: 2, pendingRevision: null });
    const live = await call(getContent, "/api/v1/traces/x/content", { params: { id } });
    expect(JSON.stringify(live.body)).toContain("pending answer");
    const none = await call(getContent, "/api/v1/traces/x/content?revision=pending", {
      params: { id },
    });
    expect(none.status).toBe(404);
    const again = await call(publishPending, "/api/v1/traces/x/pending/publish", {
      method: "POST",
      params: { id },
    });
    expect(again.status).toBe(409);
  });

  it("forwards acknowledgeNerNotRun for an update redacted without name detection", async () => {
    const owner = await userAndSignIn(t, "owner");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ reply: "live" }), {
      key: "ner",
      publish: true,
    });
    const base = makeTrace({ reply: "no ner" });
    const flagged = {
      ...base,
      redaction: {
        ...base.redaction!,
        risk_flags: [
          { code: "ner_not_run", severity: "high" as const, message: "NER did not run" },
        ],
      },
    };
    await uploadTrace(t, owner.id, flagged, { key: "ner" });
    const refused = await call(publishPending, "/api/v1/traces/x/pending/publish", {
      method: "POST",
      params: { id },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toEqual({ reason: "ner_not_run" });
    const ok = await call(publishPending, "/api/v1/traces/x/pending/publish", {
      method: "POST",
      params: { id },
      body: { acknowledgeNerNotRun: true },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: "published", pendingRevision: null });
  });

  it("needs acknowledgeNerNotRun for an update name detection only partly scanned", async () => {
    const owner = await userAndSignIn(t, "owner");
    const { traceId: id } = await uploadTrace(t, owner.id, makeTrace({ reply: "live" }), {
      key: "partial",
      publish: true,
    });
    const base = makeTrace({ reply: "partial ner" });
    const flagged = {
      ...base,
      redaction: {
        ...base.redaction!,
        risk_flags: [
          { code: "ner_budget_exceeded", severity: "high" as const, message: "partial" },
        ],
      },
    };
    await uploadTrace(t, owner.id, flagged, { key: "partial" });
    const refused = await call(publishPending, "/api/v1/traces/x/pending/publish", {
      method: "POST",
      params: { id },
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.details).toEqual({ reason: "ner_budget_exceeded" });
    const ok = await call(publishPending, "/api/v1/traces/x/pending/publish", {
      method: "POST",
      params: { id },
      body: { acknowledgeNerNotRun: true },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: "published", pendingRevision: null });
  });

  it("discards the pending revision", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await publishedWithPending(owner.id);
    const r = await call(discardPending, "/api/v1/traces/x/pending", {
      method: "DELETE",
      params: { id },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ revision: 1, pendingRevision: null });
    const live = await call(getContent, "/api/v1/traces/x/content", { params: { id } });
    expect(JSON.stringify(live.body)).toContain("live answer");
  });

  it("applies a manual redaction to both revisions", async () => {
    const owner = await userAndSignIn(t, "owner");
    const id = await publishedWithPending(owner.id);
    const r = await call(patchTrace, "/api/v1/traces/x", {
      method: "PATCH",
      params: { id },
      body: { redactStrings: ["answer"] },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ revision: 3, pendingRevision: 4 });
    signInAs("clerk_owner");
    for (const path of ["/api/v1/traces/x/content", "/api/v1/traces/x/content?revision=pending"]) {
      const c = await call(getContent, path, { params: { id } });
      expect(c.status).toBe(200);
      expect(JSON.stringify(c.body)).not.toContain("answer");
    }
  });
});
