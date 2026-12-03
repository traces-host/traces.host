import type { TestContext } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { DELETE as removeItemByPath } from "@/app/api/v1/collections/[id]/items/[traceId]/route";
import { POST as addItem, PUT as reorder } from "@/app/api/v1/collections/[id]/items/route";
import {
  DELETE as deleteCollection,
  GET as getCollection,
  PATCH as patchCollection,
} from "@/app/api/v1/collections/[id]/route";
import { POST as createCollection, GET as listCollections } from "@/app/api/v1/collections/route";
import { GET as getExport } from "@/app/api/v1/exports/[id]/route";
import { POST as createExport, GET as listExports } from "@/app/api/v1/exports/route";
import { call, createUser, seedTrace, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk, signInAs, signOut } from "../mocks/clerk-server";

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
});

async function makeCollection(visibility: "public" | "private", title = "My set") {
  const r = await call(createCollection, "/api/v1/collections", {
    method: "POST",
    body: { title, visibility },
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
}

describe("collections", () => {
  it("keeps private collections private", async () => {
    const author = await createUser(t, "author");
    const tr = await seedTrace(t, author.id, { publish: true });
    await userAndSignIn(t, "curator");
    const priv = await makeCollection("private", "Secret picks");
    const pub = await makeCollection("public", "Public picks");
    expect(
      (
        await call(addItem, "/api/v1/collections/x/items", {
          method: "POST",
          params: { id: priv },
          body: { traceId: tr },
        })
      ).status,
    ).toBe(201);

    const mine = await call(listCollections, "/api/v1/collections");
    expect(mine.body.items).toHaveLength(2);

    signOut();
    expect(
      (await call(getCollection, "/api/v1/collections/x", { params: { id: priv } })).status,
    ).toBe(404);
    expect(
      (await call(getCollection, "/api/v1/collections/x", { params: { id: pub } })).status,
    ).toBe(200);
    const byOwner = await call(listCollections, "/api/v1/collections?owner=curator");
    expect(byOwner.body.items.map((c: { id: string }) => c.id)).toEqual([pub]);
    expect((await call(listCollections, "/api/v1/collections")).status).toBe(401);

    signInAs("clerk_author");
    expect(
      (await call(getCollection, "/api/v1/collections/x", { params: { id: priv } })).status,
    ).toBe(404);
    const patch = await call(patchCollection, "/api/v1/collections/x", {
      method: "PATCH",
      params: { id: pub },
      body: { title: "hijack" },
    });
    expect([403, 404]).toContain(patch.status);
  });

  it("adds, annotates, reorders and removes items", async () => {
    const author = await createUser(t, "author");
    const a = await seedTrace(t, author.id, { publish: true, title: "A" });
    const b = await seedTrace(t, author.id, { publish: true, title: "B" });
    const c = await seedTrace(t, author.id, { publish: true, title: "C" });
    await userAndSignIn(t, "curator");
    const id = await makeCollection("public");
    for (const traceId of [a, b, c])
      await call(addItem, "/api/v1/collections/x/items", {
        method: "POST",
        params: { id },
        body: { traceId },
      });
    await call(addItem, "/api/v1/collections/x/items", {
      method: "POST",
      params: { id },
      body: { traceId: b, note: "best one" },
    });

    const r = await call(reorder, "/api/v1/collections/x/items", {
      method: "PUT",
      params: { id },
      body: { traceIds: [c, a] },
    });
    expect(r.status).toBe(204);
    let detail = await call(getCollection, "/api/v1/collections/x", { params: { id } });
    expect(detail.body.items.map((i: { trace: { id: string } }) => i.trace.id)).toEqual([c, a, b]);
    expect(detail.body.items[2].note).toBe("best one");
    expect(detail.body.isOwner).toBe(true);

    expect(
      (
        await call(removeItemByPath, "/api/v1/collections/x/items/y", {
          method: "DELETE",
          params: { id, traceId: a },
        })
      ).status,
    ).toBe(204);
    detail = await call(getCollection, "/api/v1/collections/x", { params: { id } });
    expect(detail.body.itemCount).toBe(2);

    expect(
      (await call(deleteCollection, "/api/v1/collections/x", { method: "DELETE", params: { id } }))
        .status,
    ).toBe(204);
    expect((await call(getCollection, "/api/v1/collections/x", { params: { id } })).status).toBe(
      404,
    );
  });

  it("does not add other people's drafts", async () => {
    const author = await createUser(t, "author");
    const draft = await seedTrace(t, author.id);
    await userAndSignIn(t, "curator");
    const id = await makeCollection("public");
    const r = await call(addItem, "/api/v1/collections/x/items", {
      method: "POST",
      params: { id },
      body: { traceId: draft },
    });
    expect(r.status).toBe(404);
  });
});

describe("bearer credentials never act as admin (docs/plans/PRODUCTION_READINESS_PLAN.md W10)", () => {
  const ids = (r: { body: { items: { id: string }[] } }) => r.body.items.map((c) => c.id);

  it.each(["api_key", "oauth_token"] as const)(
    "an admin's %s cannot read another user's private collection",
    async (via) => {
      await userAndSignIn(t, "curator");
      const priv = await makeCollection("private", "Secret picks");
      const pub = await makeCollection("public", "Public picks");

      await userAndSignIn(t, "root", via, { admin: true });
      expect(
        (await call(getCollection, "/api/v1/collections/x", { params: { id: priv } })).status,
      ).toBe(404);
      expect(ids(await call(listCollections, "/api/v1/collections?owner=curator"))).toEqual([pub]);

      signInAs("clerk_root", "session_token");
      expect(
        (await call(getCollection, "/api/v1/collections/x", { params: { id: priv } })).status,
      ).toBe(200);
      expect(ids(await call(listCollections, "/api/v1/collections?owner=curator"))).toContain(priv);
    },
  );

  it("a user's own API key still manages their private collection", async () => {
    await userAndSignIn(t, "curator", "api_key");
    const id = await makeCollection("private");
    expect((await call(getCollection, "/api/v1/collections/x", { params: { id } })).status).toBe(
      200,
    );
    const patched = await call(patchCollection, "/api/v1/collections/x", {
      method: "PATCH",
      params: { id },
      body: { title: "Renamed" },
    });
    expect(patched.status).toBe(200);
    expect(
      (await call(deleteCollection, "/api/v1/collections/x", { method: "DELETE", params: { id } }))
        .status,
    ).toBe(204);
  });
});

describe("exports", () => {
  it("creates an export, builds it and reports its status", async () => {
    const author = await createUser(t, "author");
    const tr = await seedTrace(t, author.id, { publish: true });
    await userAndSignIn(t, "builder");
    const id = await makeCollection("public");
    await call(addItem, "/api/v1/collections/x/items", {
      method: "POST",
      params: { id },
      body: { traceId: tr },
    });

    const created = await call(createExport, "/api/v1/exports", {
      method: "POST",
      body: { collectionId: id, format: "openai-chat", includeReasoning: false },
    });
    expect(created.status).toBe(202);
    expect(created.body).toMatchObject({
      status: "queued",
      format: "openai-chat",
      collectionId: id,
      downloadUrl: null,
    });

    await t.drain();
    const ready = await call(getExport, "/api/v1/exports/x", { params: { id: created.body.id } });
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ status: "ready", traceCount: 1 });
    expect(ready.body.downloadUrl).toContain("op=get");

    const mine = await call(listExports, "/api/v1/exports");
    expect(mine.body.items.map((e: { id: string }) => e.id)).toContain(created.body.id);

    // Same content + options → cached export, returned ready immediately.
    const again = await call(createExport, "/api/v1/exports", {
      method: "POST",
      body: { collectionId: id, format: "openai-chat", includeReasoning: false },
    });
    expect(again.status).toBe(200);
    expect(again.body.status).toBe("ready");
  });

  it("requires a collection or a filter, and auth", async () => {
    await userAndSignIn(t, "builder");
    expect(
      (
        await call(createExport, "/api/v1/exports", {
          method: "POST",
          body: { format: "canonical" },
        })
      ).status,
    ).toBe(400);
    signOut();
    expect(
      (
        await call(createExport, "/api/v1/exports", {
          method: "POST",
          body: { filter: { agent: "codex" } },
        })
      ).status,
    ).toBe(401);
  });

  it("exports search results by filter", async () => {
    const author = await createUser(t, "author");
    await seedTrace(t, author.id, { publish: true, agent: "codex" });
    await userAndSignIn(t, "builder");
    const created = await call(createExport, "/api/v1/exports", {
      method: "POST",
      body: { filter: { agent: "codex", preset: "all" } },
    });
    expect([200, 202]).toContain(created.status);
    await t.drain();
    const job = await call(getExport, "/api/v1/exports/x", { params: { id: created.body.id } });
    expect(job.body.status).toBe("ready");
  });
});
