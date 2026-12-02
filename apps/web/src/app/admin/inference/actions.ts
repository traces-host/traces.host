"use server";

import { badRequest } from "@traces-host/core-server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { formatMicros } from "@/lib/format";
import { type ActionState, limitByUser, runAction } from "@/server/actions";
import { requireAdminUser } from "@/server/auth";
import { getServices } from "@/server/context";

/** Checkbox: present ("on") → true, absent → false (every form renders all of its checkboxes). */
const checkbox = z
  .string()
  .optional()
  .transform((v) => v === "on" || v === "true");

/** Optional USD amount: blank → null (unlimited, or "use the default" for user overrides). */
const optionalUsd = z
  .string()
  .optional()
  .transform((v, c) => {
    const s = (v ?? "").trim().replace(/^\$/, "").replace(/,/g, "");
    if (s === "") return null;
    if (!/^\d+(\.\d+)?$/.test(s)) {
      c.addIssue({ code: "custom", message: "Enter a USD amount like 5 or 12.50, or leave blank" });
      return z.NEVER;
    }
    return Number(s);
  });

/** Required USD amount (credit grants). */
const requiredUsd = (label: string) =>
  z.string({ message: `${label} is required` }).transform((v, c) => {
    const s = v.trim().replace(/^\$/, "").replace(/,/g, "");
    if (!/^\d+(\.\d+)?$/.test(s)) {
      c.addIssue({ code: "custom", message: `${label} must be a USD amount like 5 or 12.50` });
      return z.NEVER;
    }
    return Number(s);
  });

/** Optional whole number: blank → null. */
const optionalInt = (label: string) =>
  z
    .string()
    .optional()
    .transform((v, c) => {
      const s = (v ?? "").trim();
      if (s === "") return null;
      if (!/^\d+$/.test(s)) {
        c.addIssue({ code: "custom", message: `${label} must be a whole number, or blank` });
        return z.NEVER;
      }
      return Number(s);
    });

/** Whole number that may not be blank; an absent field leaves the setting unchanged. */
const presentInt = (label: string) =>
  z
    .string()
    .optional()
    .transform((v, c) => {
      if (v === undefined) return undefined;
      const s = v.trim();
      if (!/^\d+$/.test(s)) {
        c.addIssue({ code: "custom", message: `${label} must be a whole number` });
        return z.NEVER;
      }
      return Number(s);
    });

/**
 * One value per line (commas also split); blank → an empty list. An absent field leaves the
 * setting unchanged, so a form without it can't wipe the list.
 */
const lineList = z
  .string()
  .optional()
  .transform((v) =>
    v === undefined
      ? undefined
      : v
          .split(/[\r\n,]+/)
          .map((x) => x.trim())
          .filter(Boolean),
  );

const int = (label: string) =>
  z.coerce.number({ message: `${label} must be a number` }).int(`${label} must be a whole number`);
const price = (label: string) =>
  z.coerce.number({ message: `${label} must be a number` }).min(0, `${label} can't be negative`);

/** "Name: value" lines → header map (blank lines ignored). */
const headerLines = z
  .string()
  .optional()
  .transform((v, c) => {
    const out: Record<string, string> = {};
    for (const raw of (v ?? "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const i = line.indexOf(":");
      if (i <= 0) {
        c.addIssue({ code: "custom", message: `Header lines look like "Name: value" (${line})` });
        return z.NEVER;
      }
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  });

const id = z.string().min(1).max(200);

const modelFields = {
  name: z.string().min(1, "Name is required").max(80),
  description: z.string().max(500).optional(),
  enabled: checkbox,
  isDefault: checkbox,
  reasoning: checkbox,
  vision: checkbox,
  sortOrder: int("Sort order").optional(),
  contextWindow: int("Context window").optional(),
  maxOutputTokens: int("Max output tokens").optional(),
  priceInput: price("Input price").optional(),
  priceOutput: price("Output price").optional(),
  priceCacheRead: price("Cache read price").optional(),
  priceCacheWrite: price("Cache write price").optional(),
};

const providerFields = {
  name: z.string().min(1, "Name is required").max(80),
  format: z.enum(["anthropic", "openai"]),
  baseUrl: z.string().min(1, "Base URL is required").max(500),
  headers: headerLines,
  enabled: checkbox,
};

const InferenceForm = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("settings"),
    enabled: checkbox,
    defaultLimit5hUsd: optionalUsd,
    defaultLimitWeekUsd: optionalUsd,
    maxConcurrentRequests: int("Max concurrent requests"),
    globalLimitHourUsd: optionalUsd,
    globalLimitDayUsd: optionalUsd,
    newAccountMinGithubAgeDays: optionalInt("New-account age"),
    newAccountLimit5hUsd: optionalUsd,
    newAccountLimitWeekUsd: optionalUsd,
    newAccountCreditEarnPercent: presentInt("New-account credit share"),
    anthropicBetaAllowlist: lineList,
  }),
  z.object({ op: z.literal("createModel"), id: z.string().min(1).max(64), ...modelFields }),
  z.object({ op: z.literal("updateModel"), id, ...modelFields }),
  z.object({ op: z.literal("deleteModel"), id }),
  z.object({
    op: z.literal("upsertRoute"),
    modelId: id,
    providerId: id,
    upstreamModel: z.string().min(1, "Upstream model is required").max(200),
    priority: int("Priority").optional(),
    weight: int("Weight").optional(),
    enabled: checkbox,
  }),
  z.object({ op: z.literal("deleteRoute"), modelId: id, providerId: id }),
  z.object({ op: z.literal("createProvider"), ...providerFields }),
  z.object({ op: z.literal("updateProvider"), id, ...providerFields }),
  z.object({ op: z.literal("deleteProvider"), id }),
  z.object({
    op: z.literal("addKey"),
    providerId: id,
    label: z.string().max(80).optional(),
    apiKey: z.string().min(1, "API key is required").max(4096),
  }),
  z.object({ op: z.literal("setKeyEnabled"), keyId: id, enabled: z.enum(["true", "false"]) }),
  z.object({ op: z.literal("reactivateKey"), keyId: id }),
  z.object({ op: z.literal("deleteKey"), keyId: id }),
  z.object({
    op: z.literal("setLimits"),
    username: z.string().min(1, "Username is required").max(100),
    limit5hUsd: optionalUsd,
    limitWeekUsd: optionalUsd,
    blocked: checkbox,
    note: z.string().max(500).optional(),
  }),
  z.object({ op: z.literal("clearLimits"), userId: id, username: z.string().max(100).optional() }),
  z.object({ op: z.literal("resetWindows"), userId: id, username: z.string().max(100).optional() }),
  // Credit (docs/plans/AGENT_PLAN.md §9-§10).
  z.object({
    op: z.literal("creditSettings"),
    creditInputUsdPerMtok: optionalUsd,
    creditOutputUsdPerMtok: optionalUsd,
    creditMaxPerTraceUsd: optionalUsd,
    creditMaxPerWeekUsd: optionalUsd,
    creditMaxBalanceUsd: optionalUsd,
  }),
  z.object({
    op: z.literal("creditGrant"),
    userId: id,
    username: z.string().max(100).optional(),
    usd: requiredUsd("Amount"),
    expiresInDays: int("Expiry").optional(),
    note: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("creditRevoke"),
    userId: id,
    username: z.string().max(100).optional(),
    /** Omitted: every spendable lot. */
    lotId: id.optional(),
    note: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("creditClearDebt"),
    userId: id,
    username: z.string().max(100).optional(),
    note: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("creditFlagReview"),
    flagId: id,
    status: z.enum(["reviewed", "dismissed"]),
    note: z.string().max(500).optional(),
  }),
]);

/** Form entries as trimmed strings, blanks dropped (`$`-prefixed React internals skipped). */
function formObject(form: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) {
    if (typeof v !== "string" || k.startsWith("$")) continue;
    // Header lines keep their line breaks; everything else is trimmed.
    const value = k === "headers" ? v : v.trim();
    if (value.trim() !== "") out[k] = value;
  }
  return out;
}

/**
 * Admin → Inference mutations (providers, keys, models, routes, limits, credit and credit flags).
 * Every one is audited by core-server. API keys are sealed at rest and never sent back to the
 * browser.
 */
export async function inferenceAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  return runAction(async () => {
    const { user, viewer } = await requireAdminUser();
    const parsed = InferenceForm.safeParse(formObject(form));
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid input");
    await limitByUser(user.id, "inferenceAdmin");
    const services = await getServices();
    const svc = services.inferenceAdmin;
    const credit = services.creditAdmin;
    const input = parsed.data;
    const who = (username?: string) => (username ? ` for @${username}` : "");
    let message: string;
    switch (input.op) {
      case "settings":
        await svc.updateSettings(viewer, {
          enabled: input.enabled,
          defaultLimit5hUsd: input.defaultLimit5hUsd,
          defaultLimitWeekUsd: input.defaultLimitWeekUsd,
          maxConcurrentRequests: input.maxConcurrentRequests,
          globalLimitHourUsd: input.globalLimitHourUsd,
          globalLimitDayUsd: input.globalLimitDayUsd,
          newAccountMinGithubAgeDays: input.newAccountMinGithubAgeDays,
          newAccountLimit5hUsd: input.newAccountLimit5hUsd,
          newAccountLimitWeekUsd: input.newAccountLimitWeekUsd,
          newAccountCreditEarnPercent: input.newAccountCreditEarnPercent,
          anthropicBetaAllowlist: input.anthropicBetaAllowlist,
        });
        message = "Inference settings saved.";
        break;
      case "createModel": {
        const { op: _op, ...model } = input;
        await svc.createModel(viewer, { ...model, description: model.description ?? null });
        message = `Model ${input.id} created.`;
        break;
      }
      case "updateModel": {
        const { op: _op, id: modelId, ...patch } = input;
        await svc.updateModel(viewer, modelId, {
          ...patch,
          description: patch.description ?? null,
        });
        message = `Model ${modelId} saved.`;
        break;
      }
      case "deleteModel":
        await svc.deleteModel(viewer, input.id);
        message = `Model ${input.id} deleted.`;
        break;
      case "upsertRoute":
        await svc.upsertRoute(viewer, {
          modelId: input.modelId,
          providerId: input.providerId,
          upstreamModel: input.upstreamModel,
          priority: input.priority,
          weight: input.weight,
          enabled: input.enabled,
        });
        message = "Route saved.";
        break;
      case "deleteRoute":
        await svc.deleteRoute(viewer, input.modelId, input.providerId);
        message = "Route deleted.";
        break;
      case "createProvider": {
        const { op: _op, ...provider } = input;
        await svc.createProvider(viewer, provider);
        message = `Provider ${input.name} created.`;
        break;
      }
      case "updateProvider": {
        const { op: _op, id: providerId, ...patch } = input;
        await svc.updateProvider(viewer, providerId, patch);
        message = `Provider ${input.name} saved.`;
        break;
      }
      case "deleteProvider":
        await svc.deleteProvider(viewer, input.id);
        message = "Provider deleted.";
        break;
      case "addKey": {
        const key = await svc.addProviderKey(viewer, input.providerId, {
          label: input.label,
          apiKey: input.apiKey,
        });
        message = `Key …${key.last4} added.`;
        break;
      }
      case "setKeyEnabled":
        await svc.updateProviderKey(viewer, input.keyId, { enabled: input.enabled === "true" });
        message = input.enabled === "true" ? "Key enabled." : "Key disabled.";
        break;
      case "reactivateKey":
        await svc.updateProviderKey(viewer, input.keyId, { reactivate: true });
        message = "Key re-activated.";
        break;
      case "deleteKey":
        await svc.deleteProviderKey(viewer, input.keyId);
        message = "Key deleted.";
        break;
      case "setLimits":
        await svc.setUserLimits(viewer, input.username, {
          limit5hUsd: input.limit5hUsd,
          limitWeekUsd: input.limitWeekUsd,
          blocked: input.blocked,
          note: input.note ?? null,
        });
        message = `Limits saved for @${input.username.replace(/^@/, "")}.`;
        break;
      case "clearLimits":
        await svc.clearUserLimits(viewer, input.userId);
        message = input.username ? `Override cleared for @${input.username}.` : "Override cleared.";
        break;
      case "resetWindows":
        await svc.resetUserWindows(viewer, input.userId);
        message = input.username
          ? `Usage windows reset for @${input.username}.`
          : "Usage windows reset.";
        break;
      case "creditSettings":
        await svc.updateSettings(viewer, {
          creditInputUsdPerMtok: input.creditInputUsdPerMtok,
          creditOutputUsdPerMtok: input.creditOutputUsdPerMtok,
          creditMaxPerTraceUsd: input.creditMaxPerTraceUsd,
          creditMaxPerWeekUsd: input.creditMaxPerWeekUsd,
          creditMaxBalanceUsd: input.creditMaxBalanceUsd,
        });
        message = "Credit settings saved.";
        break;
      case "creditGrant": {
        const r = await credit.grant(viewer, input.userId, {
          usd: input.usd,
          expiresInDays: input.expiresInDays,
          note: input.note ?? null,
        });
        message = `Granted ${formatMicros(r.amountMicros)} of credit${who(input.username)}.`;
        break;
      }
      case "creditRevoke": {
        const r = await credit.revoke(viewer, input.userId, {
          lotId: input.lotId ?? null,
          note: input.note ?? null,
        });
        message = `Revoked ${formatMicros(r.amountMicros)} of credit${who(input.username)}.`;
        break;
      }
      case "creditClearDebt": {
        const r = await credit.clearDebt(viewer, input.userId, { note: input.note ?? null });
        message = `Cleared ${formatMicros(r.amountMicros)} of debt${who(input.username)}.`;
        break;
      }
      case "creditFlagReview":
        await credit.reviewFlag(viewer, input.flagId, {
          status: input.status,
          note: input.note ?? null,
        });
        message = input.status === "reviewed" ? "Flag marked reviewed." : "Flag dismissed.";
        // The open-flag count is shown in the admin tabs on every admin page.
        revalidatePath("/admin", "layout");
        break;
    }
    revalidatePath("/admin/inference");
    return { message };
  });
}
