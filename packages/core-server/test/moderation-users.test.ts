import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schema, type UserRow } from "../src/index.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

let t: TestContext;
let jmarlow: UserRow;
let admin: UserRow;
const as = (u: UserRow) => ({ userId: u.id, role: u.role });

beforeEach(async () => {
  t = await createTestContext();
  jmarlow = await createUser(t, "jmarlow");
  admin = await createUser(t, "root", { admin: true });
});
afterEach(async () => {
  await t.close();
});

const userRow = async (id: string) =>
  (await t.db.select().from(schema.users).where(eq(schema.users.id, id)))[0]!;

describe("reports & moderation", () => {
  it("owner PII self-report quarantines immediately without penalty", async () => {
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const v = await createUser(t, "v");
    await t.services.ranking.vote(tr.traceId, v.id, 1);
    expect((await userRow(jmarlow.id)).reputation).toBe(10);
    const r = await t.services.moderation.createReport(tr.traceId, as(jmarlow), {
      reason: "pii_leak",
      details: "my email",
    });
    expect(r.quarantined).toBe(true);
    expect(r.report.status).toBe("auto_quarantined");
    const view = await t.services.traces.get(tr.traceId, as(jmarlow));
    expect(view.trace.status).toBe("quarantined");
    expect(view.trace.quarantineSource).toBe("self_report");
    await expect(t.services.traces.get(tr.traceId, null)).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await userRow(jmarlow.id)).reputation).toBe(10); // never penalized
    // admin removal of a self-reported trace as "spam" still doesn't penalize
    await t.services.moderation.remove(tr.traceId, as(admin), "spam");
    expect((await userRow(jmarlow.id)).reputation).toBe(0); // contribution gone, no −50
  });

  it("reporter reputation decides between quarantine and the admin queue", async () => {
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const lowRep = await createUser(t, "low", { reputation: 5 });
    const r1 = await t.services.moderation.createReport(tr.traceId, as(lowRep), {
      reason: "secret_leak",
    });
    expect(r1.quarantined).toBe(false);
    expect((await t.services.traces.get(tr.traceId, null)).trace.status).toBe("published");
    const dup = await t.services.moderation.createReport(tr.traceId, as(lowRep), {
      reason: "secret_leak",
    });
    expect(dup.report.id).toBe(r1.report.id);

    const spam = await createUser(t, "spammer", { reputation: 500 });
    const r2 = await t.services.moderation.createReport(tr.traceId, as(spam), {
      reason: "low_quality",
    });
    expect(r2.quarantined).toBe(false);

    const trusted = await createUser(t, "trusted", { reputation: 20 });
    const r3 = await t.services.moderation.createReport(tr.traceId, as(trusted), {
      reason: "secret_leak",
    });
    expect(r3.quarantined).toBe(true);
    const queue = await t.services.moderation.listReports(as(admin));
    expect(queue).toHaveLength(3);
    await expect(t.services.moderation.listReports(as(jmarlow))).rejects.toMatchObject({
      code: "forbidden",
    });

    const restored = await t.services.moderation.restore(tr.traceId, as(admin), "false alarm");
    expect(restored.status).toBe("published");
    const reports = await t.db.select().from(schema.reports);
    expect(reports.every((r) => r.status === "dismissed")).toBe(true);
    const audit = await t.services.moderation.auditTrail(as(admin), {
      type: "trace",
      id: tr.traceId,
    });
    expect(audit.map((a) => a.action)).toEqual(["trace.restore"]);
  });

  it("spam removal costs −50 reputation and is audited; ban blocks activity", async () => {
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    await t.services.moderation.remove(tr.traceId, as(admin), "spam", "junk");
    expect((await userRow(jmarlow.id)).reputation).toBe(-50);
    const ledger = await t.db
      .select()
      .from(schema.reputationEvents)
      .where(eq(schema.reputationEvents.userId, jmarlow.id));
    expect(ledger.map((e) => e.reason)).toContain("spam_removal");
    // the penalty survives a full recompute
    await t.services.ranking.recomputeAll();
    expect((await userRow(jmarlow.id)).reputation).toBe(-50);

    await t.services.moderation.ban(jmarlow.id, as(admin), "spam");
    await expect(uploadTrace(t, jmarlow.id, makeTrace())).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(t.services.users.canVote(await userRow(jmarlow.id))).toBe(false);
    await t.services.moderation.unban(jmarlow.id, as(admin));
    expect((await userRow(jmarlow.id)).bannedAt).toBeNull();
    const audit = await t.db.select().from(schema.auditLog);
    expect(audit.map((a) => a.action).sort()).toEqual(["trace.remove", "user.ban", "user.unban"]);
  });

  it("void votes re-scores traces", async () => {
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const ring = await Promise.all(["r1", "r2"].map((n) => createUser(t, n)));
    for (const r of ring) await t.services.ranking.vote(tr.traceId, r.id, 1);
    expect((await t.services.traces.get(tr.traceId, null)).trace.upvotes).toBe(2);
    const res = await t.services.moderation.voidVotes(as(admin), { voterId: ring[0]!.id });
    expect(res.traces).toBe(1);
    const view = await t.services.traces.get(tr.traceId, null);
    expect(view.trace.upvotes).toBe(1);
    expect((await userRow(jmarlow.id)).reputation).toBe(10);
    await expect(t.services.ranking.vote(tr.traceId, ring[0]!.id, -1)).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("users", () => {
  it("syncs Clerk users, handles renames, and refreshes GitHub age", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ created_at: "2015-03-01T00:00:00Z", login: "octo" })),
    );
    await t.close();
    t = await createTestContext({ fetch: fetchMock as unknown as typeof fetch });
    const created = await t.services.users.upsertFromClerk({
      type: "user.created",
      data: {
        id: "clerk_1",
        username: null,
        first_name: "Octo",
        last_name: "Cat",
        image_url: "https://img/1.png",
        external_accounts: [
          { provider: "oauth_github", provider_user_id: "583231", username: "octocat" },
        ],
      },
    });
    expect(created).toMatchObject({ action: "upserted", created: true });
    if (created.action !== "upserted") throw new Error();
    expect(created.user).toMatchObject({
      username: "octocat",
      githubId: "583231",
      displayName: "Octo Cat",
      role: "user",
    });
    expect(t.queue.jobs.map((j) => j.name)).toEqual(["github.refresh"]);
    expect(t.services.users.toMe(created.user)).toMatchObject({
      canVote: false,
      tosAcceptedAt: null,
    });

    const refreshed = await t.services.users.refreshGithubAge(created.user.id);
    expect(fetchMock).toHaveBeenCalledWith("https://api.github.com/user/583231", expect.anything());
    expect(refreshed?.githubCreatedAt?.toISOString()).toBe("2015-03-01T00:00:00.000Z");

    // Rename on GitHub; another account later takes the old name.
    await t.services.users.upsertFromClerk({
      type: "user.updated",
      data: {
        id: "clerk_1",
        external_accounts: [
          { provider: "oauth_github", provider_user_id: "583231", username: "octo2" },
        ],
      },
    });
    const other = await t.services.users.upsertFromClerk({
      type: "user.created",
      data: {
        id: "clerk_2",
        external_accounts: [
          { provider: "oauth_github", provider_user_id: "9", username: "octocat" },
        ],
      },
    });
    if (other.action !== "upserted") throw new Error();
    expect(other.user.username).toBe("octocat");
    expect((await t.services.users.getByUsername("OCTO2"))?.clerkUserId).toBe("clerk_1");
    expect((await t.services.users.getByClerkId("clerk_1"))?.githubCreatedAt).not.toBeNull();

    const tos = await t.services.users.acceptTos(created.user.id);
    expect(tos.tosAcceptedAt?.toISOString()).toBe(t.clock.now().toISOString());
    expect(
      await t.services.users.upsertFromClerk({ type: "session.created", data: {} }),
    ).toMatchObject({ action: "ignored" });
  });

  it("GitHub API errors are retried (thrown); 404 just marks the check", async () => {
    const statuses = [500, 404];
    const fetchMock = vi.fn(async () => new Response("{}", { status: statuses.shift() }));
    await t.close();
    t = await createTestContext({ fetch: fetchMock as unknown as typeof fetch });
    const u = await createUser(t, "ghost", { eligible: false });
    await expect(t.services.users.refreshGithubAge(u.id)).rejects.toThrow(/500/);
    const after = await t.services.users.refreshGithubAge(u.id);
    expect(after?.githubCheckedAt).not.toBeNull();
    expect(after?.githubCreatedAt).toBeNull();
  });

  it("Clerk user.deleted cascades traces, blobs, collections, votes and exports", async () => {
    const ada = await createUser(t, "ada");
    const jmarlowTrace = await uploadTrace(t, jmarlow.id, makeTrace({ title: "jmarlow's" }), {
      publish: true,
    });
    const adaTrace = await uploadTrace(t, ada.id, makeTrace({ title: "ada's" }), { publish: true });
    await t.services.ranking.vote(adaTrace.traceId, jmarlow.id, 1);
    expect((await userRow(ada.id)).reputation).toBe(10);
    const col = await t.services.collections.create(as(jmarlow), { title: "mine" });
    await t.services.collections.addItem(col.collection.id, as(jmarlow), adaTrace.traceId);
    const adaCol = await t.services.collections.create(as(ada), { title: "ada col" });
    await t.services.collections.addItem(adaCol.collection.id, as(ada), jmarlowTrace.traceId);
    const exp = await t.services.exports.createExport(as(jmarlow), {
      collectionId: col.collection.id,
    });
    await t.drain();
    expect(t.blobs.keys().some((k) => k.startsWith("exports/"))).toBe(true);

    const res = await t.services.users.upsertFromClerk({
      type: "user.deleted",
      data: { id: "clerk_jmarlow", deleted: true },
    });
    expect(res).toMatchObject({ action: "deleted", userId: jmarlow.id });
    expect(await t.services.users.getById(jmarlow.id)).toBeNull();
    await expect(t.services.traces.get(jmarlowTrace.traceId, null)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(t.blobs.keys().filter((k) => k.includes(jmarlowTrace.traceId))).toEqual([]);
    expect(t.blobs.keys().some((k) => k.startsWith("exports/"))).toBe(false);
    expect(
      await t.db.select().from(schema.exportsTable).where(eq(schema.exportsTable.id, exp.id)),
    ).toHaveLength(0);
    expect(
      await t.db
        .select()
        .from(schema.collections)
        .where(eq(schema.collections.ownerId, jmarlow.id)),
    ).toHaveLength(0);
    // Jmarlow's upvote is gone: Ada's trace and reputation are re-scored.
    expect((await t.services.traces.get(adaTrace.traceId, null)).trace.upvotes).toBe(0);
    expect((await userRow(ada.id)).reputation).toBe(0);
    // Ada's collection lost Jmarlow's trace.
    expect(
      (await t.services.collections.get(adaCol.collection.id, as(ada))).collection.itemCount,
    ).toBe(0);
  });
});
