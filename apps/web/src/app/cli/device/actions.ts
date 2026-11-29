"use server";

import { badRequest } from "@traces-host/core-server";
import { type ActionState, limitByUser, runAction } from "@/server/actions";
import { requireSessionUser } from "@/server/auth";
import { getServices } from "@/server/context";

/** Approves or denies a pending CLI device request (fallback device flow, PLAN §9). */
export async function decideDeviceAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  return runAction(async () => {
    const { user, viewer } = await requireSessionUser();
    const userCode = String(form.get("userCode") ?? "");
    const decision = String(form.get("decision") ?? "");
    if (decision !== "approve" && decision !== "deny") throw badRequest("Unknown decision");
    await limitByUser(user.id, "deviceDecide");
    const services = await getServices();
    if (decision === "approve") {
      await services.device.approve(userCode, viewer);
      return { message: "approved" };
    }
    await services.device.deny(userCode, viewer);
    return { message: "denied" };
  });
}
