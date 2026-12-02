"use server";

import { clerkClient } from "@clerk/nextjs/server";
import { badRequest } from "@traces-host/core-server";
import { revalidatePath } from "next/cache";
import { type ActionState, runAction } from "@/server/actions";
import { requireSessionUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { reportError } from "@/server/error-sink";

/** Records acceptance of the Terms and Disclaimer (and having read the Privacy notice). */
export async function acceptTosAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  return runAction(async () => {
    const { user } = await requireSessionUser();
    const services = await getServices();
    // The version the page showed; a stale page (Terms changed meanwhile) is refused.
    await services.users.acceptTos(user.id, String(form.get("version") ?? ""));
    revalidatePath("/", "layout");
    return { message: "Thanks — terms accepted." };
  });
}

/**
 * Deletes the account: first all local data (traces + blobs, collections, exports, votes), then
 * the Clerk user (which ends every session, OAuth grant and API key). The user must type their
 * username to confirm.
 */
export async function deleteAccountAction(
  _prev: ActionState,
  form: FormData,
): Promise<ActionState> {
  return runAction(async () => {
    // Banned users can delete their account too (the ban is remembered for their GitHub account).
    const { user, clerkUserId } = await requireSessionUser({ allowBanned: true });
    const confirm = String(form.get("confirm") ?? "").trim();
    if (confirm.toLowerCase() !== user.username.toLowerCase())
      throw badRequest(`Type your username (${user.username}) to confirm`);
    const services = await getServices();
    await services.users.deleteUser(user.id);
    try {
      const client = await clerkClient();
      await client.users.deleteUser(clerkUserId);
    } catch (err) {
      reportError(err, { label: "[account] Clerk user deletion failed after local deletion" });
      throw badRequest(
        "Your traces and collections were deleted, but the sign-in account could not be removed. Please try again.",
      );
    }
    return { message: "Account deleted." };
  });
}
