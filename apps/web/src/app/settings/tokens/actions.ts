"use server";

import { clerkClient } from "@clerk/nextjs/server";
import { badRequest, conflict, notFound } from "@traces-host/core-server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { type ActionState, limitByUser, runAction } from "@/server/actions";
import { requireSessionUser } from "@/server/auth";

const EXPIRY_DAYS = { never: null, "30": 30, "90": 90, "365": 365 } as const;

const CreateKeyForm = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Give the token a name")
    .max(60, "Names are limited to 60 characters"),
  expires: z.enum(["never", "30", "90", "365"]).default("90"),
});

/** Creates a Clerk API key for the signed-in user; the secret is returned exactly once. */
export async function createApiKeyAction(
  _prev: ActionState<{ secret: string; name: string }>,
  form: FormData,
): Promise<ActionState<{ secret: string; name: string }>> {
  return runAction(async () => {
    const { user, clerkUserId } = await requireSessionUser();
    const parsed = CreateKeyForm.safeParse({
      name: form.get("name"),
      expires: form.get("expires") ?? undefined,
    });
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid input");
    await limitByUser(user.id, "apiKeyCreate");
    const days = EXPIRY_DAYS[parsed.data.expires];
    const client = await clerkClient();
    const key = await client.apiKeys
      .create({
        name: parsed.data.name,
        subject: clerkUserId,
        description: "Created on traces.host (settings)",
        createdBy: clerkUserId,
        secondsUntilExpiration: days === null ? null : days * 86_400,
      })
      .catch((err: unknown) => {
        // Clerk allows one active key per name and subject (409 token_creation_conflict).
        if ((err as { status?: unknown } | null)?.status === 409) {
          throw conflict(
            `You already have a token named “${parsed.data.name}”. Pick another name.`,
          );
        }
        throw err;
      });
    if (!key.secret) throw new Error("Clerk did not return the API key secret");
    revalidatePath("/settings/tokens");
    return { data: { secret: key.secret, name: key.name } };
  });
}

/** Revokes one of the user's API keys (ownership checked against the key's subject). */
export async function revokeApiKeyAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  return runAction(async () => {
    const { user, clerkUserId } = await requireSessionUser();
    const apiKeyId = z.string().min(1).max(200).safeParse(form.get("apiKeyId"));
    if (!apiKeyId.success) throw badRequest("Missing token id");
    await limitByUser(user.id, "apiKeyRevoke");
    const client = await clerkClient();
    const key = await client.apiKeys.get(apiKeyId.data).catch(() => null);
    if (!key || key.subject !== clerkUserId) throw notFound("Token");
    await client.apiKeys.revoke({
      apiKeyId: key.id,
      revocationReason: "Revoked by the user on traces.host",
    });
    revalidatePath("/settings/tokens");
    return { message: `Revoked “${key.name}”.` };
  });
}
