import { DOCS } from "@/lib/docs";
import { buildLlmsTxt } from "@/lib/llms-txt";
import { readDoc } from "@/server/docs";

/**
 * GET /docs/llms.txt: every docs page combined into one Markdown file for language models.
 * Built per request from the same docs/*.md files as /docs/[slug], so it never goes stale.
 */
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const pages = await Promise.all(DOCS.map(async (doc) => ({ doc, source: await readDoc(doc) })));
  const appUrl = (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
  return new Response(buildLlmsTxt(pages, appUrl), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
      "access-control-allow-origin": "*",
    },
  });
}
