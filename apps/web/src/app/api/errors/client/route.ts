import { handleClientErrorReport } from "@/server/client-errors";

/** Browser error reports from the page (src/components/error-forwarder.tsx). */
export async function POST(req: Request): Promise<Response> {
  try {
    return await handleClientErrorReport(req);
  } catch {
    // Reporting endpoints never report their own failures back into themselves.
    return new Response(null, { status: 204 });
  }
}
