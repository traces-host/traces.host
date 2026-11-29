import { CreateExportRequest } from "@traces-host/api-contract";
import { toExportJob } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, limitByIp, parseBody, route } from "@/server/http";

export const POST = route(async (req) => {
  const { viewer } = await requireUser(req);
  const body = await parseBody(req, CreateExportRequest);
  const services = await getServices();
  await limitByIp(services, req, "export");
  const row = await services.exports.createExport(viewer, body);
  const job = await services.exports.getExportJob(row.id, viewer);
  return json(job, { status: job.status === "ready" ? 200 : 202 });
});

/** Your recent exports (newest first). */
export const GET = route(async (req) => {
  const { viewer } = await requireUser(req);
  const services = await getServices();
  const rows = await services.exports.listMine(viewer);
  return json({ items: rows.map((r) => toExportJob(r, null)) });
});
