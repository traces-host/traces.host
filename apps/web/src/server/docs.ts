import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DocEntry } from "@/lib/docs";

/**
 * The /docs/*.md files are traced into the standalone build via `outputFileTracingIncludes`
 * (next.config.ts). The standalone server's cwd is apps/web, so ../../docs resolves in dev,
 * build and production alike. DOCS_DIR overrides it.
 */
function docsDir(): string {
  return process.env.DOCS_DIR ?? path.resolve(process.cwd(), "../../docs");
}

export async function readDoc(doc: DocEntry): Promise<string> {
  return readFile(/* turbopackIgnore: true */ path.join(docsDir(), doc.file), "utf8");
}
