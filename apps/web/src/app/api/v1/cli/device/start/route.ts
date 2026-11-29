import { CLIENT_HEADER } from "@traces-host/api-contract";
import { parseClientHeader } from "@traces-host/core-server";
import { getServices } from "@/server/context";
import { json, limitByIp, route } from "@/server/http";

/** Fallback device flow (PLAN §9): anonymous, rate limited per IP. */
export const POST = route(async (req) => {
  const services = await getServices();
  await limitByIp(services, req, "deviceStart");
  const client = parseClientHeader(req.headers.get(CLIENT_HEADER));
  const body = await services.device.start({
    client: client.clientVersion ?? null,
    redactor: client.redactorVersion ?? null,
    userAgent: req.headers.get("user-agent"),
  });
  return json(body, { status: 201 });
});
