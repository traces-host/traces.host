import { ReportRequest } from "@traces-host/api-contract";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, limitByIp, parseBody, route } from "@/server/http";

export const POST = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const body = await parseBody(req, ReportRequest);
  const services = await getServices();
  await limitByIp(services, req, "report");
  const r = await services.moderation.createReport(id, viewer, body);
  return json(
    { id: r.report.id, status: r.report.status, quarantined: r.quarantined },
    { status: 201 },
  );
});
