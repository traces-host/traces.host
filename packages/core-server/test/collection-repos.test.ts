import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../src/db/migrations.js";
import { schema, toCollectionDetail, type UserRow } from "../src/index.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

let t: TestContext;
let owner: UserRow;
let helper: UserRow;
let stranger: UserRow;
let admin: UserRow;
const as = (u: UserRow) => ({ userId: u.id, role: u.role });

beforeEach(async () => {
  t = await createTestContext();
  owner = await createUser(t, "owner");
  helper = await createUser(t, "helper");
  stranger = await createUser(t, "stranger");
  admin = await createUser(t, "boss", { admin: true });
});
afterEach(async () => {
  await t.close();
});

describe("collection names", () => {
  it("derives unique names, honors requested ones and rejects clashes", async () => {
    const svc = t.services.collections;
    const a = await svc.create(as(owner), { title: "Rust Refactors!" });
    expect(a.collection.name).toBe("rust-refactors");
    const b = await svc.create(as(owner), { title: "Rust refactors" });
    expect(b.collection.name).toBe("rust-refactors-2");
    // other owners may reuse the name
    const c = await svc.create(as(stranger), { title: "Rust refactors" });
    expect(c.collection.name).toBe("rust-refactors");
    await expect(
      svc.create(as(owner), { title: "x", name: "rust-refactors" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(svc.create(as(owner), { title: "x", name: "Bad Name" })).rejects.toMatchObject({
      code: "bad_request",
    });
    const d = await svc.create(as(owner), { title: "日本語" });
    expect(d.collection.name).toBe("collection");
  });

  it("resolves by owner/name case-insensitively and redirects renamed names", async () => {
    const svc = t.services.collections;
    const c = await svc.create(as(owner), { title: "Evals" });
    const byName = await svc.getByName("OWNER", "evals", null);
    expect(byName.collection.id).toBe(c.collection.id);
    expect(byName.redirected).toBe(false);

    await svc.update(c.collection.id, as(owner), { name: "agent-evals", title: "Agent evals" });
    const old = await svc.getByName("owner", "evals", null);
    expect(old.collection.id).toBe(c.collection.id);
    expect(old.redirected).toBe(true);
    expect((await svc.getByName("owner", "agent-evals", null)).redirected).toBe(false);

    // A new collection can reclaim the old name; then it no longer redirects.
    const n = await svc.create(as(owner), { title: "New", name: "evals" });
    const again = await svc.getByName("owner", "evals", null);
    expect(again.collection.id).toBe(n.collection.id);
    expect(again.redirected).toBe(false);

    // Renaming onto an existing name fails.
    await expect(svc.update(c.collection.id, as(owner), { name: "evals" })).rejects.toMatchObject({
      code: "conflict",
    });
    // Only the owner renames.
    await expect(svc.update(c.collection.id, as(stranger), { name: "mine" })).rejects.toMatchObject(
      { code: "forbidden" },
    );

    expect(
      (await svc.resolveRef({ owner: "owner", name: "agent-evals" }, null)).collection.id,
    ).toBe(c.collection.id);
    expect((await svc.resolveRef({ id: c.collection.id }, null)).collection.id).toBe(
      c.collection.id,
    );
    await expect(svc.getByName("nobody", "evals", null)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("stores readme and normalized tags", async () => {
    const svc = t.services.collections;
    const c = await svc.create(as(owner), {
      title: "Card",
      readme: "# Hello\n\nWorld",
      tags: ["Rust", "rust", "evals"],
    });
    expect(c.collection.tags).toEqual(["rust", "evals"]);
    const d = toCollectionDetail(await svc.get(c.collection.id, null));
    expect(d.readme).toBe("# Hello\n\nWorld");
    expect(d.name).toBe("card");
    await svc.update(c.collection.id, as(owner), { readme: "  ", tags: [] });
    const d2 = toCollectionDetail(await svc.get(c.collection.id, null));
    expect(d2.readme).toBeNull();
    expect(d2.tags).toEqual([]);
  });
});

describe("contributors", () => {
  it("lets contributors add their traces, remove only their own, and see private collections", async () => {
    const svc = t.services.collections;
    const c = await svc.create(as(owner), { title: "Team", visibility: "private" });
    const id = c.collection.id;
    const ownerPub = await uploadTrace(t, owner.id, makeTrace({ title: "owner pub" }), {
      publish: true,
    });
    const helperDraft = await uploadTrace(t, helper.id, makeTrace({ title: "helper draft" }));
    const helperPub = await uploadTrace(t, helper.id, makeTrace({ title: "helper pub" }), {
      publish: true,
    });

    await expect(svc.get(id, as(helper))).rejects.toMatchObject({ code: "not_found" });
    await expect(svc.addItem(id, as(helper), helperPub.traceId)).rejects.toMatchObject({
      code: "not_found",
    });

    // only the owner manages members
    await expect(svc.addMember(id, as(stranger), "helper")).rejects.toMatchObject({
      code: "not_found",
    });
    const m = await svc.addMember(id, as(owner), "@Helper");
    expect(m.user.id).toBe(helper.id);
    expect(m.role).toBe("contributor");
    expect(m.status).toBe("invited");
    await svc.addMember(id, as(owner), "helper"); // idempotent
    await expect(svc.addMember(id, as(owner), "owner")).rejects.toMatchObject({
      code: "bad_request",
    });
    await expect(svc.addMember(id, as(owner), "ghost")).rejects.toMatchObject({
      code: "not_found",
    });

    // An invitation grants nothing until it is accepted.
    await expect(svc.get(id, as(helper))).rejects.toMatchObject({ code: "not_found" });
    await svc.acceptInvitation(id, as(helper));
    const seen = toCollectionDetail(await svc.get(id, as(helper)));
    expect(seen.role).toBe("contributor");
    expect(seen.contributors.map((u) => u.username)).toEqual(["helper"]);

    await svc.addItem(id, as(owner), ownerPub.traceId);
    await svc.addItem(id, as(helper), helperDraft.traceId); // own draft
    await svc.addItem(id, as(helper), helperPub.traceId);

    // contributors can't remove or re-note the owner's items, reorder, edit or delete
    await expect(svc.removeItem(id, as(helper), ownerPub.traceId)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(svc.addItem(id, as(helper), ownerPub.traceId, "mine")).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(svc.reorder(id, as(helper), [helperPub.traceId])).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(svc.update(id, as(helper), { title: "x" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(svc.delete(id, as(helper))).rejects.toMatchObject({ code: "forbidden" });

    // owner sees everything except the contributor's draft
    const ownerView = toCollectionDetail(await svc.get(id, as(owner)));
    expect(ownerView.items.map((i) => i.trace.title)).toEqual(["owner pub", "helper pub"]);
    expect(ownerView.items.find((i) => i.trace.title === "helper pub")?.addedBy).toBe(helper.id);
    expect(ownerView.itemCount).toBe(3);
    const helperView = toCollectionDetail(await svc.get(id, as(helper)));
    expect(helperView.items.map((i) => i.trace.title)).toEqual([
      "owner pub",
      "helper draft",
      "helper pub",
    ]);

    await svc.removeItem(id, as(helper), helperPub.traceId);
    expect((await svc.get(id, as(owner))).collection.itemCount).toBe(2);

    // writable list includes the contribution; leaving removes access but keeps items
    expect((await svc.listWritable(as(helper))).map((x) => x.collection.id)).toEqual([id]);
    await expect(svc.removeMember(id, as(stranger), helper.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await svc.removeMember(id, as(helper), helper.id);
    await expect(svc.get(id, as(helper))).rejects.toMatchObject({ code: "not_found" });
    expect((await svc.get(id, as(owner))).collection.itemCount).toBe(2);
  });

  it("lists public contributions on profiles", async () => {
    const svc = t.services.collections;
    const pub = await svc.create(as(owner), { title: "Pub" });
    const priv = await svc.create(as(owner), { title: "Priv", visibility: "private" });
    await svc.addMember(pub.collection.id, as(owner), "helper");
    await svc.addMember(priv.collection.id, as(owner), "helper");
    // Invitations don't show on profiles until accepted.
    expect(await svc.listContributing(helper.id, as(helper))).toEqual([]);
    expect((await svc.listByOwner(owner.id, as(helper))).length).toBe(1);
    await svc.acceptInvitation(pub.collection.id, as(helper));
    await svc.acceptInvitation(priv.collection.id, as(helper));
    expect((await svc.listContributing(helper.id, null)).map((c) => c.collection.title)).toEqual([
      "Pub",
    ]);
    expect(
      (await svc.listContributing(helper.id, as(helper))).map((c) => c.collection.title).sort(),
    ).toEqual(["Priv", "Pub"]);
    // a contributor sees the owner's private collection on the owner's profile too
    expect((await svc.listByOwner(owner.id, as(helper))).length).toBe(2);
    expect((await svc.listByOwner(owner.id, as(stranger))).length).toBe(1);
  });
});

describe("contributor invitations", () => {
  it("lists, accepts and declines invitations; only the owner sees pending ones", async () => {
    const svc = t.services.collections;
    const pub = await svc.create(as(owner), { title: "Open set" });
    const priv = await svc.create(as(owner), { title: "Secret set", visibility: "private" });
    await svc.addMember(pub.collection.id, as(owner), "helper");
    await svc.addMember(priv.collection.id, as(owner), "helper");

    const invites = await svc.listInvitations(as(helper));
    expect(invites.map((i) => i.collection.title).sort()).toEqual(["Open set", "Secret set"]);
    expect(invites.every((i) => i.invitedBy?.id === owner.id)).toBe(true);
    expect(await svc.listInvitations(as(stranger))).toEqual([]);
    await expect(svc.listInvitations(null)).rejects.toMatchObject({ code: "unauthorized" });

    // Not a contributor anywhere yet: not public, not in the member list others see.
    const pubId = pub.collection.id;
    expect(toCollectionDetail(await svc.get(pubId, null)).contributors).toEqual([]);
    expect(await svc.listMembers(pubId, as(stranger))).toEqual([]);
    expect(await svc.listMembers(pubId, as(helper))).toEqual([]);
    const ownerList = await svc.listMembers(pubId, as(owner));
    expect(ownerList.map((m) => [m.user.username, m.status])).toEqual([["helper", "invited"]]);
    expect((await svc.listMembers(pubId, as(admin))).length).toBe(1);
    await expect(svc.addItem(pubId, as(helper), "trace_x")).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await svc.listWritable(as(helper))).toEqual([]);

    // Accept: a contributor, listed publicly, with acceptedAt set. Accepting again is a no-op.
    const accepted = await svc.acceptInvitation(pubId, as(helper));
    expect(accepted.role).toBe("contributor");
    await svc.acceptInvitation(pubId, as(helper));
    expect(toCollectionDetail(await svc.get(pubId, null)).contributors.map((u) => u.id)).toEqual([
      helper.id,
    ]);
    const [row] = await t.db
      .select()
      .from(schema.collectionMembers)
      .where(eq(schema.collectionMembers.collectionId, pubId));
    expect(row).toMatchObject({ status: "active", acceptedAt: t.clock.now() });
    // Re-inviting a contributor doesn't demote them.
    expect((await svc.addMember(pubId, as(owner), "helper")).status).toBe("active");
    // Declining never removes an accepted membership.
    await svc.declineInvitation(pubId, as(helper));
    expect((await svc.get(pubId, as(helper))).role).toBe("contributor");

    // Decline: the invitation is gone and can't be accepted any more.
    const privId = priv.collection.id;
    await svc.declineInvitation(privId, as(helper));
    expect(await svc.listInvitations(as(helper))).toEqual([]);
    await expect(svc.acceptInvitation(privId, as(helper))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(svc.acceptInvitation(privId, as(stranger))).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("lets the owner cancel an invitation and the invitee decline a private one", async () => {
    const svc = t.services.collections;
    const priv = await svc.create(as(owner), { title: "Hidden", visibility: "private" });
    const id = priv.collection.id;
    await svc.addMember(id, as(owner), "helper");
    await svc.removeMember(id, as(owner), helper.id);
    expect(await svc.listInvitations(as(helper))).toEqual([]);
    // The invitee can't see the private collection, but can still remove their own invitation.
    await svc.addMember(id, as(owner), "helper");
    await svc.removeMember(id, as(helper), helper.id);
    expect(await svc.listInvitations(as(helper))).toEqual([]);
  });

  it("hides invitations from banned owners", async () => {
    const svc = t.services.collections;
    const c = await svc.create(as(owner), { title: "Spammy" });
    await svc.addMember(c.collection.id, as(owner), "helper");
    await t.services.moderation.ban(owner.id, as(admin), "spam");
    expect(await svc.listInvitations(as(helper))).toEqual([]);
    await expect(svc.acceptInvitation(c.collection.id, as(helper))).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("likes", () => {
  it("is idempotent, counts, and refuses self-likes and invisible collections", async () => {
    const svc = t.services.collections;
    const c = await svc.create(as(owner), { title: "Likeable" });
    const id = c.collection.id;
    await expect(svc.setLike(id, as(owner), true)).rejects.toMatchObject({ code: "forbidden" });
    await expect(svc.setLike(id, null, true)).rejects.toMatchObject({ code: "unauthorized" });
    expect(await svc.setLike(id, as(stranger), true)).toEqual({ likeCount: 1, likedByMe: true });
    expect(await svc.setLike(id, as(stranger), true)).toEqual({ likeCount: 1, likedByMe: true });
    expect(await svc.setLike(id, as(helper), true)).toEqual({ likeCount: 2, likedByMe: true });
    expect(toCollectionDetail(await svc.get(id, as(helper))).likedByMe).toBe(true);
    expect(await svc.setLike(id, as(helper), false)).toEqual({ likeCount: 1, likedByMe: false });
    expect(await svc.setLike(id, as(helper), false)).toEqual({ likeCount: 1, likedByMe: false });

    const priv = await svc.create(as(owner), { title: "Hidden", visibility: "private" });
    await expect(svc.setLike(priv.collection.id, as(stranger), true)).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("bulk add", () => {
  it("adds eligible traces and reports the rest", async () => {
    const svc = t.services.collections;
    const t2 = await createTestContext({ limits: { collectionMaxItems: 3 } });
    try {
      const o = await createUser(t2, "o");
      const x = await createUser(t2, "x");
      const c = await t2.services.collections.create(as(o), { title: "Small" });
      const mine1 = await uploadTrace(t2, o.id, makeTrace({ title: "m1" }));
      const mine2 = await uploadTrace(t2, o.id, makeTrace({ title: "m2" }), { publish: true });
      const theirs = await uploadTrace(t2, x.id, makeTrace({ title: "x pub" }), {
        publish: true,
      });
      const theirDraft = await uploadTrace(t2, x.id, makeTrace({ title: "x draft" }));
      const mine3 = await uploadTrace(t2, o.id, makeTrace({ title: "m3" }), { publish: true });
      await t2.services.collections.addItem(c.collection.id, as(o), mine1.traceId);
      const r = await t2.services.collections.addItems(c.collection.id, as(o), [
        mine1.traceId,
        mine2.traceId,
        mine2.traceId,
        theirDraft.traceId,
        "t_doesnotexist",
        theirs.traceId,
        mine3.traceId,
      ]);
      expect(r.added).toEqual([mine2.traceId, theirs.traceId]);
      expect(r.skipped).toEqual([
        { traceId: theirDraft.traceId, reason: "not_found" },
        { traceId: "t_doesnotexist", reason: "not_found" },
        { traceId: mine1.traceId, reason: "already_added" },
        { traceId: mine3.traceId, reason: "full" },
      ]);
      const d = await t2.services.collections.get(c.collection.id, as(o));
      expect(d.collection.itemCount).toBe(3);
      expect(d.items.map((i) => i.position)).toEqual([0, 1, 2]);
      await expect(
        t2.services.collections.addItems(c.collection.id, as(x), [theirs.traceId]),
      ).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      await t2.close();
    }
    expect(svc).toBeDefined();
  });
});

describe("uploading into a collection", () => {
  it("adds processed uploads for owners and contributors only", async () => {
    const svc = t.services.collections;
    const c = await svc.create(as(owner), { title: "Inbox" });
    const id = c.collection.id;

    const up = await uploadTrace(t, owner.id, makeTrace({ title: "draft upload" }), {
      collectionId: id,
    });
    expect(up.collectionId).toBe(id);
    const pub = await uploadTrace(t, owner.id, makeTrace({ title: "pub upload" }), {
      collectionId: id,
      publish: true,
    });

    // strangers can't target the collection
    await expect(
      uploadTrace(t, stranger.id, makeTrace({ title: "nope" }), { collectionId: id }),
    ).rejects.toMatchObject({ code: "not_found" });

    // an invited user can't target it before accepting
    await svc.addMember(id, as(owner), "helper");
    await expect(
      uploadTrace(t, helper.id, makeTrace({ title: "too early" }), { collectionId: id }),
    ).rejects.toMatchObject({ code: "not_found" });
    await svc.acceptInvitation(id, as(helper));

    // contributor removed between upload and processing → not added, upload still succeeds
    const created = await t.services.uploads.createUpload(helper.id, {
      agent: "claude-code",
      sourceKeyHash: "a".repeat(64),
      sizeBytes: 10,
      sha256: "b".repeat(64),
      publish: false,
      collectionId: id,
    });
    expect(created.collectionId).toBe(id);
    const helperUp = await uploadTrace(t, helper.id, makeTrace({ title: "helper upload" }), {
      collectionId: id,
      publish: true,
    });
    await svc.removeMember(id, as(owner), helper.id);
    const late = await uploadTraceStartedBeforeRemoval();

    const d = toCollectionDetail(await svc.get(id, as(owner)));
    expect(d.items.map((i) => i.trace.title).sort()).toEqual(
      ["draft upload", "helper upload", "pub upload"].sort(),
    );
    expect(d.items.find((i) => i.trace.id === helperUp.traceId)?.addedBy).toBe(helper.id);
    expect(late.status).toBe("published");
    expect(d.items.some((i) => i.trace.id === late.traceId)).toBe(false);

    // re-uploading the same session doesn't duplicate the item
    const upload = await t.db
      .select()
      .from(schema.uploads)
      .where(eq(schema.uploads.traceId, up.traceId));
    expect(upload[0]?.collectionId).toBe(id);
    expect(pub.traceId).not.toBe(up.traceId);

    async function uploadTraceStartedBeforeRemoval() {
      // Membership is re-checked when processing finishes.
      await svc.addMember(id, as(owner), "helper");
      await svc.acceptInvitation(id, as(helper));
      const trace = makeTrace({ title: "late helper upload" });
      const { gzipTrace } = await import("../src/testing.js");
      const { blobKeys } = await import("../src/storage/blob-store.js");
      const { body, sha256 } = gzipTrace(trace);
      const res = await t.services.uploads.createUpload(helper.id, {
        agent: "claude-code",
        sourceKeyHash: "c".repeat(64),
        sizeBytes: body.length,
        sha256,
        publish: true,
        collectionId: id,
      });
      await t.blobs.put(blobKeys.incoming(res.uploadId), body);
      await t.services.uploads.completeUpload(helper.id, res.uploadId);
      await svc.removeMember(id, as(owner), helper.id);
      await t.drain();
      const [row] = await t.db
        .select({ status: schema.traces.status })
        .from(schema.traces)
        .where(eq(schema.traces.id, res.traceId));
      return { traceId: res.traceId, status: row!.status };
    }
  });

  it("re-uploads add an existing trace once", async () => {
    const svc = t.services.collections;
    const c = await svc.create(as(owner), { title: "Again" });
    await uploadTrace(t, owner.id, makeTrace({ title: "v1" }), { key: "same" });
    await uploadTrace(t, owner.id, makeTrace({ title: "v2" }), {
      key: "same",
      collectionId: c.collection.id,
    });
    await uploadTrace(t, owner.id, makeTrace({ title: "v3" }), {
      key: "same",
      collectionId: c.collection.id,
    });
    expect((await svc.get(c.collection.id, as(owner))).collection.itemCount).toBe(1);
  });
});

describe("explore search and stats", () => {
  it("lists public non-empty collections with sorts, filters and paging", async () => {
    const svc = t.services.collections;
    const pubTrace = await uploadTrace(t, owner.id, makeTrace({ title: "p" }), { publish: true });
    const pub2 = await uploadTrace(t, stranger.id, makeTrace({ title: "p2" }), { publish: true });
    const draft = await uploadTrace(t, owner.id, makeTrace({ title: "d" }));

    const a = await svc.create(as(owner), {
      title: "Rust agents",
      description: "Great rust work",
      tags: ["rust"],
    });
    await svc.addItems(a.collection.id, as(owner), [pubTrace.traceId, pub2.traceId]);
    t.clock.advanceHours(5);
    const b = await svc.create(as(stranger), { title: "Python evals", tags: ["python"] });
    await svc.addItem(b.collection.id, as(stranger), pub2.traceId);
    const onlyDraft = await svc.create(as(owner), { title: "Draft only" });
    await svc.addItem(onlyDraft.collection.id, as(owner), draft.traceId);
    const priv = await svc.create(as(owner), { title: "Private rust", visibility: "private" });
    await svc.addItem(priv.collection.id, as(owner), pubTrace.traceId);
    await svc.create(as(owner), { title: "Empty" });

    const titles = async (q: Parameters<typeof svc.search>[0]) =>
      (await svc.search(q)).items.map((i) => i.collection.title);

    expect((await titles({ sort: "updated", limit: 24 })).sort()).toEqual([
      "Python evals",
      "Rust agents",
    ]);
    expect(await titles({ sort: "updated", limit: 24 })).toEqual(["Python evals", "Rust agents"]);
    expect(await titles({ sort: "traces", limit: 24 })).toEqual(["Rust agents", "Python evals"]);
    expect(await titles({ q: "rust", sort: "updated", limit: 24 })).toEqual(["Rust agents"]);
    expect(await titles({ q: "great", sort: "updated", limit: 24 })).toEqual(["Rust agents"]);
    expect(await titles({ tag: "python", sort: "updated", limit: 24 })).toEqual(["Python evals"]);
    expect(await titles({ owner: "OWNER", sort: "updated", limit: 24 })).toEqual(["Rust agents"]);

    await svc.setLike(a.collection.id, as(helper), true);
    await svc.setLike(a.collection.id, as(stranger), true);
    expect(await titles({ sort: "likes", limit: 24 })).toEqual(["Rust agents", "Python evals"]);
    expect(await titles({ sort: "trending", limit: 24 })).toEqual(["Rust agents", "Python evals"]);

    const first = await svc.search({ sort: "updated", limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.items[0]!.publishedCount).toBe(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await svc.search({ sort: "updated", limit: 1, cursor: first.nextCursor! });
    expect(second.items.map((i) => i.collection.title)).toEqual(["Rust agents"]);
    expect(second.nextCursor).toBeNull();
    await expect(svc.search({ sort: "updated", limit: 1, cursor: "!!" })).rejects.toMatchObject({
      code: "bad_request",
    });

    // admin hiding removes it from explore and from public view
    await expect(svc.setHidden(a.collection.id, as(owner), true)).rejects.toMatchObject({
      code: "forbidden",
    });
    await svc.setHidden(a.collection.id, as(admin), true, "spam");
    expect(await titles({ sort: "updated", limit: 24 })).toEqual(["Python evals"]);
    await expect(svc.get(a.collection.id, as(stranger))).rejects.toMatchObject({
      code: "not_found",
    });
    expect(toCollectionDetail(await svc.get(a.collection.id, as(owner))).hidden).toBe(true);
    expect((await svc.adminList(as(admin), { hiddenOnly: true })).length).toBe(1);
    await svc.setHidden(a.collection.id, as(admin), false);
    expect((await titles({ sort: "updated", limit: 24 })).length).toBe(2);

    const st = await svc.stats(a.collection.id);
    expect(st.publishedCount).toBe(2);
    expect(st.agents).toEqual([{ name: "claude-code", count: 2 }]);
    expect(st.totalTokens).toBeGreaterThanOrEqual(0);
    expect(st.lastPublishedAt).toBeInstanceOf(Date);
  });

  it("counts collection exports as downloads", async () => {
    const svc = t.services.collections;
    const p = await uploadTrace(t, owner.id, makeTrace({ title: "p" }), { publish: true });
    const c = await svc.create(as(owner), { title: "Dataset", readme: "## Why\n\nBecause." });
    await svc.addItem(c.collection.id, as(owner), p.traceId);
    await t.services.exports.createExport(as(stranger), { collectionId: c.collection.id });
    await t.services.exports.createExport(as(stranger), { collectionId: c.collection.id });
    expect((await svc.get(c.collection.id, null)).collection.downloadCount).toBe(2);
  });
});

describe("migration 0005", () => {
  it("backfills unique names from old slugs and added_by from owners", async () => {
    const pg = await PGlite.create({ extensions: { pg_trgm, unaccent } });
    try {
      const journal = JSON.parse(
        readFileSync(join(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf8"),
      ) as { entries: { tag: string }[] };
      const run = async (tag: string) => {
        const sqlText = readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), "utf8");
        for (const stmt of sqlText.split("--> statement-breakpoint")) {
          if (stmt.trim()) await pg.exec(stmt);
        }
      };
      const tags = journal.entries.map((e) => e.tag);
      const idx = tags.indexOf("0005_collection_repos");
      expect(idx).toBeGreaterThan(0);
      for (const tag of tags.slice(0, idx)) await run(tag);
      await pg.exec(`
        insert into users (id, clerk_user_id, username) values ('u_a', 'ck_a', 'a'), ('u_b', 'ck_b', 'b');
        insert into collections (id, owner_id, title, slug, created_at) values
          ('c_AAAAAAAAAAA1', 'u_a', 'Dup', 'dup', '2026-01-01'),
          ('c_AAAAAAAAAAA2', 'u_a', 'Dup', 'dup', '2026-01-02'),
          ('c_AAAAAAAAAAA3', 'u_b', 'Dup', 'dup', '2026-01-03'),
          ('c_AAAAAAAAAAA4', 'u_a', '???', '', '2026-01-04');
        insert into traces (id, user_id, status, source_key_hash, agent) values ('t_1', 'u_a', 'published', 'k', 'codex');
        insert into collection_items (collection_id, trace_id, position) values ('c_AAAAAAAAAAA1', 't_1', 0);
      `);
      await run("0005_collection_repos");
      const rows = await pg.query<{ id: string; name: string }>(
        "select id, name from collections order by id",
      );
      expect(rows.rows).toEqual([
        { id: "c_AAAAAAAAAAA1", name: "dup" },
        { id: "c_AAAAAAAAAAA2", name: "dup-aaaaaaaaaaa2" },
        { id: "c_AAAAAAAAAAA3", name: "dup" },
        { id: "c_AAAAAAAAAAA4", name: "c_aaaaaaaaaaa4" },
      ]);
      const items = await pg.query<{ added_by: string }>("select added_by from collection_items");
      expect(items.rows).toEqual([{ added_by: "u_a" }]);
    } finally {
      await pg.close();
    }
  });
});

describe("migration 0012", () => {
  it("keeps contributors added before invitations active", async () => {
    const pg = await PGlite.create({ extensions: { pg_trgm, unaccent } });
    try {
      const journal = JSON.parse(
        readFileSync(join(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf8"),
      ) as { entries: { tag: string }[] };
      const run = async (tag: string) => {
        const sqlText = readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), "utf8");
        for (const stmt of sqlText.split("--> statement-breakpoint")) {
          if (stmt.trim()) await pg.exec(stmt);
        }
      };
      const tags = journal.entries.map((e) => e.tag);
      const idx = tags.indexOf("0013_collection_invitations");
      expect(idx).toBeGreaterThan(0);
      for (const tag of tags.slice(0, idx)) await run(tag);
      await pg.exec(`
        insert into users (id, clerk_user_id, username) values ('u_a', 'ck_a', 'a'), ('u_b', 'ck_b', 'b');
        insert into collections (id, owner_id, title, name) values ('c_1', 'u_a', 'Team', 'team');
        insert into collection_members (collection_id, user_id, added_by) values ('c_1', 'u_b', 'u_a');
      `);
      await run("0013_collection_invitations");
      const rows = await pg.query<{ status: string; accepted_at: Date | null }>(
        "select status, accepted_at from collection_members",
      );
      expect(rows.rows).toEqual([{ status: "active", accepted_at: null }]);
      await expect(pg.exec("update collection_members set status = 'pending'")).rejects.toThrow(
        /collection_members_status_ck/,
      );
    } finally {
      await pg.close();
    }
  });
});
