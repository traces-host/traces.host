import type { MintApiKey } from "@traces-host/core-server";
import type { TestContext } from "@traces-host/core-server/testing";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@clerk/nextjs/server", () => import("../mocks/clerk-server"));
vi.mock("@clerk/nextjs/webhooks", () => import("../mocks/clerk-webhooks"));

import { POST as poll } from "@/app/api/v1/cli/device/poll/route";
import { POST as start } from "@/app/api/v1/cli/device/start/route";
import { POST as webhook } from "@/app/api/webhooks/clerk/route";
import { decideDeviceAction } from "@/app/cli/device/actions";
import { GET as jsonSchema } from "@/app/schema/v1.json/route";
import { clerkMintApiKey } from "@/server/context";
import { BASE, call, createUser, setup, teardown, userAndSignIn } from "../helpers";
import { apiKeys, resetClerk, signInAs } from "../mocks/clerk-server";
import { verifyWebhook } from "../mocks/clerk-webhooks";

let t: TestContext;
const minted: { userId: string; name: string }[] = [];
const fakeMint: MintApiKey = async ({ user, name }) => {
  minted.push({ userId: user.id, name });
  return { id: `ak_${minted.length}`, secret: `sk_device_${minted.length}` };
};

beforeEach(async () => {
  resetClerk();
  minted.length = 0;
  t = await setup({ mintApiKey: fakeMint });
});
afterEach(async () => {
  await teardown(t);
});

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

async function startFlow() {
  const r = await call(start, "/api/v1/cli/device/start", {
    method: "POST",
    headers: { "x-traces-client": "cli/0.2.0 redact/0.1.0", "user-agent": "traces-cli test" },
  });
  expect(r.status).toBe(201);
  return r.body as {
    deviceCode: string;
    userCode: string;
    verificationUriComplete: string;
    interval: number;
  };
}

const pollOnce = (deviceCode: string) =>
  call(poll, "/api/v1/cli/device/poll", { method: "POST", body: { deviceCode } });

describe("fallback device flow", () => {
  it("mints API keys that expire after DEVICE_API_KEY_TTL_DAYS (90 by default)", async () => {
    const user = await createUser(t, "octocat");
    const saved = process.env.DEVICE_API_KEY_TTL_DAYS;
    try {
      delete process.env.DEVICE_API_KEY_TTL_DAYS;
      await clerkMintApiKey({ user, name: "traces CLI (ABCD-EFGH)", description: "test" });
      process.env.DEVICE_API_KEY_TTL_DAYS = "30";
      await clerkMintApiKey({ user, name: "traces CLI (ABCD-EFGH)", description: "test" });
      process.env.DEVICE_API_KEY_TTL_DAYS = "0";
      await expect(
        clerkMintApiKey({ user, name: "traces CLI (ABCD-EFGH)", description: "test" }),
      ).rejects.toThrow(/DEVICE_API_KEY_TTL_DAYS/);
    } finally {
      if (saved === undefined) delete process.env.DEVICE_API_KEY_TTL_DAYS;
      else process.env.DEVICE_API_KEY_TTL_DAYS = saved;
    }
    expect(apiKeys.create.mock.calls.map(([p]) => p)).toEqual([
      expect.objectContaining({ subject: user.clerkUserId, secondsUntilExpiration: 90 * 86_400 }),
      expect.objectContaining({ subject: user.clerkUserId, secondsUntilExpiration: 30 * 86_400 }),
    ]);
  });

  it("runs end to end: start → pending → slow_down → approve → API key once → expired", async () => {
    const flow = await startFlow();
    expect(flow.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(flow.verificationUriComplete).toBe(
      `https://traces.test/cli/device?code=${flow.userCode}`,
    );

    expect((await pollOnce(flow.deviceCode)).body).toEqual({ status: "pending" });
    // Polling again immediately is too fast.
    expect((await pollOnce(flow.deviceCode)).body).toEqual({ status: "slow_down" });

    await userAndSignIn(t, "octocat");
    const decided = await decideDeviceAction(
      { status: "idle" },
      form({ userCode: flow.userCode.toLowerCase(), decision: "approve" }),
    );
    expect(decided).toEqual({ status: "ok", message: "approved", data: undefined });

    t.clock.advance(60_000);
    const approved = await pollOnce(flow.deviceCode);
    expect(approved.body).toEqual({ status: "approved", apiKey: "sk_device_1" });
    expect(minted).toHaveLength(1);
    expect(minted[0]?.name).toBe(`traces CLI (${flow.userCode})`);

    t.clock.advance(60_000);
    expect((await pollOnce(flow.deviceCode)).body).toEqual({ status: "expired" });
    expect(minted).toHaveLength(1);
  });

  it("reports denial", async () => {
    const flow = await startFlow();
    await userAndSignIn(t, "octocat");
    const r = await decideDeviceAction(
      { status: "idle" },
      form({ userCode: flow.userCode, decision: "deny" }),
    );
    expect(r).toMatchObject({ status: "ok", message: "denied" });
    t.clock.advance(10_000);
    expect((await pollOnce(flow.deviceCode)).body).toEqual({ status: "denied" });
    expect(minted).toHaveLength(0);
  });

  it("expires unapproved codes and rejects decisions on them", async () => {
    const flow = await startFlow();
    t.clock.advance(16 * 60_000);
    expect((await pollOnce(flow.deviceCode)).body).toEqual({ status: "expired" });
    await userAndSignIn(t, "octocat");
    const r = await decideDeviceAction(
      { status: "idle" },
      form({ userCode: flow.userCode, decision: "approve" }),
    );
    expect(r.status).toBe("error");
  });

  it("requires a signed-in browser session to approve", async () => {
    const flow = await startFlow();
    await createUser(t, "octocat");
    signInAs("clerk_octocat", "api_key");
    const r = await decideDeviceAction(
      { status: "idle" },
      form({ userCode: flow.userCode, decision: "approve" }),
    );
    expect(r.status).toBe("error");
    signInAs(null);
    expect(
      (
        await decideDeviceAction(
          { status: "idle" },
          form({ userCode: flow.userCode, decision: "approve" }),
        )
      ).status,
    ).toBe("error");
  });

  it("rejects unknown device codes", async () => {
    expect((await pollOnce("nope")).status).toBe(400);
    expect((await call(poll, "/api/v1/cli/device/poll", { method: "POST", body: {} })).status).toBe(
      400,
    );
  });

  it("rate limits device starts per IP", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await call(start, "/api/v1/cli/device/start", {
        method: "POST",
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("Clerk webhook", () => {
  const webhookRequest = () =>
    new Request(`${BASE}/api/webhooks/clerk`, {
      method: "POST",
      body: "{}",
    }) as unknown as NextRequest;

  it("rejects bad signatures with 400", async () => {
    verifyWebhook.mockRejectedValueOnce(new Error("bad signature"));
    const res = await webhook(webhookRequest());
    expect(res.status).toBe(400);
  });

  it("syncs user.created / user.deleted", async () => {
    verifyWebhook.mockResolvedValueOnce({
      type: "user.created",
      data: {
        id: "clerk_hooked",
        username: "hooked",
        first_name: "Hook",
        image_url: "https://img.test/h.png",
        external_accounts: [
          { provider: "oauth_github", provider_user_id: "777", username: "hooked" },
        ],
        public_metadata: {},
      },
    });
    const created = await webhook(webhookRequest());
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ ok: true, action: "upserted" });
    expect((await t.services.users.getByClerkId("clerk_hooked"))?.username).toBe("hooked");

    verifyWebhook.mockResolvedValueOnce({
      type: "user.deleted",
      data: { id: "clerk_hooked", deleted: true },
    });
    const deleted = await webhook(webhookRequest());
    expect(deleted.status).toBe(200);
    expect(await t.services.users.getByClerkId("clerk_hooked")).toBeNull();
  });

  it("ignores unrelated events", async () => {
    verifyWebhook.mockResolvedValueOnce({ type: "session.created", data: { id: "sess_1" } });
    const res = await webhook(webhookRequest());
    expect(await res.json()).toEqual({ ok: true, action: "ignored" });
  });
});

describe("GET /schema/v1.json", () => {
  it("serves the trace JSON Schema", async () => {
    const res = await jsonSchema();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.stringify(body)).toContain("traces.host/v1");
  });
});
