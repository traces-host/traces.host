import { toMe } from "@traces-host/core-server";
import { effectiveRole, requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, route } from "@/server/http";

export const GET = route(async (req) => {
  const { user } = await requireUser(req);
  const services = await getServices();
  const me = toMe(user, services.users.canVote(user));
  return json({ ...me, role: effectiveRole(user) });
});
