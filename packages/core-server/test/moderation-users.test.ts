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

describe("anonymous reports", () => {
  const source = { ipHash: "a".repeat(64) };

  it("never quarantine, dedupe per connection and store the contact", async () => {
    const m = t.services.moderation;
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const r = await m.createAnonymousReport(
      tr.traceId,
      { reason: "secret_leak", details: "key in turn 2", contact: "leaked@example.com" },
      source,
    );
    expect(r.quarantined).toBe(false);
    expect(r.report).toMatchObject({
      status: "open",
      reporterId: null,
      reporterContact: "leaked@example.com",
      reporterIpHash: source.ipHash,
    });
    expect((await t.services.traces.get(tr.traceId, null)).trace.status).toBe("published");
    // Same connection, trace and reason while pending: the first report comes back.
    const dup = await m.createAnonymousReport(tr.traceId, { reason: "secret_leak" }, source);
    expect(dup.report.id).toBe(r.report.id);
    // Another connection files its own report.
    const other = await m.createAnonymousReport(
      tr.traceId,
      { reason: "secret_leak" },
      { ipHash: "b".repeat(64) },
    );
    expect(other.report.id).not.toBe(r.report.id);
    expect(await t.db.select().from(schema.reports)).toHaveLength(2);
  });

  it("can't reach drafts or removed traces", async () => {
    const m = t.services.moderation;
    const draft = await uploadTrace(t, jmarlow.id, makeTrace());
    await expect(
      m.createAnonymousReport(draft.traceId, { reason: "pii_leak" }, source),
    ).rejects.toMatchObject({ code: "not_found" });
    const pub = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    await m.remove(pub.traceId, as(admin), "pii");
    await expect(
      m.createAnonymousReport(pub.traceId, { reason: "pii_leak" }, source),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("signed-in reports ignore a contact address", async () => {
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const u = await createUser(t, "someone");
    const r = await t.services.moderation.createReport(tr.traceId, as(u), {
      reason: "spam",
      contact: "someone@example.com",
    });
    expect(r.report.reporterContact).toBeNull();
    expect(r.report.reporterIpHash).toBeNull();
  });

  it("leak reports sort first in the pending queue only", async () => {
    const m = t.services.moderation;
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const u = await createUser(t, "u1");
    await m.createReport(tr.traceId, as(u), { reason: "spam" });
    t.clock.advance(1000);
    await m.createAnonymousReport(tr.traceId, { reason: "pii_leak" }, source);
    t.clock.advance(1000);
    await m.createReport(tr.traceId, as(u), { reason: "low_quality" });
    const pending = await m.listReports(as(admin));
    expect(pending.map((r) => r.reason)).toEqual(["pii_leak", "low_quality", "spam"]);
    for (const r of pending) await m.resolveReport(r.id, as(admin), "dismissed");
    const resolved = await m.listReports(as(admin), { status: ["actioned", "dismissed"] });
    expect(resolved.map((r) => r.reason)).toEqual(["low_quality", "pii_leak", "spam"]);
  });

  it("cleanup deletes the contact and IP hash once resolved", async () => {
    const m = t.services.moderation;
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const open = await m.createAnonymousReport(
      tr.traceId,
      { reason: "pii_leak", contact: "a@example.com" },
      source,
    );
    const done = await m.createAnonymousReport(
      tr.traceId,
      { reason: "other", contact: "b@example.com" },
      source,
    );
    await m.resolveReport(done.report.id, as(admin), "actioned");
    t.clock.advance(30 * 86_400_000);
    expect((await t.services.cleanup.run()).anonymousReportContacts).toBe(1);
    const rows = new Map((await t.db.select().from(schema.reports)).map((r) => [r.id, r]));
    // Within the retention period: an open report keeps its contact until it is resolved.
    expect(rows.get(open.report.id)).toMatchObject({
      reporterContact: "a@example.com",
      reporterIpHash: source.ipHash,
    });
    expect(rows.get(done.report.id)).toMatchObject({ reporterContact: null, reporterIpHash: null });
    expect((await t.services.cleanup.run()).anonymousReportContacts).toBe(0);
  });
});

describe("anonymous report contact retention", () => {
  it("deletes an open report's contact after 90 days by default, not before", async () => {
    const c = await createTestContext();
    try {
      expect(c.ctx.config.limits.anonymousReportContactRetentionDays).toBe(90);
      const owner = await createUser(c, "owner");
      const tr = await uploadTrace(c, owner.id, makeTrace(), { publish: true });
      const r = await c.services.moderation.createAnonymousReport(
        tr.traceId,
        { reason: "pii_leak", contact: "a@example.com" },
        { ipHash: "c".repeat(64) },
      );
      c.clock.advance(90 * 86_400_000 - 60_000);
      expect((await c.services.cleanup.run()).anonymousReportContacts).toBe(0);
      c.clock.advance(2 * 60_000);
      expect((await c.services.cleanup.run()).anonymousReportContacts).toBe(1);
      const [row] = await c.db
        .select()
        .from(schema.reports)
        .where(eq(schema.reports.id, r.report.id));
      // The IP hash stays while the report is open (it groups repeat reports).
      expect(row).toMatchObject({ status: "open", reporterContact: null });
      expect(row?.reporterIpHash).toBe("c".repeat(64));
    } finally {
      await c.close();
    }
  });

  it("keeps an open report's contact until it is resolved when the period is null", async () => {
    const c = await createTestContext({ limits: { anonymousReportContactRetentionDays: null } });
    try {
      const owner = await createUser(c, "owner");
      const tr = await uploadTrace(c, owner.id, makeTrace(), { publish: true });
      await c.services.moderation.createAnonymousReport(
        tr.traceId,
        { reason: "pii_leak", contact: "a@example.com" },
        { ipHash: "c".repeat(64) },
      );
      c.clock.advance(400 * 86_400_000);
      expect((await c.services.cleanup.run()).anonymousReportContacts).toBe(0);
      const [row] = await c.db.select().from(schema.reports);
      expect(row).toMatchObject({ status: "open", reporterContact: "a@example.com" });
    } finally {
      await c.close();
    }
  });
});

describe("admin views", () => {
  it("are admin-only", async () => {
    const m = t.services.moderation;
    for (const call of [
      () => m.overview(as(jmarlow)),
      () => m.listReportDetails(as(jmarlow)),
      () => m.listQuarantinedDetails(as(jmarlow)),
      () => m.listUsers(as(jmarlow)),
      () => m.auditLogPage(as(jmarlow)),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "forbidden" });
    }
  });

  it("overview, report details and quarantine details join traces and users", async () => {
    const m = t.services.moderation;
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const reporter = await createUser(t, "reporter", { reputation: 20 });
    const lowRep = await createUser(t, "lowrep");
    await m.createReport(tr.traceId, as(lowRep), { reason: "spam", details: "ads" });
    await m.createReport(tr.traceId, as(reporter), { reason: "secret_leak" });
    const spammer = await createUser(t, "spammer");
    await m.ban(spammer.id, as(admin), "spam");

    expect(await m.overview(as(admin))).toEqual({
      pendingReports: 2,
      quarantinedTraces: 1,
      bannedUsers: 1,
    });

    const details = await m.listReportDetails(as(admin));
    expect(details.map((d) => [d.report.reason, d.reporter?.username]).sort()).toEqual([
      ["secret_leak", "reporter"],
      ["spam", "lowrep"],
    ]);
    expect(details.every((d) => d.trace?.id === tr.traceId)).toBe(true);
    expect(details.every((d) => d.author?.username === "jmarlow")).toBe(true);
    expect(details.every((d) => d.resolver === null)).toBe(true);

    const quarantined = await m.listQuarantinedDetails(as(admin));
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]!.author?.username).toBe("jmarlow");
    expect(quarantined[0]!.pendingReports).toBe(2);

    const spamReport = details.find((d) => d.report.reason === "spam")!;
    await m.resolveReport(spamReport.report.id, as(admin), "dismissed", "not spam");
    const resolved = await m.listReportDetails(as(admin), { status: ["actioned", "dismissed"] });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.resolver?.username).toBe("root");
    expect(resolved[0]!.report.resolutionNote).toBe("not spam");
    expect((await m.overview(as(admin))).pendingReports).toBe(1);
  });

  it("report details survive a deleted trace", async () => {
    const m = t.services.moderation;
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    await m.createReport(tr.traceId, as(admin), { reason: "other" });
    await t.db.delete(schema.traces).where(eq(schema.traces.id, tr.traceId));
    const [d] = await m.listReportDetails(as(admin));
    expect(d?.trace).toBeNull();
    expect(d?.author).toBeNull();
    expect(d?.reporter?.username).toBe("root");
  });

  it("listUsers searches, filters and pages", async () => {
    const m = t.services.moderation;
    await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    await uploadTrace(t, jmarlow.id, makeTrace()); // draft: not counted
    const others = [];
    for (const n of ["alphaone", "alphatwo", "beta"]) others.push(await createUser(t, n));
    await m.ban(others[2]!.id, as(admin), "spam");

    const all = await m.listUsers(as(admin));
    expect(all.items).toHaveLength(5);
    expect(all.nextOffset).toBeNull();
    expect(all.items.find((i) => i.user.id === jmarlow.id)?.publishedTraces).toBe(1);

    const search = await m.listUsers(as(admin), { query: "@ALPHA" });
    expect(search.items.map((i) => i.user.username).sort()).toEqual(["alphaone", "alphatwo"]);
    // LIKE wildcards in the query are literal
    expect((await m.listUsers(as(admin), { query: "alpha%one" })).items).toHaveLength(0);

    const banned = await m.listUsers(as(admin), { filter: "banned" });
    expect(banned.items.map((i) => i.user.username)).toEqual(["beta"]);
    const admins = await m.listUsers(as(admin), { filter: "admins" });
    expect(admins.items.map((i) => i.user.username)).toEqual(["root"]);

    const p1 = await m.listUsers(as(admin), { limit: 2 });
    expect(p1.items).toHaveLength(2);
    expect(p1.nextOffset).toBe(2);
    const p2 = await m.listUsers(as(admin), { limit: 2, offset: 2 });
    const p3 = await m.listUsers(as(admin), { limit: 2, offset: 4 });
    expect(p3.nextOffset).toBeNull();
    const ids = [...p1.items, ...p2.items, ...p3.items].map((i) => i.user.id);
    expect(new Set(ids).size).toBe(5);
  });

  it("auditLogPage pages newest-first, filters by category and names the actor", async () => {
    const m = t.services.moderation;
    const tr = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    await m.quarantine(tr.traceId, as(admin), "check");
    await m.restore(tr.traceId, as(admin));
    await m.ban(jmarlow.id, as(admin), "spam");
    await m.unban(jmarlow.id, as(admin));

    const first = await m.auditLogPage(as(admin), { limit: 3 });
    expect(first.items.map((i) => i.entry.action)).toEqual([
      "user.unban",
      "user.ban",
      "trace.restore",
    ]);
    expect(first.items.every((i) => i.actor?.username === "root")).toBe(true);
    expect(first.items[0]!.targetUser?.username).toBe("jmarlow");
    expect(first.items[2]!.targetTrace?.id).toBe(tr.traceId);
    expect(first.items[2]!.targetUser).toBeNull();
    expect(first.nextBefore).not.toBeNull();
    const second = await m.auditLogPage(as(admin), { limit: 3, before: first.nextBefore! });
    expect(second.items.map((i) => i.entry.action)).toEqual(["trace.quarantine"]);
    expect(second.nextBefore).toBeNull();

    const traceOnly = await m.auditLogPage(as(admin), { category: "trace" });
    expect(traceOnly.items.map((i) => i.entry.action)).toEqual([
      "trace.restore",
      "trace.quarantine",
    ]);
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

  it("takes usernames from GitHub only, so a Clerk username can't take over a profile", async () => {
    const victim = await createUser(t, "victim");
    // No linked GitHub username: the Clerk username is ignored.
    const attacker = await t.services.users.upsertFromClerk({
      type: "user.created",
      data: { id: "clerk_attacker", username: "victim", external_accounts: [] },
    });
    if (attacker.action !== "upserted") throw new Error();
    expect(attacker.user.username).toMatch(/^user_[a-z0-9]+$/);
    expect((await t.services.users.getByUsername("victim"))?.id).toBe(victim.id);

    // Renaming in Clerk later changes nothing either.
    const renamed = await t.services.users.upsertFromClerk({
      type: "user.updated",
      data: { id: "clerk_attacker", username: "VICTIM", external_accounts: [] },
    });
    if (renamed.action !== "upserted") throw new Error();
    expect(renamed.user.username).toBe(attacker.user.username);
    expect((await t.services.users.getByUsername("victim"))?.id).toBe(victim.id);

    // A GitHub account without a username keeps its current name.
    const noLogin = await t.services.users.upsertFromClerk({
      type: "user.updated",
      data: {
        id: "clerk_victim",
        username: "someone-else",
        external_accounts: [{ provider: "oauth_github", provider_user_id: "4242" }],
      },
    });
    if (noLogin.action !== "upserted") throw new Error();
    expect(noLogin.user.username).toBe("victim");
  });

  it("generates user_<id> names, which no GitHub account can claim", async () => {
    const plain = await t.services.users.upsertFromClerk({
      type: "user.created",
      data: { id: "clerk_plain", external_accounts: [] },
    });
    if (plain.action !== "upserted") throw new Error();
    const name = plain.user.username;
    expect(name).toBe(`user_${plain.user.id.slice(2).toLowerCase()}`);
    expect((await t.services.users.getByUsername(name))?.id).toBe(plain.user.id);

    // GitHub rejects underscores, so a login spelled like the name is ignored rather than trusted.
    const lookalike = await t.services.users.upsertFromClerk({
      type: "user.created",
      data: {
        id: "clerk_lookalike",
        external_accounts: [{ provider: "oauth_github", provider_user_id: "77", username: name }],
      },
    });
    if (lookalike.action !== "upserted") throw new Error();
    expect(lookalike.user.username).not.toBe(name);
    expect((await t.services.users.getByUsername(name))?.id).toBe(plain.user.id);
  });

  it("never moves aside a row holding its pre-W11 generated user-<id> name", async () => {
    const legacy = await t.services.users.upsertFromClerk({
      type: "user.created",
      data: { id: "clerk_legacy", external_accounts: [] },
    });
    if (legacy.action !== "upserted") throw new Error();
    const legacyName = `user-${legacy.user.id.slice(2).toLowerCase()}`;
    await t.db
      .update(schema.users)
      .set({ username: legacyName })
      .where(eq(schema.users.id, legacy.user.id));

    // A GitHub account literally named after it (any case) gets the usual suffix instead.
    const claimer = await t.services.users.upsertFromClerk({
      type: "user.created",
      data: {
        id: "clerk_claimer",
        external_accounts: [
          {
            provider: "oauth_github",
            provider_user_id: "31337",
            username: legacyName.toUpperCase(),
          },
        ],
      },
    });
    if (claimer.action !== "upserted") throw new Error();
    const suffixed = `${legacyName.toUpperCase()}-${claimer.user.id.slice(2, 8)}`;
    expect(claimer.user.username).toBe(suffixed);
    expect((await userRow(legacy.user.id)).username).toBe(legacyName);
    expect((await t.services.users.getByUsername(legacyName))?.id).toBe(legacy.user.id);

    // Re-syncing is stable, and other rows holding the name are still moved aside as before.
    const again = await t.services.users.upsertFromClerk({
      type: "user.updated",
      data: {
        id: "clerk_claimer",
        external_accounts: [
          {
            provider: "oauth_github",
            provider_user_id: "31337",
            username: legacyName.toUpperCase(),
          },
        ],
      },
    });
    if (again.action !== "upserted") throw new Error();
    expect(again.user.username).toBe(suffixed);

    // A row that holds someone else's generated form is an ordinary stale name and moves aside.
    const stale = await createUser(t, "stale");
    const otherForm = `user-${jmarlow.id.slice(2).toLowerCase()}`;
    await t.db
      .update(schema.users)
      .set({ username: otherForm })
      .where(eq(schema.users.id, stale.id));
    const owner = await t.services.users.upsertFromClerk({
      type: "user.created",
      data: {
        id: "clerk_owner",
        external_accounts: [
          { provider: "oauth_github", provider_user_id: "4040", username: otherForm },
        ],
      },
    });
    if (owner.action !== "upserted") throw new Error();
    expect(owner.user.username).toBe(otherForm);
    expect((await userRow(stale.id)).username).toBe(`${otherForm}-${stale.id.slice(2, 8)}`);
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
    // Every deletion was confirmed, so nothing is left owing.
    expect(await t.db.select().from(schema.pendingBlobDeletes)).toHaveLength(0);
  });

  it("an account deletion the bucket refuses is retried until the files are gone", async () => {
    const first = await uploadTrace(t, jmarlow.id, makeTrace({ title: "one" }), { publish: true });
    const second = await uploadTrace(t, jmarlow.id, makeTrace({ title: "two" }), {
      key: "second",
    });
    const exp = await t.services.exports.createExport(as(jmarlow), { filter: {} });
    await t.drain();
    const owned = () =>
      t.blobs
        .keys()
        .filter(
          (k) => k.includes(first.traceId) || k.includes(second.traceId) || k.includes(exp.id),
        );
    expect(owned().length).toBeGreaterThanOrEqual(3);
    t.blobs.failDeletes = () => true;

    await t.services.users.deleteUser(jmarlow.id);
    expect(await t.services.users.getById(jmarlow.id)).toBeNull();
    expect(owned().length).toBeGreaterThanOrEqual(3);
    const queued = await t.db.select().from(schema.pendingBlobDeletes);
    expect(queued.every((r) => r.reason === "user_deleted" && r.attempts === 1)).toBe(true);
    expect(queued.filter((r) => r.isPrefix).map((r) => r.key)).toEqual(
      expect.arrayContaining([`traces/${first.traceId}/`, `traces/${second.traceId}/`]),
    );
    expect(queued.map((r) => r.key)).toContain(`exports/${exp.id}.zip`);

    // A bucket outage: cleanup retries, backs off and still finishes its other steps.
    t.clock.advance(3 * 60_000);
    const failing = await t.services.cleanup.run();
    expect(failing.blobDeletesFailed).toBe(queued.length);
    expect(failing.failedSteps).toEqual([]);

    t.blobs.failDeletes = null;
    t.clock.advance(5 * 60_000);
    expect((await t.services.cleanup.run()).blobDeletesRetried).toBe(queued.length);
    expect(owned()).toEqual([]);
    expect(await t.db.select().from(schema.pendingBlobDeletes)).toHaveLength(0);
  });
});
