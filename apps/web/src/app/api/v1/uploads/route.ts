import { CLIENT_HEADER, CreateUploadRequest } from "@traces-host/api-contract";
import { parseClientHeader, TRACES_CODE_AGENT } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, limitByIp, parseBody, route } from "@/server/http";

export const POST = route(async (req) => {
  const { viewer } = await requireUser(req);
  const body = await parseBody(req, CreateUploadRequest);
  const services = await getServices();
  await limitByIp(services, req, body.agent === TRACES_CODE_AGENT ? "uploadAgent" : "upload");
  const res = await services.uploads.createUpload(
    viewer.userId,
    body,
    parseClientHeader(req.headers.get(CLIENT_HEADER)),
  );
  return json(res, { status: 201 });
});
