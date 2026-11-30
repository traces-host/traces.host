import { AddMemberRequest, type CollectionMember } from "@traces-host/api-contract";
import { toPublicUser } from "@traces-host/core-server";
import { getViewerOrNull, requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseBody, route } from "@/server/http";

type P = { id: string };

const toMember = (m: {
  user: Parameters<typeof toPublicUser>[0];
  role: CollectionMember["role"];
  addedAt: Date;
}): CollectionMember => ({
  user: toPublicUser(m.user),
  role: m.role,
  addedAt: m.addedAt.toISOString(),
});

/** Contributors of a collection (anyone who can see it). */
export const GET = route<P>(async (_req, { params }) => {
  const { id } = await params;
  const services = await getServices();
  const rows = await services.collections.listMembers(id, await getViewerOrNull());
  return json({ items: rows.map(toMember) });
});

/** Owner adds a contributor by username (effective immediately). */
export const POST = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const { username } = await parseBody(req, AddMemberRequest);
  const services = await getServices();
  const m = await services.collections.addMember(id, viewer, username);
  return json(toMember(m), { status: 201 });
});
