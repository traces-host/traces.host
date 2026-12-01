import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEVICE_FLOW,
  generateUserCode,
  type MintApiKey,
  normalizeUserCode,
  schema,
  type UserRow,
} from "../src/index.js";
import { createTestContext, createUser, type TestContext } from "../src/testing.js";

let t: TestContext;
let jmarlow: UserRow;
let mint: ReturnType<typeof vi.fn<MintApiKey>>;
const as = (u: UserRow) => ({ userId: u.id, role: u.role });

beforeEach(async () => {
  let n = 0;
  mint = vi.fn<MintApiKey>(async () => {
    n++;
    return { id: `ak_${n}`, secret: `sk_test_secret_${n}` };
  });
  t = await createTestContext({ mintApiKey: mint });
  jmarlow = await createUser(t, "jmarlow");
});
afterEach(async () => {
  await t.close();
});

const row = async (userCode: string) =>
  (
    await t.db
      .select()
      .from(schema.cliDeviceRequests)
      .where(eq(schema.cliDeviceRequests.userCode, userCode))
  )[0]!;

describe("user codes", () => {
  it("generates XXXX-XXXX codes from the consonant alphabet", () => {
    for (let i = 0; i < 200; i++) {
      const c = generateUserCode();
      expect(c).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
      expect(normalizeUserCode(c)).toBe(c);
    }
  });

  it("normalizes user input and rejects impossible codes", () => {
    expect(normalizeUserCode("wdjb-mjht")).toBe("WDJB-MJHT");
    expect(normalizeUserCode(" WDJB MJHT ")).toBe("WDJB-MJHT");
    expect(normalizeUserCode("wdjbmjht")).toBe("WDJB-MJHT");
    expect(normalizeUserCode("WDJB-MJH")).toBeNull();
    expect(normalizeUserCode("AEIO-UAEI")).toBeNull(); // vowels never appear
  });
});

describe("device flow", () => {
  it("start → pending → approve → approved (key minted once) → consumed", async () => {
    const s = await t.services.device.start({ client: "cli/0.3.1", redactor: "redact@1.0.0" });
    expect(s.verificationUri).toBe("https://traces.test/cli/device");
    expect(s.verificationUriComplete).toBe(
      `https://traces.test/cli/device?code=${encodeURIComponent(s.userCode)}`,
    );
    expect(s.interval).toBe(DEVICE_FLOW.intervalSec);
    expect(s.expiresIn).toBe(DEVICE_FLOW.ttlSec);
    // only the hash is stored
    const stored = await row(s.userCode);
    expect(stored.deviceCodeHash).not.toContain(s.deviceCode);
    expect(JSON.stringify(stored)).not.toContain(s.deviceCode);

    expect(await t.services.device.poll(s.deviceCode)).toEqual({ status: "pending" });

    const view = await t.services.device.lookup(s.userCode.toLowerCase(), as(jmarlow));
    expect(view).toMatchObject({ status: "pending", expired: false });
    expect(view?.clientInfo.client).toBe("cli/0.3.1");

    await t.services.device.approve(s.userCode, as(jmarlow));
    t.clock.advance(DEVICE_FLOW.intervalSec * 1000);
    const approved = await t.services.device.poll(s.deviceCode);
    expect(approved).toEqual({ status: "approved", apiKey: "sk_test_secret_1" });
    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint.mock.calls[0]![0].user.clerkUserId).toBe("clerk_jmarlow");
    expect(mint.mock.calls[0]![0].name).toBe(`traces CLI (${s.userCode})`);

    const after = await row(s.userCode);
    expect(after.status).toBe("consumed");
    expect(after.apiKeyId).toBe("ak_1");
    expect(JSON.stringify(after)).not.toContain("sk_test_secret_1");

    // returned exactly once
    t.clock.advance(DEVICE_FLOW.intervalSec * 1000);
    expect(await t.services.device.poll(s.deviceCode)).toEqual({ status: "expired" });
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it("gives each sign-in's key a distinct name (Clerk rejects duplicate names per user)", async () => {
    const signIn = async () => {
      const s = await t.services.device.start({ client: "traces-code/0.1.0" });
      await t.services.device.approve(s.userCode, as(jmarlow));
      t.clock.advance(DEVICE_FLOW.intervalSec * 1000);
      expect((await t.services.device.poll(s.deviceCode)).status).toBe("approved");
      return s.userCode;
    };
    const first = await signIn();
    const second = await signIn();
    expect(mint.mock.calls.map((c) => c[0].name)).toEqual([
      `Traces Code (${first})`,
      `Traces Code (${second})`,
    ]);
    expect(first).not.toBe(second);
  });

  it("answers slow_down to early polls and grows the interval", async () => {
    const s = await t.services.device.start();
    expect((await t.services.device.poll(s.deviceCode)).status).toBe("pending");
    t.clock.advance(1000);
    expect((await t.services.device.poll(s.deviceCode)).status).toBe("slow_down");
    expect((await row(s.userCode)).intervalSec).toBe(DEVICE_FLOW.intervalSec + 5);
    t.clock.advance(DEVICE_FLOW.intervalSec * 1000); // still shorter than the new interval
    expect((await t.services.device.poll(s.deviceCode)).status).toBe("slow_down");
    t.clock.advance(20_000);
    expect((await t.services.device.poll(s.deviceCode)).status).toBe("pending");
  });

  it("deny → denied; decisions are final", async () => {
    const s = await t.services.device.start();
    await t.services.device.deny(s.userCode, as(jmarlow));
    expect(await t.services.device.poll(s.deviceCode)).toEqual({ status: "denied" });
    await expect(t.services.device.approve(s.userCode, as(jmarlow))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(mint).not.toHaveBeenCalled();
  });

  it("expires after the TTL (approve and poll both see it)", async () => {
    const s = await t.services.device.start();
    t.clock.advance(DEVICE_FLOW.ttlSec * 1000 + 1);
    expect((await t.services.device.lookup(s.userCode, as(jmarlow)))?.expired).toBe(true);
    await expect(t.services.device.approve(s.userCode, as(jmarlow))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await t.services.device.poll(s.deviceCode)).toEqual({ status: "expired" });
  });

  it("rejects unknown codes and anonymous approvals", async () => {
    await expect(t.services.device.poll("nope")).rejects.toMatchObject({ code: "bad_request" });
    const s = await t.services.device.start();
    await expect(t.services.device.approve(s.userCode, null)).rejects.toMatchObject({
      code: "unauthorized",
    });
    await expect(t.services.device.approve("BCDF-GHJK", as(jmarlow))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(t.services.device.approve("bad", as(jmarlow))).rejects.toMatchObject({
      code: "bad_request",
    });
    expect(await t.services.device.lookup("BCDF-GHJK", as(jmarlow))).toBeNull();
  });

  it("restores the approval when minting fails so the CLI can retry", async () => {
    const s = await t.services.device.start();
    await t.services.device.approve(s.userCode, as(jmarlow));
    mint.mockRejectedValueOnce(new Error("clerk down"));
    await expect(t.services.device.poll(s.deviceCode)).rejects.toThrow("clerk down");
    expect((await row(s.userCode)).status).toBe("approved");
    t.clock.advance(DEVICE_FLOW.intervalSec * 1000);
    expect((await t.services.device.poll(s.deviceCode)).status).toBe("approved");
  });

  it("does not mint for a user banned after approving", async () => {
    const s = await t.services.device.start();
    await t.services.device.approve(s.userCode, as(jmarlow));
    await t.db
      .update(schema.users)
      .set({ bannedAt: t.clock.now() })
      .where(eq(schema.users.id, jmarlow.id));
    expect(await t.services.device.poll(s.deviceCode)).toEqual({ status: "denied" });
    expect(mint).not.toHaveBeenCalled();
  });

  it("banned users cannot approve", async () => {
    const s = await t.services.device.start();
    await t.db
      .update(schema.users)
      .set({ bannedAt: t.clock.now() })
      .where(eq(schema.users.id, jmarlow.id));
    await expect(t.services.device.approve(s.userCode, as(jmarlow))).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("cleanup purges requests past the retention window", async () => {
    await t.services.device.start();
    await t.services.device.start();
    t.clock.advanceHours(DEVICE_FLOW.retainHours + 1);
    const report = await t.services.cleanup.run();
    expect(report.deviceRequests).toBe(2);
    expect(await t.services.device.countPending()).toBe(0);
  });

  it("fails cleanly when no minting function is configured", async () => {
    const t2 = await createTestContext();
    try {
      const u = await createUser(t2, "solo");
      const s = await t2.services.device.start();
      await t2.services.device.approve(s.userCode, as(u));
      await expect(t2.services.device.poll(s.deviceCode)).rejects.toThrow(/not configured/);
      expect(
        (
          await t2.db
            .select()
            .from(schema.cliDeviceRequests)
            .where(eq(schema.cliDeviceRequests.userCode, s.userCode))
        )[0]!.status,
      ).toBe("approved");
    } finally {
      await t2.close();
    }
  });
});

describe("site stats", () => {
  it("counts only published traces", async () => {
    const { uploadTrace, makeTrace } = await import("../src/testing.js");
    expect(await t.services.stats.siteStats()).toEqual({
      publishedTraces: 0,
      contributors: 0,
      totalTokens: 0,
      toolCalls: 0,
    });
    await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    await uploadTrace(t, jmarlow.id, makeTrace({ toolCalls: 3 }));
    const s = await t.services.stats.siteStats();
    expect(s.publishedTraces).toBe(1);
    expect(s.contributors).toBe(1);
    expect(s.toolCalls).toBe(1);
    expect(s.totalTokens).toBeGreaterThan(0);
  });
});
