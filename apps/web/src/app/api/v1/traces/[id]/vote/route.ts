import { VoteRequest } from "@traces-host/api-contract";
import { toVoteResponse } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, limitByIp, parseBody, route } from "@/server/http";

type P = { id: string };

export const PUT = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const { value } = await parseBody(req, VoteRequest);
  const services = await getServices();
  await limitByIp(services, req, "vote");
  return json(toVoteResponse(await services.ranking.vote(id, viewer.userId, value)));
});

export const DELETE = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  return json(toVoteResponse(await services.ranking.unvote(id, viewer.userId)));
});
