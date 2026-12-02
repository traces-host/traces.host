import { sourceKey, type TestContext, uploadTrace } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { revalidatePath } from "next/cache";
import { inferenceAction } from "@/app/admin/inference/actions";
import { IDLE } from "@/server/actions";
import { setErrorReportersForTesting } from "@/server/error-sink";
import { ownerCreditEstimates } from "@/server/loaders";
import { createUser, makeTrace, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk } from "../mocks/clerk-server";
import { recordingReporter } from "../mocks/reporter";

/**
 * Admin → Inference credit ops (settings, grant, revoke, clear debt, flag review) and the owner
 * dialogs' server-side estimates. Earning is real: gateway usage for a session key plus a
 * published Traces Code trace from that session.
 */

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  vi.mocked(revalidatePath).mockClear();
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
});

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

const admin = { userId: "", role: "admin" as const };

async function signInAdmin() {
  const u = await userAndSignIn(t, "root", "session_token", { admin: true });
  admin.userId = u.id;
  return u;
}

/** Gateway usage for a session (the verified totals earning is bounded by). */
async function serve(userId: string, key: string, tokens: { input: number; output: number }) {
  await t.services.inference.recordUsage({
    userId,
    modelId: "m",
    providerId: null,
    keyId: null,
    sessionKey: sourceKey(key),
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMicros: 0,
    status: "ok",
    httpStatus: 200,
    durationMs: 10,
    startedAt: t.clock.now(),
  });
}

/** Spends `micros` of the user's credit through the gateway's recording path. */
async function spend(userId: string, micros: number) {
  await t.services.inference.recordUsage({
    userId,
    modelId: "m",
    providerId: null,
    keyId: null,
    sessionKey: null,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMicros: micros,
    status: "ok",
    httpStatus: 200,
    durationMs: 10,
    startedAt: t.clock.now(),
  });
}

/** A Traces Code trace of 1,000 + 200 tokens, all served by the gateway. */
async function tracesCodeTrace(userId: string, opts: { publish: boolean; key?: string }) {
  const key = opts.key ?? "tc-session";
  await serve(userId, key, { input: 1000, output: 200 });
  const r = await uploadTrace(
    t,
    userId,
    makeTrace({ agent: "traces-code", tokens: { input: 1000, output: 200 } }),
    { publish: opts.publish, agent: "traces-code", key },
  );
  return r.traceId;
}

/** $1000 per 1M counted input and output tokens: the 1,000 + 200-token fixture earns $1.20. */
async function enableEarning() {
  await t.services.inferenceAdmin.updateSettings(admin, {
    creditInputUsdPerMtok: 1000,
    creditOutputUsdPerMtok: 1000,
  });
}

const auditActions = async (userId: string) =>
  (await t.services.moderation.auditTrail(admin, { type: "user", id: userId })).map(
    (a) => a.action,
  );

describe("admin → Inference credit ops", () => {
  it("are admin only", async () => {
    const ada = await createUser(t, "ada");
    await userAndSignIn(t, "mallory");
    const ops: Record<string, string>[] = [
      { op: "creditSettings", creditInputUsdPerMtok: "1", creditOutputUsdPerMtok: "5" },
      { op: "creditGrant", userId: ada.id, usd: "5" },
      { op: "creditRevoke", userId: ada.id },
      { op: "creditClearDebt", userId: ada.id },
      { op: "creditFlagReview", flagId: "cf_x", status: "reviewed" },
    ];
    for (const fields of ops) {
      expect(await inferenceAction(IDLE, form(fields))).toEqual({
        status: "error",
        error: "Admin only",
      });
    }
  });

  it("saves credit settings: input and output USD rates and caps, blank = off / no cap", async () => {
    await signInAdmin();
    // The credit form leaves the other settings alone.
    await t.services.inferenceAdmin.updateSettings(admin, {
      enabled: true,
      defaultLimit5hUsd: 5,
      defaultLimitWeekUsd: 20,
      globalLimitDayUsd: 100,
      maxConcurrentRequests: 7,
    });
    const r = await inferenceAction(
      IDLE,
      form({
        op: "creditSettings",
        creditInputUsdPerMtok: "0.5",
        creditOutputUsdPerMtok: "$2.25",
        creditMaxPerTraceUsd: "$2",
        creditMaxPerWeekUsd: "10",
        creditMaxBalanceUsd: "",
      }),
    );
    expect(r).toEqual({ status: "ok", message: "Credit settings saved." });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/inference");
    expect(await t.services.inferenceAdmin.getSettings(admin)).toMatchObject({
      creditInputMicrosPerMtok: 500_000,
      creditOutputMicrosPerMtok: 2_250_000,
      creditMaxPerTraceMicros: 2_000_000,
      creditMaxPerWeekMicros: 10_000_000,
      creditMaxBalanceMicros: null,
    });
    // Blank everything: earning off, no caps.
    await inferenceAction(IDLE, form({ op: "creditSettings" }));
    expect(await t.services.inferenceAdmin.getSettings(admin)).toMatchObject({
      creditInputMicrosPerMtok: null,
      creditOutputMicrosPerMtok: null,
      creditMaxPerTraceMicros: null,
    });
    expect(await t.services.inferenceAdmin.getSettings(admin)).toMatchObject({
      enabled: true,
      maxConcurrentRequests: 7,
    });
    for (const field of ["creditInputUsdPerMtok", "creditOutputUsdPerMtok"]) {
      const bad = await inferenceAction(IDLE, form({ op: "creditSettings", [field]: "-1" }));
      expect(bad.status).toBe("error");
    }
    expect((await t.services.moderation.auditTrail(admin)).map((a) => a.action)).toContain(
      "inference.settings.update",
    );
  });

  it("grants and revokes credit, one lot or all, with audit rows", async () => {
    await signInAdmin();
    const ada = await createUser(t, "ada");
    const granted = await inferenceAction(
      IDLE,
      form({
        op: "creditGrant",
        userId: ada.id,
        username: "ada",
        usd: "2.50",
        expiresInDays: "10",
        note: "beta tester",
      }),
    );
    expect(granted).toEqual({ status: "ok", message: "Granted $2.50 of credit for @ada." });
    await inferenceAction(IDLE, form({ op: "creditGrant", userId: ada.id, usd: "1" }));

    const panel = await t.services.creditAdmin.userCredit(admin, "ada");
    expect(panel.balanceMicros).toBe(3_500_000);
    expect(panel.lots.map((l) => [l.source, l.amountMicros, l.status])).toEqual(
      expect.arrayContaining([
        ["admin", 2_500_000, "active"],
        ["admin", 1_000_000, "active"],
      ]),
    );
    const grant = panel.events.find((e) => e.amountMicros === 2_500_000)!;
    expect(grant).toMatchObject({
      kind: "admin_grant",
      note: "beta tester",
      actorUsername: "root",
    });
    const tenDays = panel.lots.find((l) => l.amountMicros === 2_500_000)!;
    expect(tenDays.expiresAt.getTime() - tenDays.createdAt.getTime()).toBe(10 * 86_400_000);

    const one = await inferenceAction(
      IDLE,
      form({ op: "creditRevoke", userId: ada.id, username: "ada", lotId: tenDays.id }),
    );
    expect(one).toEqual({ status: "ok", message: "Revoked $2.50 of credit for @ada." });
    expect((await t.services.creditAdmin.userCredit(admin, "ada")).balanceMicros).toBe(1_000_000);
    // A revoked lot can't be revoked again.
    expect(
      await inferenceAction(IDLE, form({ op: "creditRevoke", userId: ada.id, lotId: tenDays.id })),
    ).toEqual({ status: "error", error: "This lot has no spendable credit left" });

    const all = await inferenceAction(
      IDLE,
      form({ op: "creditRevoke", userId: ada.id, note: "abuse" }),
    );
    expect(all).toEqual({ status: "ok", message: "Revoked $1.00 of credit." });
    expect((await t.services.creditAdmin.userCredit(admin, "ada")).balanceMicros).toBe(0);
    expect(await inferenceAction(IDLE, form({ op: "creditRevoke", userId: ada.id }))).toEqual({
      status: "error",
      error: "This user has no spendable credit",
    });

    const actions = await auditActions(ada.id);
    expect(actions.filter((a) => a === "inference.credit.grant")).toHaveLength(2);
    expect(actions.filter((a) => a === "inference.credit.revoke")).toHaveLength(2);
  });

  it("validates grants", async () => {
    await signInAdmin();
    const ada = await createUser(t, "ada");
    const grant = (fields: Record<string, string>) =>
      inferenceAction(IDLE, form({ op: "creditGrant", userId: ada.id, ...fields }));
    expect(await grant({})).toEqual({ status: "error", error: "Amount is required" });
    expect(await grant({ usd: "five" })).toEqual({
      status: "error",
      error: "Amount must be a USD amount like 5 or 12.50",
    });
    expect((await grant({ usd: "0" })).status).toBe("error");
    expect((await grant({ usd: "20000" })).status).toBe("error");
    expect((await grant({ usd: "1", expiresInDays: "0" })).status).toBe("error");
    expect((await grant({ usd: "1", expiresInDays: "1.5" })).status).toBe("error");
    expect(
      await inferenceAction(IDLE, form({ op: "creditGrant", userId: "u_missing", usd: "1" })),
    ).toEqual({ status: "error", error: "User not found" });
    expect((await t.services.creditAdmin.userCredit(admin, "ada")).lots).toEqual([]);
    expect(await auditActions(ada.id)).toEqual([]);
  });

  it("clears debt and reviews or dismisses the flags a clawback raised", async () => {
    await signInAdmin();
    const ada = await createUser(t, "ada");
    await enableEarning();
    const traceId = await tracesCodeTrace(ada.id, { publish: true });
    // $1.20 earned; $1.00 spent; deleting takes back $0.60: $0.20 from credit, $0.40 to debt.
    await spend(ada.id, 1_000_000);
    await t.services.traces.delete(traceId, { userId: ada.id, role: "user" });

    const before = await t.services.creditAdmin.userCredit(admin, "ada");
    expect(before.debtMicros).toBe(400_000);
    const open = await t.services.creditAdmin.listFlags(admin, { status: "open" });
    expect(open.items.map((i) => i.flag.kind).sort()).toEqual([
      "delete_after_credit",
      "spent_then_clawed",
    ]);
    expect(await t.services.creditAdmin.openFlagCount(admin)).toBe(2);

    const cleared = await inferenceAction(
      IDLE,
      form({ op: "creditClearDebt", userId: ada.id, username: "ada", note: "first time" }),
    );
    expect(cleared).toEqual({ status: "ok", message: "Cleared $0.40 of debt for @ada." });
    const after = await t.services.creditAdmin.userCredit(admin, "ada");
    expect(after.debtMicros).toBe(0);
    expect(after.events[0]).toMatchObject({
      kind: "admin_debt_cleared",
      amountMicros: 400_000,
      note: "first time",
    });
    expect(await inferenceAction(IDLE, form({ op: "creditClearDebt", userId: ada.id }))).toEqual({
      status: "error",
      error: "This user has no debt",
    });

    const [a, b] = open.items;
    const reviewed = await inferenceAction(
      IDLE,
      form({ op: "creditFlagReview", flagId: a!.flag.id, status: "reviewed", note: "warned" }),
    );
    expect(reviewed).toEqual({ status: "ok", message: "Flag marked reviewed." });
    expect(revalidatePath).toHaveBeenCalledWith("/admin", "layout");
    const dismissed = await inferenceAction(
      IDLE,
      form({ op: "creditFlagReview", flagId: b!.flag.id, status: "dismissed" }),
    );
    expect(dismissed).toEqual({ status: "ok", message: "Flag dismissed." });
    expect(await t.services.creditAdmin.openFlagCount(admin)).toBe(0);
    const all = await t.services.creditAdmin.listFlags(admin, { userId: ada.id });
    expect(all.items.find((i) => i.flag.id === a!.flag.id)).toMatchObject({
      flag: { status: "reviewed", reviewNote: "warned" },
      reviewerUsername: "root",
    });
    expect(
      await inferenceAction(
        IDLE,
        form({ op: "creditFlagReview", flagId: a!.flag.id, status: "dismissed" }),
      ),
    ).toEqual({ status: "error", error: "This flag was already reviewed" });
    // Reopening isn't a review.
    expect(
      (
        await inferenceAction(
          IDLE,
          form({ op: "creditFlagReview", flagId: b!.flag.id, status: "open" }),
        )
      ).status,
    ).toBe("error");

    const actions = await auditActions(ada.id);
    expect(actions).toEqual(
      expect.arrayContaining([
        "inference.credit.clear_debt",
        "inference.credit_flag.review",
        "inference.credit_flag.dismiss",
      ]),
    );
  });
});

describe("owner credit estimates (publish / unpublish / delete dialogs)", () => {
  it("estimates what publishing earns and what unpublishing or deleting takes back", async () => {
    await signInAdmin();
    const ada = await createUser(t, "ada");
    const viewer = { userId: ada.id, role: "user" as const };
    await enableEarning();

    const draftId = await tracesCodeTrace(ada.id, { publish: false, key: "draft" });
    const draft = { id: draftId, agent: "traces-code", isOwner: true };
    expect(await ownerCreditEstimates(draft, viewer, ["publish", "delete"])).toEqual({
      publishMicros: 1_200_000,
      publishRepayMicros: 0,
      unpublishMicros: 0,
      deleteMicros: 0,
    });
    // A pending revision's tokens are bounded by what the gateway served.
    expect(
      (
        await ownerCreditEstimates(draft, viewer, ["publish"], {
          inputTokens: 5000,
          outputTokens: 5000,
        })
      ).publishMicros,
    ).toBe(1_200_000);

    const pubId = await tracesCodeTrace(ada.id, { publish: true, key: "published" });
    const pub = { id: pubId, agent: "traces-code", isOwner: true };
    expect(await ownerCreditEstimates(pub, viewer, ["publish", "unpublish", "delete"])).toEqual({
      // Already earned: publishing again earns nothing.
      publishMicros: 0,
      publishRepayMicros: 0,
      unpublishMicros: 60_000,
      deleteMicros: 600_000,
    });
    // Only what was asked for is computed.
    expect((await ownerCreditEstimates(pub, viewer, ["delete"])).unpublishMicros).toBe(0);
  });

  it("is zero for other agents, non-owners, signed-out viewers and failures", async () => {
    await signInAdmin();
    const ada = await createUser(t, "ada");
    const bob = await createUser(t, "bob");
    await enableEarning();
    const id = await tracesCodeTrace(ada.id, { publish: true });
    const zero = { publishMicros: 0, publishRepayMicros: 0, unpublishMicros: 0, deleteMicros: 0 };
    const all = ["publish", "unpublish", "delete"] as const;
    expect(
      await ownerCreditEstimates({ id, agent: "claude-code", isOwner: true }, null, all),
    ).toEqual(zero);
    expect(
      await ownerCreditEstimates(
        { id, agent: "traces-code", isOwner: true },
        { userId: ada.id, role: "user" },
        all,
      ),
    ).not.toEqual(zero);
    expect(
      await ownerCreditEstimates(
        { id, agent: "claude-code", isOwner: true },
        { userId: ada.id, role: "user" },
        all,
      ),
    ).toEqual(zero);
    expect(
      await ownerCreditEstimates(
        { id, agent: "traces-code", isOwner: false },
        { userId: bob.id, role: "user" },
        all,
      ),
    ).toEqual(zero);
    // The service refuses (not the owner): the dialogs show nothing.
    const reporter = recordingReporter();
    setErrorReportersForTesting({ server: reporter, client: recordingReporter() });
    expect(
      await ownerCreditEstimates(
        { id, agent: "traces-code", isOwner: true },
        { userId: bob.id, role: "user" },
        all,
      ),
    ).toEqual(zero);
    // An AppError (expected refusal) is logged at warn but never reported to the tracker.
    expect(reporter.logs).toEqual([]);
    setErrorReportersForTesting(null);
  });
});
