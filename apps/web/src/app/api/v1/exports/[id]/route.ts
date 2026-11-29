import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, route } from "@/server/http";

export const GET = route<{ id: string }>(async (_req, { params }) => {
  const { id } = await params;
  const services = await getServices();
  return json(await services.exports.getExportJob(id, await getViewerOrNull()));
});
