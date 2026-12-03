import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { schema, TERMS_VERSION, toMe, type UserRow } from "../src/index.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

let t: TestContext;
let admin: UserRow;
const as = (u: UserRow) => ({ userId: u.id, role: u.role });

beforeEach(async () => {
  t = await createTestContext();
  admin = await createUser(t, "root", { admin: true });
});
afterEach(async () => {
  await t.close();
});

const userRow = async (id: string) =>
  (await t.db.select().from(schema.users).where(eq(schema.users.id, id)))[0];
const traceRow = async (id: string) =>
  (await t.db.select().from(schema.traces).where(eq(schema.traces.id, id)))[0]!;
const blobsOf = (traceId: string) =>
  t.blobs.keys().filter((k) => k.startsWith(`traces/${traceId}/`));

describe("Terms acceptance", () => {
  it("is required to publish, at upload time and afterwards", async () => {
    const u = await createUser(t, "newbie", { acceptedTerms: false });
    await expect(uploadTrace(t, u.id, makeTrace(), { publish: true })).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "terms_required", termsVersion: TERMS_VERSION },
    });
    const draft = await uploadTrace(t, u.id, makeTrace());
    await expect(
      t.services.traces.publish(draft.traceId, as(u), { acceptCc0: true }),
    ).rejects.toMatchObject({ details: { reason: "terms_required" } });

    const accepted = await t.services.users.acceptTos(u.id, TERMS_VERSION);
    expect(accepted.tosVersion).toBe(TERMS_VERSION);
    expect(toMe(accepted, false)).toMatchObject({
      termsAccepted: true,
      termsVersion: TERMS_VERSION,
      tosVersion: TERMS_VERSION,
    });
    const pub = await t.services.traces.publish(draft.traceId, as(u), { acceptCc0: true });
    expect(pub.trace.status).toBe("published");
  });

  it("is required to publish a pending update of a published trace, not of a draft", async () => {
    const u = await createUser(t, "reviser");
    const first = await uploadTrace(t, u.id, makeTrace({ reply: "v1" }), {
      key: "s",
      publish: true,
    });
    await uploadTrace(t, u.id, makeTrace({ reply: "v2" }), { key: "s" });
    expect((await traceRow(first.traceId)).pendingRevision).toBe(2);
    // Newer Terms the user hasn't accepted yet.
    await t.db
      .update(schema.users)
      .set({ tosVersion: "2000-01-01" })
      .where(eq(schema.users.id, u.id));
    await expect(
      t.services.traces.publishPendingRevision(first.traceId, as(u)),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "terms_required" } });
    expect((await traceRow(first.traceId)).revision).toBe(1);

    // A draft's pending update stays private, so it needs no acceptance.
    await t.services.traces.unpublish(first.traceId, as(u));
    const v = await t.services.traces.publishPendingRevision(first.traceId, as(u));
    expect(v.trace).toMatchObject({ status: "draft", revision: 2 });
  });

  it("refuses an outdated version and ignores unversioned acceptances", async () => {
    const u = await createUser(t, "old", { acceptedTerms: false });
    await expect(t.services.users.acceptTos(u.id, "2000-01-01")).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "terms_outdated", termsVersion: TERMS_VERSION },
    });
    // An acceptance recorded before versioning no longer counts.
    await t.db
      .update(schema.users)
      .set({ tosAcceptedAt: t.clock.now(), tosVersion: null })
      .where(eq(schema.users.id, u.id));
    const me = toMe((await userRow(u.id))!, false);
    expect(me.termsAccepted).toBe(false);
    await expect(uploadTrace(t, u.id, makeTrace(), { publish: true })).rejects.toMatchObject({
      details: { reason: "terms_required" },
    });
  });
});

describe("banned authors", () => {
  it("hides their traces everywhere except from admins", async () => {
    const author = await createUser(t, "author");
    const curator = await createUser(t, "curator");
    const tr = await uploadTrace(t, author.id, makeTrace(), { publish: true });
    const c = await t.services.collections.create(as(curator), { title: "Picks" });
    await t.services.collections.addItem(c.collection.id, as(curator), tr.traceId);

    await t.services.moderation.ban(author.id, as(admin), "vote ring");

    for (const viewer of [null, as(curator)]) {
      await expect(t.services.traces.get(tr.traceId, viewer)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(t.services.traces.download(tr.traceId, viewer)).rejects.toMatchObject({
        code: "not_found",
      });
    }
    await expect(
      t.services.moderation.createReport(tr.traceId, as(curator), { reason: "spam" }),
    ).rejects.toMatchObject({ code: "not_found" });
    const col = await t.services.collections.get(c.collection.id, as(curator));
    expect(col.items).toHaveLength(0);
    expect((await t.services.traces.get(tr.traceId, as(admin))).trace.status).toBe("published");

    await t.services.moderation.unban(author.id, as(admin));
    expect((await t.services.traces.get(tr.traceId, null)).trace.status).toBe("published");
  });
});

describe("manual redaction", () => {
  it("also removes the text from the stored first-prompt excerpt", async () => {
    const u = await createUser(t, "redactor");
    const tr = await uploadTrace(t, u.id, makeTrace({ prompt: "Email Jane Doe the report" }));
    expect((await traceRow(tr.traceId)).headerPrompt).toContain("Jane Doe");
    await t.services.traces.update(tr.traceId, as(u), { redactStrings: ["Jane Doe"] });
    expect((await traceRow(tr.traceId)).headerPrompt).not.toContain("Jane Doe");
    // A later metadata-only edit reindexes from the excerpt and must not bring it back.
    await t.services.traces.update(tr.traceId, as(u), { tags: ["mail"] });
    expect((await traceRow(tr.traceId)).headerPrompt).not.toContain("Jane Doe");
  });

  it("deletes the unredacted revision even when the first delete fails", async () => {
    const u = await createUser(t, "redactor");
    const tr = await uploadTrace(t, u.id, makeTrace({ prompt: "Email Jane Doe the report" }));
    const leaky = (await traceRow(tr.traceId)).blobKey!;
    t.blobs.failDeletes = (k) => k === leaky;

    await t.services.traces.update(tr.traceId, as(u), { redactStrings: ["Jane Doe"] });
    expect((await traceRow(tr.traceId)).blobKey).not.toBe(leaky);
    expect(t.blobs.keys()).toContain(leaky);
    const queued = await t.db.select().from(schema.pendingBlobDeletes);
    expect(queued.find((r) => r.key === leaky)).toMatchObject({
      reason: "manual_redaction",
      attempts: 1,
    });

    t.blobs.failDeletes = null;
    t.clock.advance(3 * 60_000);
    expect((await t.services.cleanup.run()).blobDeletesRetried).toBe(1);
    expect(t.blobs.keys()).not.toContain(leaky);
    expect(await t.db.select().from(schema.pendingBlobDeletes)).toHaveLength(0);
  });
});

describe("deleting a banned account", () => {
  it("remembers the GitHub account so signing up again stays banned", async () => {
    const u = await createUser(t, "evader");
    await t.services.moderation.ban(u.id, as(admin), "spam");
    await t.services.users.deleteUser(u.id);
    expect(await userRow(u.id)).toBeUndefined();
    const [held] = await t.db
      .select()
      .from(schema.bannedGithubAccounts)
      .where(eq(schema.bannedGithubAccounts.githubId, u.githubId!));
    expect(held).toMatchObject({ banReason: "spam" });

    const again = await createUser(t, "evader");
    expect(again.githubId).toBe(u.githubId);
    expect(again.bannedAt).not.toBeNull();
    expect(again.banReason).toBe("Previously banned GitHub account: spam");
    const audit = await t.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.targetId, again.id));
    expect(audit).toMatchObject([{ action: "user.ban", actorId: null }]);
    // The audit log outlives the ban record, so it must not carry the GitHub id.
    expect(audit[0]!.details).not.toHaveProperty("githubId");

    // Lifting the ban forgets it, so a later deletion and sign-up starts clean.
    await t.services.moderation.unban(again.id, as(admin));
    expect(await t.db.select().from(schema.bannedGithubAccounts)).toHaveLength(0);
    await t.services.users.deleteUser(again.id);
    expect((await createUser(t, "evader")).bannedAt).toBeNull();
  });

  it("leaves no link to the account in other users' reputation or the audit log", async () => {
    const author = await createUser(t, "author");
    const voter = await createUser(t, "voter");
    const tr = await uploadTrace(t, author.id, makeTrace(), { publish: true });
    await t.services.ranking.vote(tr.traceId, voter.id, 1);
    await t.services.moderation.voidVotes(as(admin), { voterId: voter.id }, "ring");
    await t.services.users.deleteUser(voter.id);
    const events = await t.db
      .select()
      .from(schema.reputationEvents)
      .where(eq(schema.reputationEvents.userId, author.id));
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.voterId === null)).toBe(true);
    const [voided] = await t.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "votes.void"));
    expect(voided!.details).not.toHaveProperty("voterId");
    expect(voided!.details).toMatchObject({ note: "ring" });
  });

  it("does not record accounts that were never banned", async () => {
    const u = await createUser(t, "leaver");
    await t.services.users.deleteUser(u.id);
    expect(await t.db.select().from(schema.bannedGithubAccounts)).toHaveLength(0);
  });
});

describe("moderator-removed traces", () => {
  async function removedTrace(username: string) {
    const owner = await createUser(t, username);
    const tr = await uploadTrace(t, owner.id, makeTrace({ title: "leaky session" }), {
      publish: true,
      key: `${username}-session`,
    });
    await t.services.traces.update(tr.traceId, as(owner), { redactStrings: ["retry"] });
    await t.services.moderation.remove(tr.traceId, as(admin), "pii");
    return { owner, traceId: tr.traceId };
  }
  const manualRedactionsOf = (traceId: string) =>
    t.db
      .select()
      .from(schema.traceManualRedactions)
      .where(eq(schema.traceManualRedactions.traceId, traceId));

  it("lets the owner purge the content but keeps the record", async () => {
    const { owner, traceId } = await removedTrace("owner");
    await expect(t.services.traces.get(traceId, as(owner))).rejects.toMatchObject({
      code: "not_found",
    });
    const info = await t.services.traces.getRemovedForOwner(traceId, as(owner));
    expect(info).toMatchObject({ title: "leaky session", reason: "pii", legalHold: false });
    expect(info!.purgeAfter.getTime() - info!.removedAt.getTime()).toBe(90 * 86_400_000);
    expect(await t.services.traces.getRemovedForOwner(traceId, as(admin))).toBeNull();
    expect(blobsOf(traceId).length).toBeGreaterThan(0);
    expect(await manualRedactionsOf(traceId)).toHaveLength(1);

    await t.services.traces.delete(traceId, as(owner));
    expect(await manualRedactionsOf(traceId)).toHaveLength(0);
    const row = await traceRow(traceId);
    expect(row).toMatchObject({ status: "removed", blobKey: null, title: "", headerPrompt: "" });
    expect(row.contentPurgedAt).not.toBeNull();
    expect(blobsOf(traceId)).toHaveLength(0);
    const chunks = await t.db
      .select()
      .from(schema.traceSearchChunks)
      .where(eq(schema.traceSearchChunks.traceId, traceId));
    expect(chunks).toHaveLength(0);
    // The record still blocks re-uploading the session.
    await expect(
      uploadTrace(t, owner.id, makeTrace(), { key: "owner-session" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Deleting again is a no-op.
    await t.services.traces.delete(traceId, as(owner));
  });

  it("keeps retrying a purge whose blob deletion fails until the content is gone", async () => {
    const { owner, traceId } = await removedTrace("flaky");
    const before = blobsOf(traceId);
    expect(before.length).toBeGreaterThan(0);
    t.blobs.failDeletes = (k) => k.startsWith(`traces/${traceId}/`);

    // The purge commits (the row no longer points at any content) and owes the deletion.
    await t.services.traces.delete(traceId, as(owner));
    expect((await traceRow(traceId)).contentPurgedAt).not.toBeNull();
    expect(blobsOf(traceId)).toEqual(before);
    const [queued] = await t.db.select().from(schema.pendingBlobDeletes);
    expect(queued).toMatchObject({
      key: `traces/${traceId}/`,
      isPrefix: true,
      reason: "content_purged",
      attempts: 1,
    });
    expect(queued!.lastError).toContain("not deleted");

    // Still failing: cleanup retries, backs off, and the other steps run.
    t.clock.advance(3 * 60_000);
    const failing = await t.services.cleanup.run();
    expect(failing).toMatchObject({ blobDeletesRetried: 0, blobDeletesFailed: 1, failedSteps: [] });
    expect((await t.db.select().from(schema.pendingBlobDeletes))[0]?.attempts).toBe(2);

    t.blobs.failDeletes = null;
    t.clock.advance(5 * 60_000);
    expect(await t.services.cleanup.run()).toMatchObject({ blobDeletesRetried: 1 });
    expect(blobsOf(traceId)).toHaveLength(0);
    expect(await t.db.select().from(schema.pendingBlobDeletes)).toHaveLength(0);
  });

  it("respects legal holds and purges after the retention period", async () => {
    const held = await removedTrace("held");
    const free = await removedTrace("free");
    await t.services.moderation.setLegalHold(held.traceId, as(admin), true, "counter-notice");
    await expect(t.services.traces.delete(held.traceId, as(held.owner))).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "legal_hold" },
    });
    await expect(
      t.services.moderation.setLegalHold(held.traceId, as(held.owner), false),
    ).rejects.toMatchObject({ code: "forbidden" });

    t.clock.advance(89 * 86_400_000);
    expect((await t.services.cleanup.run()).purgedRemovedTraces).toBe(0);
    t.clock.advance(2 * 86_400_000);
    expect((await t.services.cleanup.run()).purgedRemovedTraces).toBe(1);
    expect((await traceRow(free.traceId)).contentPurgedAt).not.toBeNull();
    expect((await traceRow(held.traceId)).contentPurgedAt).toBeNull();
    expect(blobsOf(held.traceId).length).toBeGreaterThan(0);

    await t.services.moderation.setLegalHold(held.traceId, as(admin), false);
    expect((await t.services.cleanup.run()).purgedRemovedTraces).toBe(1);
    expect(blobsOf(held.traceId)).toHaveLength(0);
    await expect(
      t.services.moderation.setLegalHold(held.traceId, as(admin), true),
    ).rejects.toMatchObject({ code: "conflict" });
    const actions = (
      await t.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, held.traceId))
    ).map((a) => a.action);
    expect(actions).toEqual(["trace.remove", "trace.legal_hold", "trace.legal_hold_release"]);
  });

  it("records admin deletes and unpublishes, and keeps held traces from admins too", async () => {
    const u = await createUser(t, "someone");
    const a = await uploadTrace(t, u.id, makeTrace(), { publish: true, key: "a" });
    const b = await uploadTrace(t, u.id, makeTrace(), { publish: true, key: "b" });
    await t.services.traces.unpublish(a.traceId, as(admin));
    await t.services.traces.delete(b.traceId, as(admin));
    const entries = await t.db.select().from(schema.auditLog);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "trace.unpublish",
          actorId: admin.id,
          targetId: a.traceId,
          details: { ownerId: u.id },
        }),
        expect.objectContaining({
          action: "trace.delete",
          actorId: admin.id,
          targetId: b.traceId,
          details: { ownerId: u.id, status: "published" },
        }),
      ]),
    );
    // The owner's own actions are not admin actions.
    await t.services.traces.delete(a.traceId, as(u));
    expect(await t.db.select().from(schema.auditLog)).toHaveLength(entries.length);

    const held = await removedTrace("heldbyadmin");
    await t.services.moderation.setLegalHold(held.traceId, as(admin), true);
    await expect(t.services.traces.delete(held.traceId, as(admin))).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "legal_hold" },
    });
    expect(blobsOf(held.traceId).length).toBeGreaterThan(0);
  });

  it("blocks account deletion while a trace is on legal hold, except after Clerk deleted it", async () => {
    const held = await removedTrace("heldaccount");
    await t.services.moderation.setLegalHold(held.traceId, as(admin), true);
    await expect(t.services.users.deleteUser(held.owner.id)).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "legal_hold" },
    });
    expect(await userRow(held.owner.id)).toBeDefined();
    expect(blobsOf(held.traceId).length).toBeGreaterThan(0);

    await t.services.users.upsertFromClerk({
      type: "user.deleted",
      data: { id: held.owner.clerkUserId },
    });
    expect(await userRow(held.owner.id)).toBeUndefined();
  });

  it("only places holds on removed traces", async () => {
    const u = await createUser(t, "pub");
    const tr = await uploadTrace(t, u.id, makeTrace(), { publish: true });
    await expect(
      t.services.moderation.setLegalHold(tr.traceId, as(admin), true),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});
