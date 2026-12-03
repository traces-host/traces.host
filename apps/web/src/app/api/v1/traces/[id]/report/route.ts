import { type ReportFormResponse, ReportRequest } from "@traces-host/api-contract";
import { badRequest } from "@traces-host/core-server";
import { assertSameOrigin, getViewer } from "@/server/auth";
import { getServices } from "@/server/context";
import { clientIp, json, limitByIp, limitByIpLocal, parseBody, route } from "@/server/http";
import {
  issueReportFormToken,
  REPORT_FORM,
  reporterIpHash,
  verifyReportFormToken,
} from "@/server/report-form";

/**
 * The form token an anonymous report sends back (docs/plans/BETA_READINESS_PLAN.md W8). The
 * report form fetches one when it opens; signed-in reporters don't need it.
 */
export const GET = route<{ id: string }>(async (_req, { params }) => {
  const { id } = await params;
  const body: ReportFormResponse = {
    formToken: issueReportFormToken(id),
    minDelayMs: REPORT_FORM.minDelayMs,
    maxAgeMs: REPORT_FORM.maxAgeMs,
  };
  return json(body);
});

/**
 * Reports a trace. Signed in: as before. Not signed in (or banned, which browses as signed out):
 * the honeypot must be empty, the form token valid, and the IP limits not exceeded; the report
 * never quarantines the trace and may carry a contact address.
 */
export const POST = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const authed = await getViewer();
  if (!authed || authed.via === "session_token") assertSameOrigin(req);
  const body = await parseBody(req, ReportRequest);
  const services = await getServices();
  if (authed) {
    await limitByIp(services, req, "report");
    const r = await services.moderation.createReport(id, authed.viewer, {
      reason: body.reason,
      details: body.details,
    });
    return json(
      { id: r.report.id, status: r.report.status, quarantined: r.quarantined },
      { status: 201 },
    );
  }
  if (body.website) throw badRequest("Report rejected");
  verifyReportFormToken(id, body.formToken);
  limitByIpLocal(req, "reportAnon");
  await limitByIp(services, req, "reportAnon");
  await limitByIp(services, req, "report");
  const r = await services.moderation.createAnonymousReport(
    id,
    { reason: body.reason, details: body.details, contact: body.contact },
    { ipHash: reporterIpHash(clientIp(req)) },
  );
  return json(
    { id: r.report.id, status: r.report.status, quarantined: r.quarantined },
    { status: 201 },
  );
});
