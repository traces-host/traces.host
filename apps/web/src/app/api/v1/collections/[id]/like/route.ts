import type { LikeResponse } from "@traces-host/api-contract";
import { RATE_LIMITS } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, limitByIp, route } from "@/server/http";

type P = { id: string };

async function setLike(req: Request, id: string, liked: boolean): Promise<Response> {
  const { viewer } = await requireUser(req);
  const services = await getServices();
  await limitByIp(services, req, "vote");
  await services.rateLimit.consumeOrThrow(`like:${viewer.userId}`, 1, RATE_LIMITS.collectionLike);
  const body: LikeResponse = await services.collections.setLike(id, viewer, liked);
  return json(body);
}

/** Like a collection (idempotent). You can't like your own. */
export const PUT = route<P>(async (req, { params }) => setLike(req, (await params).id, true));

/** Remove your like (idempotent). */
export const DELETE = route<P>(async (req, { params }) => setLike(req, (await params).id, false));
