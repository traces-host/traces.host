import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, route } from "@/server/http";

export const POST = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  return json(await services.uploads.completeUpload(viewer.userId, id));
});
