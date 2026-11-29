import { DevicePollRequest } from "@traces-host/api-contract";
import { getServices } from "@/server/context";
import { json, limitByIp, parseBody, route } from "@/server/http";

export const POST = route(async (req) => {
  const services = await getServices();
  await limitByIp(services, req, "devicePoll");
  const { deviceCode } = await parseBody(req, DevicePollRequest);
  return json(await services.device.poll(deviceCode));
});
