import { verifyWebhook } from "@clerk/nextjs/webhooks";
import type { NextRequest } from "next/server";
import { getServices } from "@/server/context";
import { errorResponse, json, requestContext } from "@/server/http";

/** Clerk → users sync (user.created / user.updated / user.deleted), Svix-signed. */
export async function POST(req: NextRequest): Promise<Response> {
  let evt: Awaited<ReturnType<typeof verifyWebhook>>;
  try {
    evt = await verifyWebhook(req, {
      signingSecret: process.env.CLERK_WEBHOOK_SIGNING_SECRET,
    });
  } catch {
    return json(
      { error: { code: "bad_request", message: "Invalid webhook signature" } },
      { status: 400 },
    );
  }
  if (!evt.type.startsWith("user.")) return json({ ok: true, action: "ignored" });
  try {
    const services = await getServices();
    const r = await services.users.upsertFromClerk(evt);
    return json({ ok: true, action: r.action });
  } catch (err) {
    // 5xx → Svix retries with backoff.
    return errorResponse(err, requestContext(req));
  }
}
