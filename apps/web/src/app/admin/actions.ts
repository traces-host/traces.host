"use server";

import { badRequest, notFound, type RemovalReason } from "@traces-host/core-server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { type ActionState, limitByUser, runAction } from "@/server/actions";
import { requireAdminUser } from "@/server/auth";
import { getServices } from "@/server/context";

const REMOVAL_REASONS = [
  "spam",
  "malicious",
  "pii",
  "copyright",
  "other",
] as const satisfies readonly RemovalReason[];

const AdminForm = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("restore"),
    traceId: z.string().min(1),
    note: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("remove"),
    traceId: z.string().min(1),
    reason: z.enum(REMOVAL_REASONS),
    note: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("legalHold"),
    traceId: z.string().min(1),
    hold: z.enum(["on", "off"]),
    note: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("quarantine"),
    traceId: z.string().min(1),
    note: z.string().min(1).max(500),
  }),
  z.object({
    op: z.literal("resolve"),
    /** One report id, or several separated by commas (every pending report on a trace). */
    reportIds: z
      .string()
      .min(1)
      .transform((s) => [...new Set(s.split(",").map((x) => x.trim()))].filter(Boolean))
      .pipe(z.array(z.string().min(1)).min(1).max(100)),
    resolution: z.enum(["actioned", "dismissed"]),
    note: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("ban"),
    username: z.string().min(1).max(100),
    note: z.string().min(1).max(500),
  }),
  z.object({ op: z.literal("unban"), username: z.string().min(1).max(100) }),
  z.object({
    op: z.literal("voidUserVotes"),
    username: z.string().min(1).max(100),
    note: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("voidTraceVotes"),
    traceId: z.string().min(1),
    note: z.string().max(500).optional(),
  }),
  z.object({ op: z.literal("recomputePricing") }),
  z.object({
    op: z.literal("hideCollection"),
    collectionId: z.string().min(1),
    note: z.string().min(1).max(500),
  }),
  z.object({ op: z.literal("unhideCollection"), collectionId: z.string().min(1) }),
]);

function formObject(form: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) {
    if (typeof v === "string" && v.trim() !== "" && !k.startsWith("$")) out[k] = v.trim();
  }
  return out;
}

/** Moderation actions for /admin (every one is audited by core-server). */
export async function adminAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  return runAction(async () => {
    const { user, viewer } = await requireAdminUser();
    const parsed = AdminForm.safeParse(formObject(form));
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid input");
    await limitByUser(user.id, "moderation");
    const services = await getServices();
    const m = services.moderation;
    const input = parsed.data;
    const userByName = async (username: string) => {
      const u = await services.users.getByUsername(username.replace(/^@/, ""));
      if (!u) throw notFound("User");
      return u;
    };
    let message: string;
    switch (input.op) {
      case "restore":
        await m.restore(input.traceId, viewer, input.note);
        message = "Trace restored.";
        break;
      case "remove":
        await m.remove(input.traceId, viewer, input.reason, input.note);
        message = "Trace removed.";
        break;
      case "legalHold":
        await m.setLegalHold(input.traceId, viewer, input.hold === "on", input.note);
        message = input.hold === "on" ? "Legal hold placed." : "Legal hold lifted.";
        revalidatePath(`/t/${input.traceId}`);
        break;
      case "quarantine":
        await m.quarantine(input.traceId, viewer, input.note);
        message = "Trace quarantined.";
        break;
      case "resolve": {
        for (const id of input.reportIds)
          await m.resolveReport(id, viewer, input.resolution, input.note);
        const n = input.reportIds.length;
        const what = n === 1 ? "Report" : `${n} reports`;
        message = `${what} ${input.resolution === "dismissed" ? "dismissed" : "marked actioned"}.`;
        break;
      }
      case "ban": {
        const u = await userByName(input.username);
        await m.ban(u.id, viewer, input.note);
        message = `Banned @${u.username}.`;
        break;
      }
      case "unban": {
        const u = await userByName(input.username);
        await m.unban(u.id, viewer);
        message = `Unbanned @${u.username}.`;
        break;
      }
      case "voidUserVotes": {
        const u = await userByName(input.username);
        const r = await m.voidVotes(viewer, { voterId: u.id }, input.note);
        message = `Voided @${u.username}'s votes (${r.traces} traces re-scored).`;
        break;
      }
      case "voidTraceVotes": {
        const r = await m.voidVotes(viewer, { traceId: input.traceId }, input.note);
        message = `Voided votes on the trace (${r.traces} re-scored).`;
        break;
      }
      case "hideCollection":
        await services.collections.setHidden(input.collectionId, viewer, true, input.note);
        message = "Collection hidden.";
        break;
      case "unhideCollection":
        await services.collections.setHidden(input.collectionId, viewer, false);
        message = "Collection visible again.";
        break;
      case "recomputePricing": {
        const r = await services.pricing.requestRecompute(viewer);
        message = r.jobId ? "Cost recompute queued." : "A cost recompute is already queued.";
        break;
      }
    }
    // Every admin tab (and the counts in the layout) can change after any action.
    revalidatePath("/admin", "layout");
    return { message };
  });
}
