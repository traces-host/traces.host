import {
  BulkAddItemsResponse,
  CollectionDetail,
  CollectionInvitationsResponse,
  CollectionSearchResponse,
  CollectionSummary,
  CreateUploadResponse,
  MyTracesResponse,
} from "@traces-host/api-contract";
import type { TestContext } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));

import { POST as bulkAdd } from "@/app/api/v1/collections/[id]/items/bulk/route";
import { PUT as like, DELETE as unlike } from "@/app/api/v1/collections/[id]/like/route";
import { DELETE as removeMember } from "@/app/api/v1/collections/[id]/members/[userId]/route";
import { POST as addMember, GET as listMembers } from "@/app/api/v1/collections/[id]/members/route";
import {
  GET as getCollection,
  PATCH as patchCollection,
} from "@/app/api/v1/collections/[id]/route";
import { GET as resolveCollection } from "@/app/api/v1/collections/resolve/route";
import { POST as createCollection, GET as listCollections } from "@/app/api/v1/collections/route";
import { GET as searchCollections } from "@/app/api/v1/collections/search/route";
import {
  POST as acceptInvitation,
  DELETE as declineInvitation,
} from "@/app/api/v1/me/invitations/[id]/route";
import { GET as myInvitations } from "@/app/api/v1/me/invitations/route";
import { GET as myTraces } from "@/app/api/v1/me/traces/route";
import { POST as createUpload } from "@/app/api/v1/uploads/route";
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

async function create(body: Record<string, unknown>) {
  const r = await call(createCollection, "/api/v1/collections", { method: "POST", body });
  expect(r.status).toBe(201);
  return CollectionSummary.parse(r.body);
}

describe("repo-style collections API", () => {
  it("creates with names, resolves owner/name refs and renames with redirects", async () => {
    await userAndSignIn(t, "curator");
    const c = await create({ title: "Rust Agents", tags: ["rust"], readme: "# Hi" });
    expect(c.name).toBe("rust-agents");
    expect(c.role).toBe("owner");
    expect(c.tags).toEqual(["rust"]);

    const dup = await call(createCollection, "/api/v1/collections", {
      method: "POST",
      body: { title: "x", name: "rust-agents" },
    });
    expect(dup.status).toBe(409);
    const bad = await call(createCollection, "/api/v1/collections", {
      method: "POST",
      body: { title: "x", name: "Not Valid" },
    });
    expect(bad.status).toBe(400);

    signOut();
    for (const q of ["owner=curator&name=rust-agents", "ref=curator/rust-agents", `ref=${c.id}`]) {
      const r = await call(resolveCollection, `/api/v1/collections/resolve?${q}`);
      expect(r.status).toBe(200);
      expect(r.body.id).toBe(c.id);
    }
    const url = encodeURIComponent("https://traces.host/c/curator/rust-agents/traces");
    expect((await call(resolveCollection, `/api/v1/collections/resolve?ref=${url}`)).body.id).toBe(
      c.id,
    );
    expect((await call(resolveCollection, "/api/v1/collections/resolve?ref=nope")).status).toBe(
      400,
    );
    expect(
      (await call(resolveCollection, "/api/v1/collections/resolve?ref=curator/missing")).status,
    ).toBe(404);

    signInAs("clerk_curator");
    const renamed = await call(patchCollection, "/api/v1/collections/x", {
      method: "PATCH",
      params: { id: c.id },
      body: { name: "agents" },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe("agents");
    const old = await call(
      resolveCollection,
      "/api/v1/collections/resolve?ref=curator/rust-agents",
    );
    expect(old.body.name).toBe("agents");

    const detail = CollectionDetail.parse(
      (await call(getCollection, "/api/v1/collections/x", { params: { id: c.id } })).body,
    );
    expect(detail.readme).toBe("# Hi");
    expect(detail.stats?.publishedCount).toBe(0);
  });

  it("lets invitees decline, and keeps pending invitees out of the public member list", async () => {
    await createUser(t, "helper");
    await userAndSignIn(t, "owner");
    const c = await create({ title: "Team set" });
    await call(addMember, "/x", {
      method: "POST",
      params: { id: c.id },
      body: { username: "helper" },
    });
    signOut();
    expect((await call(listMembers, "/x", { params: { id: c.id } })).body.items).toEqual([]);
    expect((await call(myInvitations, "/api/v1/me/invitations")).status).toBe(401);
    signInAs("clerk_helper");
    expect(
      (await call(declineInvitation, "/x", { method: "DELETE", params: { id: c.id } })).status,
    ).toBe(204);
    expect((await call(myInvitations, "/api/v1/me/invitations")).body.items).toEqual([]);
    expect(
      (await call(acceptInvitation, "/x", { method: "POST", params: { id: c.id } })).status,
    ).toBe(404);
  });

  it("manages contributors, likes and bulk adds", async () => {
    const helper = await createUser(t, "helper");
    const fan = await createUser(t, "fan");
    const owner = await userAndSignIn(t, "owner");
    const c = await create({ title: "Team set" });
    const ownerTrace = await seedTrace(t, owner.id, { publish: true, title: "o" });
    const helperDraft = await seedTrace(t, helper.id, { title: "h draft" });

    const added = await call(addMember, "/api/v1/collections/x/members", {
      method: "POST",
      params: { id: c.id },
      body: { username: "helper" },
    });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ user: { username: "helper" }, status: "invited" });
    const members = await call(listMembers, "/api/v1/collections/x/members", {
      params: { id: c.id },
    });
    // The owner sees the pending invitation.
    expect(members.body.items.map((m: { status: string }) => m.status)).toEqual(["invited"]);

    // The invitee accepts it from their invitation list.
    signInAs("clerk_helper");
    const invites = CollectionInvitationsResponse.parse(
      (await call(myInvitations, "/api/v1/me/invitations")).body,
    );
    expect(invites.items.map((i) => [i.collection.id, i.invitedBy?.username])).toEqual([
      [c.id, "owner"],
    ]);
    const accepted = await call(acceptInvitation, "/x", { method: "POST", params: { id: c.id } });
    expect(accepted.status).toBe(200);
    expect(CollectionSummary.parse(accepted.body).role).toBe("contributor");
    expect((await call(myInvitations, "/api/v1/me/invitations")).body.items).toEqual([]);
    signInAs("clerk_owner");

    const ownBulk = await call(bulkAdd, "/api/v1/collections/x/items/bulk", {
      method: "POST",
      params: { id: c.id },
      body: { traceIds: [ownerTrace, helperDraft] },
    });
    expect(ownBulk.status).toBe(200);
    const parsed = BulkAddItemsResponse.parse(ownBulk.body);
    expect(parsed.added).toEqual([ownerTrace]);
    expect(parsed.skipped).toEqual([{ traceId: helperDraft, reason: "not_found" }]);
    expect(parsed.collection.itemCount).toBe(1);

    // owners can't like their own collection
    expect((await call(like, "/x", { method: "PUT", params: { id: c.id } })).status).toBe(403);

    signInAs("clerk_helper");
    const helperBulk = await call(bulkAdd, "/api/v1/collections/x/items/bulk", {
      method: "POST",
      params: { id: c.id },
      body: { traceIds: [helperDraft] },
    });
    expect(helperBulk.body.added).toEqual([helperDraft]);
    const writable = await call(listCollections, "/api/v1/collections");
    expect(writable.body.items.map((x: { role: string }) => x.role)).toEqual(["contributor"]);
    expect(
      (
        await call(patchCollection, "/x", {
          method: "PATCH",
          params: { id: c.id },
          body: { title: "mine now" },
        })
      ).status,
    ).toBe(403);
    // contributors can leave
    expect(
      (
        await call(removeMember, "/x", {
          method: "DELETE",
          params: { id: c.id, userId: helper.id },
        })
      ).status,
    ).toBe(204);

    signInAs("clerk_fan");
    const liked = await call(like, "/x", { method: "PUT", params: { id: c.id } });
    expect(liked.body).toEqual({ likeCount: 1, likedByMe: true });
    const detail = await call(getCollection, "/x", { params: { id: c.id } });
    expect(detail.body.likedByMe).toBe(true);
    expect(detail.body.contributors).toEqual([]);
    const unliked = await call(unlike, "/x", { method: "DELETE", params: { id: c.id } });
    expect(unliked.body).toEqual({ likeCount: 0, likedByMe: false });
    expect(
      (
        await call(bulkAdd, "/x", {
          method: "POST",
          params: { id: c.id },
          body: { traceIds: [ownerTrace] },
        })
      ).status,
    ).toBe(403);
    expect(fan.id).toBeTruthy();

    signOut();
    expect((await call(like, "/x", { method: "PUT", params: { id: c.id } })).status).toBe(401);
  });

  it("searches public collections for Explore", async () => {
    const owner = await userAndSignIn(t, "owner");
    const tr = await seedTrace(t, owner.id, { publish: true });
    const pub = await create({ title: "Public set", tags: ["evals"] });
    await create({ title: "Empty set" });
    const priv = await create({ title: "Private set", visibility: "private" });
    for (const id of [pub.id, priv.id]) {
      await call(bulkAdd, "/x", { method: "POST", params: { id }, body: { traceIds: [tr] } });
    }
    signOut();
    const r = await call(searchCollections, "/api/v1/collections/search?sort=updated");
    expect(r.status).toBe(200);
    const body = CollectionSearchResponse.parse(r.body);
    expect(body.items.map((c) => c.title)).toEqual(["Public set"]);
    expect(body.items[0]!.publishedCount).toBe(1);
    expect(
      (await call(searchCollections, "/api/v1/collections/search?tag=nope")).body.items,
    ).toEqual([]);
    expect((await call(searchCollections, "/api/v1/collections/search?sort=bogus")).status).toBe(
      400,
    );
  });

  it("lists your own traces including drafts", async () => {
    const me = await userAndSignIn(t, "me");
    await seedTrace(t, me.id, { title: "draft one" });
    await seedTrace(t, me.id, { title: "pub one", publish: true });
    const all = MyTracesResponse.parse((await call(myTraces, "/api/v1/me/traces")).body);
    expect(all.items.map((i) => i.title).sort()).toEqual(["draft one", "pub one"]);
    const drafts = MyTracesResponse.parse(
      (await call(myTraces, "/api/v1/me/traces?status=draft")).body,
    );
    expect(drafts.items.map((i) => i.title)).toEqual(["draft one"]);
    expect((await call(myTraces, "/api/v1/me/traces?cursor=zzz")).status).toBe(400);
    signOut();
    expect((await call(myTraces, "/api/v1/me/traces")).status).toBe(401);
  });

  it("accepts and echoes collectionId on uploads, rejecting collections you can't write", async () => {
    await createUser(t, "other");
    await userAndSignIn(t, "uploader");
    const c = await create({ title: "Inbox" });
    const body = {
      agent: "claude-code",
      sourceKeyHash: "a".repeat(64),
      sizeBytes: 100,
      sha256: "b".repeat(64),
      collectionId: c.id,
    };
    const headers = { "x-traces-client": "cli/0.3.0 redact/0.2.0" };
    const ok = await call(createUpload, "/api/v1/uploads", { method: "POST", headers, body });
    expect(ok.status).toBe(201);
    expect(CreateUploadResponse.parse(ok.body).collectionId).toBe(c.id);

    signInAs("clerk_other");
    const denied = await call(createUpload, "/api/v1/uploads", {
      method: "POST",
      headers,
      body: { ...body, sourceKeyHash: "c".repeat(64) },
    });
    expect(denied.status).toBe(404);
  });
});
