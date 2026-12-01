import { AcceptTermsRequest } from "@traces-host/api-contract";
import { toMe } from "@traces-host/core-server";
import { effectiveRole, requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseBody, route } from "@/server/http";

/**
 * Records acceptance of the current Terms of Service, Disclaimer and Privacy notice (the CLI
 * calls this before publishing). 409 `terms_outdated` when `version` is not the current one.
 */
export const POST = route(async (req) => {
  const { user } = await requireUser(req);
  const body = await parseBody(req, AcceptTermsRequest);
  const services = await getServices();
  const updated = await services.users.acceptTos(user.id, body.version);
  const me = toMe(updated, services.users.canVote(updated));
  return json({ ...me, role: effectiveRole(updated) });
});
