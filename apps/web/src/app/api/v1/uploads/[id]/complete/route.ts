import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { webEnv } from "@/server/env";
import { json, route } from "@/server/http";

export const POST = route<{ id: string }>(
  async (req, { params }) => {
    const { id } = await params;
    const { viewer } = await requireUser(req);
    const services = await getServices();
    // The header's redactor version can be forged; processing also checks the trace's own.
    return json(
      await services.uploads.completeUpload(viewer.userId, id, {
        minRedactorVersion: webEnv().MIN_REDACTOR_VERSION,
      }),
    );
  },
  { requireClient: true },
);
