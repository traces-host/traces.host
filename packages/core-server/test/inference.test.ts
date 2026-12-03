import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { schema } from "../src/index.js";
import {
  buildCatalog,
  costMicros,
  effectiveLimits,
  inferenceBlocker,
  isNewAccount,
  isPriced,
  normalizeBaseUrl,
  routeIsPriced,
  windowState,
} from "../src/services/inference.js";
import { createTestContext, createUser, type TestContext } from "../src/testing.js";
import { createSecretBox } from "../src/util/secret-box.js";

let t: TestContext;
let admin: { userId: string; role: "admin" };
let user: { id: string; username: string };

beforeEach(async () => {
  t = await createTestContext();
  const a = await createUser(t, "root", { admin: true });
  admin = { userId: a.id, role: "admin" };
  const u = await createUser(t, "alice");
  user = { id: u.id, username: u.username };
});
afterEach(() => t.close());

/** What enabling inference requires (G3): both default limits and at least one global cap. */
const ENABLEABLE = { defaultLimit5hUsd: 100, defaultLimitWeekUsd: 500, globalLimitDayUsd: 1000 };

describe("pure helpers", () => {
  it("computes cost in micro-USD from per-1M prices", () => {
    const p = { priceInput: 3, priceOutput: 15, priceCacheRead: 0.3, priceCacheWrite: 3.75 };
    expect(
      costMicros(
        { inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 10_000, cacheWriteTokens: 400 },
        p,
      ),
    ).toBe(3000 + 30_000 + 3000 + 1500);
    expect(
      costMicros({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, p),
    ).toBe(0);
  });

  it("prefers per-user overrides over defaults", () => {
    const s = { defaultLimit5hMicros: 5_000_000, defaultLimitWeekMicros: 20_000_000 };
    expect(effectiveLimits(s, null)).toEqual({ "5h": 5_000_000, week: 20_000_000 });
    expect(effectiveLimits(s, { limit5hMicros: 1, limitWeekMicros: null })).toEqual({
      "5h": 1,
      week: 20_000_000,
    });
  });

  it("applies new-account limits under the override", () => {
    const s = {
      defaultLimit5hMicros: 5_000_000,
      defaultLimitWeekMicros: 20_000_000,
      newAccountLimit5hMicros: 1_000_000,
      newAccountLimitWeekMicros: null,
    };
    expect(effectiveLimits(s, null, true)).toEqual({ "5h": 1_000_000, week: 20_000_000 });
    expect(effectiveLimits(s, null, false)).toEqual({ "5h": 5_000_000, week: 20_000_000 });
    expect(effectiveLimits(s, { limit5hMicros: 7, limitWeekMicros: null }, true)).toEqual({
      "5h": 7,
      week: 20_000_000,
    });
  });

  it("counts young and unknown GitHub accounts as new only when a threshold is set", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
    const on = { newAccountMinGithubAgeDays: 30 };
    expect(isNewAccount(on, null, now)).toBe(true);
    expect(isNewAccount(on, daysAgo(29), now)).toBe(true);
    expect(isNewAccount(on, daysAgo(30), now)).toBe(false);
    expect(isNewAccount({ newAccountMinGithubAgeDays: null }, null, now)).toBe(false);
  });

  it("treats elapsed windows as inactive", () => {
    const start = new Date("2026-11-30T00:00:00Z");
    expect(
      windowState("5h", { startedAt: start, spentMicros: 9 }, new Date("2026-11-30T04:59:59Z")),
    ).toEqual({ kind: "5h", spentMicros: 9, resetsAt: new Date("2026-11-30T05:00:00Z") });
    expect(
      windowState("5h", { startedAt: start, spentMicros: 9 }, new Date("2026-11-30T05:00:00Z")),
    ).toEqual({ kind: "5h", spentMicros: 0, resetsAt: null });
  });

  it("validates base URLs", () => {
    expect(normalizeBaseUrl("https://api.example.com/v1/")).toBe("https://api.example.com/v1");
    expect(normalizeBaseUrl("http://localhost:8080/v1")).toBe("http://localhost:8080/v1");
    expect(() => normalizeBaseUrl("http://api.example.com")).toThrow(/https/);
    expect(() => normalizeBaseUrl("https://user:pw@api.example.com")).toThrow(/credentials/);
  });

  it("seals and opens secrets", () => {
    const box = createSecretBox(Buffer.alloc(32, 1));
    const sealed = box.seal("sk-test-123");
    expect(sealed).toMatch(/^sb1:/);
    expect(sealed).not.toContain("sk-test");
    expect(box.open(sealed)).toBe("sk-test-123");
    expect(() => createSecretBox(Buffer.alloc(32, 2)).open(sealed)).toThrow();
  });
});

describe("admin service", () => {
  async function setupModel() {
    const a = t.services.inferenceAdmin;
    const provider = await a.createProvider(admin, {
      name: "Anthropic",
      format: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
    });
    const key = await a.addProviderKey(admin, provider.id, {
      label: "main",
      apiKey: "sk-ant-abcdef1234",
    });
    await a.createModel(admin, {
      id: "claude-x",
      name: "Claude X",
      enabled: true,
      isDefault: true,
      priceInput: 3,
      priceOutput: 15,
      priceCacheRead: 0.3,
      priceCacheWrite: 3.75,
    });
    await a.upsertRoute(admin, {
      modelId: "claude-x",
      providerId: provider.id,
      upstreamModel: "claude-x-2026",
    });
    return { provider, key };
  }

  it("requires admin", async () => {
    await expect(
      t.services.inferenceAdmin.getSettings({ userId: user.id, role: "user" }),
    ).rejects.toThrow(/Admin only/);
  });

  it("stores keys sealed, shows last4 only, and audits", async () => {
    const { provider, key } = await setupModel();
    expect(key.last4).toBe("1234");
    const [row] = await t.db
      .select()
      .from(schema.inferenceProviderKeys)
      .where(eq(schema.inferenceProviderKeys.id, key.id));
    expect(row!.secret).not.toContain("sk-ant");
    expect(t.services.inference.openKey(row!.secret)).toBe("sk-ant-abcdef1234");
    const listed = await t.services.inferenceAdmin.listProviders(admin);
    expect(JSON.stringify(listed)).not.toContain("sk-ant");
    expect(listed[0]!.keys[0]!.last4).toBe("1234");
    expect(listed[0]!.routeCount).toBe(1);
    const audit = await t.db.select().from(schema.auditLog);
    expect(audit.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        "inference.provider.create",
        "inference.key.add",
        "inference.model.create",
        "inference.route.upsert",
      ]),
    );
    expect(JSON.stringify(audit)).not.toContain("sk-ant");
    expect(provider.headers).toEqual({});
  });

  it("rejects secret-bearing headers", async () => {
    await expect(
      t.services.inferenceAdmin.createProvider(admin, {
        name: "X",
        format: "openai",
        baseUrl: "https://api.x.ai/v1",
        headers: { Authorization: "Bearer nope" },
      }),
    ).rejects.toThrow(/managed by the gateway/);
  });

  it("keeps a single default model", async () => {
    await setupModel();
    await t.services.inferenceAdmin.createModel(admin, {
      id: "other",
      name: "Other",
      isDefault: true,
      enabled: true,
      priceInput: 1,
      priceOutput: 2,
      priceCacheRead: 0.1,
    });
    const models = await t.services.inferenceAdmin.listModels(admin);
    expect(models.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["other"]);
  });

  it("builds a catalog of enabled, routed models", async () => {
    const { provider } = await setupModel();
    await t.services.inferenceAdmin.createModel(admin, {
      id: "unrouted",
      name: "Unrouted",
      enabled: true,
      priceInput: 1,
      priceOutput: 2,
      priceCacheRead: 0.1,
    });
    await t.services.inferenceAdmin.updateSettings(admin, { enabled: true, ...ENABLEABLE });
    let catalog = buildCatalog(await t.services.inference.loadSnapshot());
    expect(catalog.enabled).toBe(true);
    expect(catalog.models.map((m) => m.id)).toEqual(["claude-x"]);
    expect(catalog.defaultModel).toBe("claude-x");
    expect(catalog.models[0]!.cost).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
    await t.services.inferenceAdmin.updateProvider(admin, provider.id, { enabled: false });
    catalog = buildCatalog(await t.services.inference.loadSnapshot());
    expect(catalog.models).toEqual([]);
  });

  it("refuses to enable a model or a route without input, output and cache prices (G16)", async () => {
    const { provider } = await setupModel();
    const a = t.services.inferenceAdmin;
    await expect(
      a.createModel(admin, { id: "free", name: "Free", enabled: true, priceInput: 1 }),
    ).rejects.toThrow(/non-zero input, output and cache read price/);
    // Free cache reads would let a long cached prompt past every cap.
    await expect(
      a.createModel(admin, {
        id: "free",
        name: "Free",
        enabled: true,
        priceInput: 1,
        priceOutput: 2,
      }),
    ).rejects.toThrow(/non-zero input, output and cache read price/);
    // Disabled and unpriced is fine (set it up first, price it, then enable it).
    await a.createModel(admin, { id: "free", name: "Free" });
    await expect(a.updateModel(admin, "free", { enabled: true })).rejects.toThrow(
      /non-zero input, output and cache read price/,
    );
    await expect(
      a.upsertRoute(admin, { modelId: "free", providerId: provider.id, upstreamModel: "f" }),
    ).rejects.toThrow(/prices before enabling a route/);
    await a.upsertRoute(admin, {
      modelId: "free",
      providerId: provider.id,
      upstreamModel: "f",
      enabled: false,
    });
    // An enabled model's price can't drop to 0 either.
    await expect(a.updateModel(admin, "claude-x", { priceOutput: 0 })).rejects.toThrow(
      /non-zero input, output and cache read price/,
    );
    await expect(a.updateModel(admin, "claude-x", { priceCacheRead: 0 })).rejects.toThrow(
      /non-zero input, output and cache read price/,
    );
    await a.updateModel(admin, "free", {
      enabled: true,
      priceInput: 1,
      priceOutput: 2,
      priceCacheRead: 0.1,
    });
    // The provider is Anthropic-format, which writes the prompt cache: that needs a price too.
    expect(provider.format).toBe("anthropic");
    await expect(
      a.upsertRoute(admin, { modelId: "free", providerId: provider.id, upstreamModel: "f" }),
    ).rejects.toThrow(/cache write price before enabling a route to an Anthropic-format/);
    await a.updateModel(admin, "free", { priceCacheWrite: 1.25 });
    await a.upsertRoute(admin, { modelId: "free", providerId: provider.id, upstreamModel: "f" });
    await expect(a.updateModel(admin, "missing", { enabled: true })).rejects.toThrow(/Model/);
  });

  it("leaves a zero-priced model out of the catalog even if a row says enabled (G16)", async () => {
    await setupModel();
    await t.services.inferenceAdmin.updateSettings(admin, { enabled: true, ...ENABLEABLE });
    // A row written before the check existed.
    await t.db
      .update(schema.inferenceModels)
      .set({ priceInput: 0 })
      .where(eq(schema.inferenceModels.id, "claude-x"));
    const catalog = buildCatalog(await t.services.inference.loadSnapshot());
    expect(catalog.models).toEqual([]);
    expect(catalog.defaultModel).toBeNull();
    expect(isPriced({ priceInput: 1, priceOutput: 0, priceCacheRead: 1 })).toBe(false);
    expect(isPriced({ priceInput: 1, priceOutput: 1, priceCacheRead: 0 })).toBe(false);
    expect(isPriced({ priceInput: 0.01, priceOutput: 0.02, priceCacheRead: 0.001 })).toBe(true);
    expect(routeIsPriced({ priceCacheWrite: 0 }, { format: "anthropic" })).toBe(false);
    expect(routeIsPriced({ priceCacheWrite: 0 }, { format: "openai" })).toBe(true);
    expect(routeIsPriced({ priceCacheWrite: 1 }, { format: "anthropic" })).toBe(true);
  });

  it("leaves a model out of the catalog when its only routes lack a cache write price (G16)", async () => {
    await setupModel();
    await t.services.inferenceAdmin.updateSettings(admin, { enabled: true, ...ENABLEABLE });
    // A row written before the check existed; the route is Anthropic-format.
    await t.db
      .update(schema.inferenceModels)
      .set({ priceCacheWrite: 0 })
      .where(eq(schema.inferenceModels.id, "claude-x"));
    const catalog = buildCatalog(await t.services.inference.loadSnapshot());
    expect(catalog.models).toEqual([]);
  });

  it("sets per-user limits by username", async () => {
    await t.services.inferenceAdmin.updateSettings(admin, {
      defaultLimit5hUsd: 5,
      defaultLimitWeekUsd: 25,
    });
    await t.services.inferenceAdmin.setUserLimits(admin, "@Alice", {
      limit5hUsd: 10,
      limitWeekUsd: null,
      blocked: false,
    });
    const st = await t.services.inference.userState(user.id);
    expect(st!.limits).toEqual({ "5h": 10_000_000, week: 25_000_000 });
    await t.services.inferenceAdmin.clearUserLimits(admin, user.id);
    expect((await t.services.inference.userState(user.id))!.limits["5h"]).toBe(5_000_000);
    await expect(
      t.services.inferenceAdmin.setUserLimits(admin, "nobody", {
        limit5hUsd: 1,
        limitWeekUsd: 1,
        blocked: false,
      }),
    ).rejects.toThrow(/not found/);
  });

  it("summarizes usage", async () => {
    const { provider, key } = await setupModel();
    await t.services.inference.recordUsage({
      userId: user.id,
      modelId: "claude-x",
      providerId: provider.id,
      keyId: key.id,
      sessionKey: "s",
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 1050,
      status: "ok",
      httpStatus: 200,
      durationMs: 1200,
      startedAt: t.clock.now(),
    });
    await t.services.inference.recordUsage({
      userId: user.id,
      modelId: "claude-x",
      providerId: provider.id,
      keyId: key.id,
      sessionKey: "s",
      inputTokens: 40,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 270,
      estimated: true,
      reported: { inputTokens: 0, outputTokens: 2 },
      status: "aborted",
      httpStatus: 200,
      durationMs: 300,
      startedAt: t.clock.now(),
    });
    const s = await t.services.inferenceAdmin.usageSummary(admin, { hours: 24 });
    expect(s.totals.requests).toBe(2);
    expect(s.totals.costMicros).toBe(1320);
    expect(s.totals.estimated).toBe(1);
    expect(s.byProvider).toEqual([
      expect.objectContaining({ providerId: provider.id, requests: 2, estimated: 1 }),
    ]);
    const rows = await t.db.select().from(schema.inferenceUsage);
    expect(rows.map((r) => r.estimated).sort()).toEqual([false, true]);
    // The session's earning totals grow by what the upstream reported, not the estimate.
    const [totals] = await t.db.select().from(schema.inferenceSessionTotals);
    expect(totals).toMatchObject({ inputTokens: 100, outputTokens: 52, requestCount: 2 });
    expect(s.byModel[0]!.modelId).toBe("claude-x");
    expect(s.topUsers[0]!.username).toBe("alice");
  });
});

describe("spend caps and new accounts (G3)", () => {
  it("refuses to enable inference without both default limits and a global cap", async () => {
    const a = t.services.inferenceAdmin;
    await expect(a.updateSettings(admin, { enabled: true })).rejects.toThrow(/default 5-hour/);
    await expect(
      a.updateSettings(admin, { enabled: true, defaultLimit5hUsd: 1, defaultLimitWeekUsd: 5 }),
    ).rejects.toThrow(/global spend cap/);
    expect((await a.getSettings(admin)).enabled).toBe(false);
    await a.updateSettings(admin, {
      enabled: true,
      defaultLimit5hUsd: 1,
      defaultLimitWeekUsd: 5,
      globalLimitHourUsd: 20,
    });
    // While enabled, a required value can't be cleared either.
    await expect(a.updateSettings(admin, { defaultLimitWeekUsd: null })).rejects.toThrow(
      /default 5-hour/,
    );
    await expect(a.updateSettings(admin, { globalLimitHourUsd: null })).rejects.toThrow(
      /global spend cap/,
    );
    await a.updateSettings(admin, { globalLimitDayUsd: 100, globalLimitHourUsd: null });
    // Switching off never needs them.
    await a.updateSettings(admin, { enabled: false, defaultLimit5hUsd: null });
  });

  it("says why settings can't serve inference (G17)", () => {
    const set = {
      enabled: true,
      defaultLimit5hMicros: 1,
      defaultLimitWeekMicros: 5,
      globalLimitHourMicros: null,
      globalLimitDayMicros: 10,
    };
    expect(inferenceBlocker(set)).toBeNull();
    expect(inferenceBlocker({ ...set, enabled: false })).toBe("disabled");
    expect(inferenceBlocker({ ...set, defaultLimitWeekMicros: null })).toBe(
      "missing_default_limits",
    );
    expect(inferenceBlocker({ ...set, globalLimitDayMicros: null })).toBe("missing_global_cap");
  });

  it("validates and stores the new settings, with today's defaults", async () => {
    const a = t.services.inferenceAdmin;
    const before = await t.services.inference.loadSettings();
    expect(before).toMatchObject({
      globalLimitHourMicros: null,
      globalLimitDayMicros: null,
      newAccountMinGithubAgeDays: null,
      newAccountLimit5hMicros: null,
      newAccountLimitWeekMicros: null,
      newAccountCreditEarnPercent: 100,
      anthropicBetaAllowlist: [...schema.DEFAULT_ANTHROPIC_BETA_ALLOWLIST],
    });
    const row = await a.updateSettings(admin, {
      globalLimitHourUsd: 12.5,
      globalLimitDayUsd: 100,
      newAccountMinGithubAgeDays: 30,
      newAccountLimit5hUsd: 0.5,
      newAccountLimitWeekUsd: 2,
      newAccountCreditEarnPercent: 25,
      anthropicBetaAllowlist: [
        " interleaved-thinking-2025-05-14 ",
        "interleaved-thinking-2025-05-14",
        "",
      ],
    });
    expect(row).toMatchObject({
      globalLimitHourMicros: 12_500_000,
      globalLimitDayMicros: 100_000_000,
      newAccountMinGithubAgeDays: 30,
      newAccountLimit5hMicros: 500_000,
      newAccountLimitWeekMicros: 2_000_000,
      newAccountCreditEarnPercent: 25,
      anthropicBetaAllowlist: ["interleaved-thinking-2025-05-14"],
    });
    await expect(a.updateSettings(admin, { globalLimitDayUsd: -1 })).rejects.toThrow(/between/);
    await expect(a.updateSettings(admin, { newAccountCreditEarnPercent: 101 })).rejects.toThrow(
      /between 0 and 100/,
    );
    await expect(a.updateSettings(admin, { newAccountMinGithubAgeDays: 1.5 })).rejects.toThrow(
      /integer/,
    );
    await expect(
      a.updateSettings(admin, { anthropicBetaAllowlist: ["Bad Value"] }),
    ).rejects.toThrow(/Invalid anthropic-beta/);
    // An empty allowlist is allowed: no beta values are forwarded at all.
    expect(
      (await a.updateSettings(admin, { anthropicBetaAllowlist: [] })).anthropicBetaAllowlist,
    ).toEqual([]);
  });

  it("gives new accounts their own limits; a per-user override still wins", async () => {
    const a = t.services.inferenceAdmin;
    await a.updateSettings(admin, {
      defaultLimit5hUsd: 5,
      defaultLimitWeekUsd: 25,
      newAccountMinGithubAgeDays: 30,
      newAccountLimit5hUsd: 1,
    });
    // GitHub age not known (yet): counts as new.
    await t.db
      .update(schema.users)
      .set({ githubCreatedAt: null })
      .where(eq(schema.users.id, user.id));
    let st = await t.services.inference.userState(user.id);
    expect(st).toMatchObject({ newAccount: true, limits: { "5h": 1_000_000, week: 25_000_000 } });
    await t.db
      .update(schema.users)
      .set({ githubCreatedAt: new Date(t.clock.now().getTime() - 31 * 86_400_000) })
      .where(eq(schema.users.id, user.id));
    st = await t.services.inference.userState(user.id);
    expect(st).toMatchObject({ newAccount: false, limits: { "5h": 5_000_000, week: 25_000_000 } });
    await t.db
      .update(schema.users)
      .set({ githubCreatedAt: new Date(t.clock.now().getTime() - 2 * 86_400_000) })
      .where(eq(schema.users.id, user.id));
    await a.setUserLimits(admin, "alice", { limit5hUsd: 9, limitWeekUsd: null, blocked: false });
    st = await t.services.inference.userState(user.id);
    expect(st!.limits).toEqual({ "5h": 9_000_000, week: 25_000_000 });
  });

  it("sums the last hour and day of spend for the global caps", async () => {
    const record = (cost: number) =>
      t.services.inference.recordUsage({
        userId: user.id,
        modelId: "m",
        providerId: null,
        keyId: null,
        sessionKey: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costMicros: cost,
        status: "ok",
        httpStatus: 200,
        durationMs: 1,
        startedAt: t.clock.now(),
      });
    await record(1000);
    t.clock.advanceHours(2);
    await record(30);
    t.clock.advance(59 * 60_000);
    await record(200);
    expect(await t.services.inference.globalSpend()).toEqual({ hourMicros: 230, dayMicros: 1230 });
    t.clock.advanceHours(23);
    expect(await t.services.inference.globalSpend()).toEqual({ hourMicros: 0, dayMicros: 230 });
  });
});

describe("runtime service", () => {
  const record = (cost: number, startedAt: Date) =>
    t.services.inference.recordUsage({
      userId: user.id,
      modelId: "m",
      providerId: null,
      keyId: null,
      sessionKey: null,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: cost,
      status: "ok",
      httpStatus: 200,
      durationMs: 10,
      startedAt,
    });

  it("records a request id once, however often the write is retried (G5)", async () => {
    await t.services.creditAdmin.grant(admin, user.id, { usd: 0.0003 });
    const write = (requestId: string) =>
      t.services.inference.recordUsage({
        userId: user.id,
        modelId: "m",
        providerId: null,
        keyId: null,
        sessionKey: "s".repeat(64),
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costMicros: 1000,
        status: "ok",
        httpStatus: 200,
        durationMs: 10,
        startedAt: t.clock.now(),
        requestId,
      });
    expect(await write("req-a")).toEqual({ creditMicros: 300, duplicate: false });
    expect(await write("req-a")).toEqual({ creditMicros: 300, duplicate: true });
    expect(await write("req-b")).toEqual({ creditMicros: 0, duplicate: false });
    const rows = await t.db.select().from(schema.inferenceUsage);
    expect(rows.map((r) => r.requestId).sort()).toEqual(["req-a", "req-b"]);
    const st = await t.services.inference.userState(user.id);
    // 1000 − 300 from credit, plus 1000: charged once per request.
    expect(st!.windows["5h"].spentMicros).toBe(1700);
    const [totals] = await t.db.select().from(schema.inferenceSessionTotals);
    expect(totals).toMatchObject({ requestCount: 2, inputTokens: 20, outputTokens: 10 });
    // Rows without an id (older gateways) are never deduplicated.
    await record(1, t.clock.now());
    await record(1, t.clock.now());
    expect(await t.db.select().from(schema.inferenceUsage)).toHaveLength(4);
  });

  it("opens windows on first spend, accumulates, and restarts after expiry", async () => {
    await record(0, t.clock.now());
    let st = await t.services.inference.userState(user.id);
    expect(st!.windows["5h"].resetsAt).toBeNull();

    const start = t.clock.now();
    await record(1000, start);
    t.clock.advanceHours(1);
    await record(500, t.clock.now());
    st = await t.services.inference.userState(user.id);
    expect(st!.windows["5h"]).toEqual({
      kind: "5h",
      spentMicros: 1500,
      resetsAt: new Date(start.getTime() + 5 * 3_600_000),
    });
    expect(st!.windows.week.spentMicros).toBe(1500);

    t.clock.advanceHours(4); // 5h after the first spend: the 5h window has elapsed
    st = await t.services.inference.userState(user.id);
    expect(st!.windows["5h"].spentMicros).toBe(0);
    const restart = t.clock.now();
    await record(200, restart);
    st = await t.services.inference.userState(user.id);
    expect(st!.windows["5h"]).toEqual({
      kind: "5h",
      spentMicros: 200,
      resetsAt: new Date(restart.getTime() + 5 * 3_600_000),
    });
    expect(st!.windows.week.spentMicros).toBe(1700);
  });

  it("reports usage in USD with resets", async () => {
    await t.services.inferenceAdmin.updateSettings(admin, {
      enabled: true,
      ...ENABLEABLE,
      defaultLimit5hUsd: 2,
    });
    await record(500_000, t.clock.now());
    const u = await t.services.inference.usageFor(user.id);
    expect(u).toEqual({
      enabled: true,
      blocked: false,
      windows: [
        {
          kind: "5h",
          limitUsd: 2,
          spentUsd: 0.5,
          resetsAt: new Date(t.clock.now().getTime() + 5 * 3_600_000).toISOString(),
        },
        {
          kind: "week",
          limitUsd: 500,
          spentUsd: 0.5,
          resetsAt: new Date(t.clock.now().getTime() + 7 * 86_400_000).toISOString(),
        },
      ],
      credit: { balanceUsd: 0, debtUsd: 0, nextExpiry: null },
    });
    const recent = await t.services.inference.recentUsageByModel(user.id);
    expect(recent).toEqual([
      expect.objectContaining({ modelId: "m", requests: 1, costMicros: 500_000, creditMicros: 0 }),
    ]);
  });

  it("advances round-robin cursors and pins affinity", async () => {
    const a = t.services.inferenceAdmin;
    const p = await a.createProvider(admin, {
      name: "P",
      format: "openai",
      baseUrl: "https://p.test/v1",
    });
    const k = await a.addProviderKey(admin, p.id, { apiKey: "key-aaaa-1111" });
    expect(await t.services.inference.nextRoundRobin(p.id)).toBe(0);
    expect(await t.services.inference.nextRoundRobin(p.id)).toBe(1);
    expect(await t.services.inference.getAffinity("s1", "m")).toBeNull();
    await t.services.inference.setAffinity({
      sessionKey: "s1",
      modelId: "m",
      userId: user.id,
      providerId: p.id,
      keyId: k.id,
    });
    expect((await t.services.inference.getAffinity("s1", "m"))!.keyId).toBe(k.id);
  });

  it("invalidates keys once and audits as the system", async () => {
    const a = t.services.inferenceAdmin;
    const p = await a.createProvider(admin, {
      name: "P",
      format: "openai",
      baseUrl: "https://p.test/v1",
    });
    const k = await a.addProviderKey(admin, p.id, { apiKey: "key-aaaa-1111" });
    await t.services.inference.markKeyInvalid(k.id, "401 invalid x-api-key");
    await t.services.inference.markKeyInvalid(k.id, "401 again");
    const snap = await t.services.inference.loadSnapshot();
    expect(snap.keys.get(p.id)![0]!.status).toBe("invalid");
    const audits = (await t.db.select().from(schema.auditLog)).filter(
      (r) => r.action === "inference.key.invalidated",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorId).toBeNull();
    await a.updateProviderKey(admin, k.id, { reactivate: true });
    expect((await t.services.inference.loadSnapshot()).keys.get(p.id)![0]!.status).toBe("active");
  });

  it("prunes old usage and idle affinity in cleanup", async () => {
    const a = t.services.inferenceAdmin;
    const p = await a.createProvider(admin, {
      name: "P",
      format: "openai",
      baseUrl: "https://p.test/v1",
    });
    const k = await a.addProviderKey(admin, p.id, { apiKey: "key-aaaa-1111" });
    await record(1, t.clock.now());
    await t.services.inference.setAffinity({
      sessionKey: "s1",
      modelId: "m",
      userId: user.id,
      providerId: p.id,
      keyId: k.id,
    });
    t.clock.advanceDays(8);
    let report = await t.services.cleanup.run();
    expect(report.inferenceAffinityRows).toBe(1);
    expect(report.inferenceUsageRows).toBe(0);
    t.clock.advanceDays(90);
    report = await t.services.cleanup.run();
    expect(report.inferenceUsageRows).toBe(1);
  });
});
