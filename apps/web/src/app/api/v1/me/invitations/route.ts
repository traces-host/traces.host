import type { CollectionInvitationsResponse } from "@traces-host/api-contract";
import { toCollectionInvitation } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, route } from "@/server/http";

/** Your pending invitations to contribute to collections (docs/plans/BETA_READINESS_PLAN.md W4). */
export const GET = route(async (req) => {
  const { viewer } = await requireUser(req);
  const services = await getServices();
  const rows = await services.collections.listInvitations(viewer);
  const body: CollectionInvitationsResponse = { items: rows.map(toCollectionInvitation) };
  return json(body);
});
