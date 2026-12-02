import type { TestContext } from "@traces-host/core-server/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { revalidatePath } from "next/cache";
import { inferenceAction } from "@/app/admin/inference/actions";
import { IDLE } from "@/server/actions";
import { createUser, setup, teardown, userAndSignIn } from "../helpers";
import { resetClerk } from "../mocks/clerk-server";

let t: TestContext;
beforeEach(async () => {
  resetClerk();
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

describe("admin → Inference action", () => {
  it("is admin only", async () => {
    await userAndSignIn(t, "mallory");
    const r = await inferenceAction(IDLE, form({ op: "settings", maxConcurrentRequests: "4" }));
    expect(r).toEqual({ status: "error", error: "Admin only" });
  });

  it("saves settings: checkbox, blank = unlimited, USD amounts", async () => {
    await signInAdmin();
    const r = await inferenceAction(
      IDLE,
      form({
        op: "settings",
        enabled: "on",
        defaultLimit5hUsd: "$5",
        defaultLimitWeekUsd: "20",
        maxConcurrentRequests: "6",
        globalLimitHourUsd: "",
        globalLimitDayUsd: "$250",
        newAccountMinGithubAgeDays: "30",
        newAccountLimit5hUsd: "1",
        newAccountLimitWeekUsd: "",
        newAccountCreditEarnPercent: "25",
        anthropicBetaAllowlist: "interleaved-thinking-2025-05-14\n\n compact-2026-01-12 ,",
      }),
    );
    expect(r.status).toBe("ok");
    expect(revalidatePath).toHaveBeenCalledWith("/admin/inference");
    const s = await t.services.inferenceAdmin.getSettings(admin);
    expect(s).toMatchObject({
      enabled: true,
      defaultLimit5hMicros: 5_000_000,
      defaultLimitWeekMicros: 20_000_000,
      maxConcurrentRequests: 6,
      globalLimitHourMicros: null,
      globalLimitDayMicros: 250_000_000,
      newAccountMinGithubAgeDays: 30,
      newAccountLimit5hMicros: 1_000_000,
      newAccountLimitWeekMicros: null,
      newAccountCreditEarnPercent: 25,
      anthropicBetaAllowlist: ["interleaved-thinking-2025-05-14", "compact-2026-01-12"],
    });
    // Unchecked box = off. Fields the form leaves out keep the earning share and the allowlist.
    await inferenceAction(IDLE, form({ op: "settings", maxConcurrentRequests: "6" }));
    const off = await t.services.inferenceAdmin.getSettings(admin);
    expect(off).toMatchObject({
      enabled: false,
      newAccountCreditEarnPercent: 25,
      anthropicBetaAllowlist: ["interleaved-thinking-2025-05-14", "compact-2026-01-12"],
    });
    const bad = await inferenceAction(
      IDLE,
      form({ op: "settings", defaultLimit5hUsd: "five", maxConcurrentRequests: "6" }),
    );
    expect(bad.status).toBe("error");
    // A blank earning share or allowlist keeps the saved value (never 0% or an empty list).
    const blank = await inferenceAction(
      IDLE,
      form({
        op: "settings",
        maxConcurrentRequests: "6",
        newAccountCreditEarnPercent: "",
        anthropicBetaAllowlist: "\n",
      }),
    );
    expect(blank.status).toBe("ok");
    expect(await t.services.inferenceAdmin.getSettings(admin)).toMatchObject({
      newAccountCreditEarnPercent: 25,
      anthropicBetaAllowlist: ["interleaved-thinking-2025-05-14", "compact-2026-01-12"],
    });
    const fraction = await inferenceAction(
      IDLE,
      form({ op: "settings", maxConcurrentRequests: "6", newAccountCreditEarnPercent: "12.5" }),
    );
    expect(fraction.status).toBe("error");
  });

  it("refuses to enable inference without default limits and a global cap", async () => {
    await signInAdmin();
    const noCap = await inferenceAction(
      IDLE,
      form({
        op: "settings",
        enabled: "on",
        defaultLimit5hUsd: "5",
        defaultLimitWeekUsd: "20",
        maxConcurrentRequests: "6",
      }),
    );
    expect(noCap).toEqual({
      status: "error",
      error: "Set an hourly or daily global spend cap before enabling inference",
    });
    const noLimits = await inferenceAction(
      IDLE,
      form({
        op: "settings",
        enabled: "on",
        defaultLimit5hUsd: "5",
        maxConcurrentRequests: "6",
        globalLimitHourUsd: "10",
      }),
    );
    expect(noLimits).toEqual({
      status: "error",
      error: "Set the default 5-hour and weekly limits before enabling inference",
    });
    expect((await t.services.inferenceAdmin.getSettings(admin)).enabled).toBe(false);
  });

  it("manages providers, keys, models and routes", async () => {
    await signInAdmin();
    expect(
      (
        await inferenceAction(
          IDLE,
          form({
            op: "createProvider",
            name: "Anthropic",
            format: "anthropic",
            baseUrl: "https://api.anthropic.com/v1",
            headers: "anthropic-beta: tools-2024\n\n",
            enabled: "on",
          }),
        )
      ).status,
    ).toBe("ok");
    const [p] = await t.services.inferenceAdmin.listProviders(admin);
    expect(p).toMatchObject({ name: "Anthropic", headers: { "anthropic-beta": "tools-2024" } });

    const key = "sk-ant-api03-SECRETVALUE-9f3k";
    const added = await inferenceAction(
      IDLE,
      form({ op: "addKey", providerId: p!.id, label: "main", apiKey: key }),
    );
    expect(added).toEqual({ status: "ok", message: "Key …9f3k added." });
    expect(JSON.stringify(added)).not.toContain("SECRETVALUE");
    const [withKey] = await t.services.inferenceAdmin.listProviders(admin);
    expect(JSON.stringify(withKey)).not.toContain("SECRETVALUE");
    const k = withKey!.keys[0]!;
    expect(k.last4).toBe("9f3k");

    await inferenceAction(IDLE, form({ op: "setKeyEnabled", keyId: k.id, enabled: "false" }));
    expect((await t.services.inferenceAdmin.listProviders(admin))[0]!.keys[0]!.enabled).toBe(false);

    expect(
      (
        await inferenceAction(
          IDLE,
          form({
            op: "createModel",
            id: "claude-sonnet",
            name: "Claude Sonnet",
            description: "",
            enabled: "on",
            isDefault: "on",
            priceInput: "3",
            priceOutput: "15",
            priceCacheRead: "0.3",
            priceCacheWrite: "3.75",
            contextWindow: "200000",
            maxOutputTokens: "64000",
          }),
        )
      ).status,
    ).toBe("ok");
    const route = await inferenceAction(
      IDLE,
      form({
        op: "upsertRoute",
        modelId: "claude-sonnet",
        providerId: p!.id,
        upstreamModel: "claude-sonnet-4-5",
        priority: "0",
        weight: "2",
        enabled: "on",
      }),
    );
    expect(route.status).toBe("ok");
    const [m] = await t.services.inferenceAdmin.listModels(admin);
    expect(m).toMatchObject({
      id: "claude-sonnet",
      isDefault: true,
      priceCacheWrite: 3.75,
      routes: [{ upstreamModel: "claude-sonnet-4-5", weight: 2 }],
    });

    // Editing with the checkbox cleared and the description emptied.
    await inferenceAction(
      IDLE,
      form({
        op: "updateModel",
        id: "claude-sonnet",
        name: "Claude Sonnet",
        priceInput: "3",
        priceOutput: "15",
        priceCacheRead: "0.3",
        priceCacheWrite: "3.75",
      }),
    );
    const [edited] = await t.services.inferenceAdmin.listModels(admin);
    expect(edited).toMatchObject({ enabled: false, isDefault: false, description: null });

    const badHeaders = await inferenceAction(
      IDLE,
      form({
        op: "updateProvider",
        id: p!.id,
        name: "Anthropic",
        format: "anthropic",
        baseUrl: "https://api.anthropic.com/v1",
        headers: "no colon here",
      }),
    );
    expect(badHeaders.status).toBe("error");

    expect(
      (
        await inferenceAction(
          IDLE,
          form({ op: "deleteRoute", modelId: "claude-sonnet", providerId: p!.id }),
        )
      ).status,
    ).toBe("ok");
    expect((await inferenceAction(IDLE, form({ op: "deleteKey", keyId: k.id }))).status).toBe("ok");
    expect(
      (await inferenceAction(IDLE, form({ op: "deleteModel", id: "claude-sonnet" }))).status,
    ).toBe("ok");
    expect((await inferenceAction(IDLE, form({ op: "deleteProvider", id: p!.id }))).status).toBe(
      "ok",
    );
  });

  it("sets, resets and clears per-user limits by username", async () => {
    await signInAdmin();
    const ada = await createUser(t, "ada");
    const r = await inferenceAction(
      IDLE,
      form({
        op: "setLimits",
        username: "@ada",
        limit5hUsd: "2.5",
        limitWeekUsd: "",
        blocked: "on",
        note: "abuse",
      }),
    );
    expect(r).toEqual({ status: "ok", message: "Limits saved for @ada." });
    const [l] = await t.services.inferenceAdmin.listUserLimits(admin);
    expect(l).toMatchObject({
      userId: ada.id,
      limit5hMicros: 2_500_000,
      limitWeekMicros: null,
      blocked: true,
      note: "abuse",
    });
    expect(
      (await inferenceAction(IDLE, form({ op: "resetWindows", userId: ada.id, username: "ada" })))
        .status,
    ).toBe("ok");
    expect(
      (await inferenceAction(IDLE, form({ op: "clearLimits", userId: ada.id, username: "ada" })))
        .status,
    ).toBe("ok");
    expect(await t.services.inferenceAdmin.listUserLimits(admin)).toEqual([]);
    const missing = await inferenceAction(
      IDLE,
      form({ op: "setLimits", username: "nobody", limit5hUsd: "1" }),
    );
    expect(missing).toEqual({ status: "error", error: "User not found" });
  });
});
