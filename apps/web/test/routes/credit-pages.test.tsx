import { sourceKey, type TestContext, uploadTrace } from "@traces-host/core-server/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import AdminInferencePage from "@/app/admin/inference/page";
import UsagePage from "@/app/settings/usage/page";
import { createUser, makeTrace, setup, teardown } from "../helpers";
import { resetClerk, signInAs } from "../mocks/clerk-server";

/**
 * Server-render smoke tests of the credit surfaces: Admin → Inference (settings, per-user panel,
 * flags queue) and /settings/usage. Rendered to static HTML in memory.
 */

let t: TestContext;
beforeEach(async () => {
  resetClerk();
  t = await setup();
});
afterEach(async () => {
  await teardown(t);
});

const admin = { userId: "", role: "admin" as const };

/** ada earns $1.20 from a published Traces Code trace, spends $1.00, then deletes it. */
async function seedCreditHistory() {
  const root = await createUser(t, "root", { admin: true });
  admin.userId = root.id;
  const ada = await createUser(t, "ada");
  await t.services.inferenceAdmin.updateSettings(admin, { creditUsdPerMtok: 1000 });
  const usage = (sessionKey: string | null, tokens: number, costMicros: number) =>
    t.services.inference.recordUsage({
      userId: ada.id,
      modelId: "m",
      providerId: null,
      keyId: null,
      sessionKey,
      inputTokens: tokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros,
      status: "ok",
      httpStatus: 200,
      durationMs: 10,
      startedAt: t.clock.now(),
    });
  await usage(sourceKey("tc"), 1200, 0);
  const { traceId } = await uploadTrace(
    t,
    ada.id,
    makeTrace({ agent: "traces-code", tokens: { input: 1000, output: 200 } }),
    { publish: true, agent: "traces-code", key: "tc" },
  );
  await usage(null, 1, 1_000_000);
  await t.services.traces.delete(traceId, { userId: ada.id, role: "user" });
  await t.services.creditAdmin.grant(admin, ada.id, { usd: 3, note: "thanks" });
  return { ada, traceId };
}

describe("credit pages", () => {
  it("renders Admin → Inference with the credit settings, a user's credit and the flags queue", async () => {
    const { traceId } = await seedCreditHistory();
    signInAs("clerk_root", "session_token");
    const html = renderToStaticMarkup(
      await AdminInferencePage({ searchParams: Promise.resolve({ creditUser: "@ada" }) }),
    );
    expect(html).toContain('name="creditUsdPerMtok"');
    expect(html).toContain('value="1000"');
    // Per-user panel: balance $3.00, debt $0.40, lots, history and the user's flags.
    expect(html).toContain("@ada");
    expect(html).toContain("$3.00");
    expect(html).toContain("$0.40");
    expect(html).toContain("Admin grant");
    expect(html).toContain("Taken back: deleted");
    expect(html).toContain("“thanks”");
    expect(html).toContain(`${traceId}</code> (gone)`);
    // Queue (open flags by default).
    expect(html).toContain("Deleted after earning");
    expect(html).toContain("Spent, then clawed back into debt");
    expect(html).toContain("to debt: $0.40");

    const missing = renderToStaticMarkup(
      await AdminInferencePage({
        searchParams: Promise.resolve({ creditUser: "nobody", flagStatus: "dismissed" }),
      }),
    );
    expect(missing).toContain("No user named @nobody.");
    expect(missing).toContain("No flags match these filters.");
  });

  it("renders /settings/usage with balance, debt, lots and history, without the forgiveness rule", async () => {
    await seedCreditHistory();
    signInAs("clerk_ada", "session_token");
    const html = renderToStaticMarkup(await UsagePage());
    expect(html).toContain("Traces Code credit");
    expect(html).toContain("$3.00");
    expect(html).toContain("$0.40");
    expect(html).toContain("Granted by traces.host");
    expect(html).toContain("Earned by publishing");
    expect(html).toContain("+$1.20");
    expect(html).toContain("Taken back: deleted");
    expect(html).toContain("$0.20 from your balance, $0.40 added to debt");
    expect(html).toContain("Deleted trace");
    // The usage table gains a credit column once credit paid for something.
    expect(html).toContain("Paid by credit");
    expect(html).not.toMatch(/15 days|forgiv/i);
  });
});
