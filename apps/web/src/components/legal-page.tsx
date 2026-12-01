import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui/page-header";

export const LEGAL_LAST_UPDATED = "2026-12-01";

/** The individual who operates traces.host and is the data controller. */
export const LEGAL_OPERATOR = "Owen Qwen";

/** Public issue tracker, the only contact channel for legal, privacy and takedown requests. */
export const LEGAL_CONTACT_URL = "https://github.com/traces-host/traces.host/issues";

/** Shared shell for the legal pages (Terms, Privacy notice, Disclaimer). */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="mx-auto flex max-w-3xl flex-col gap-8">
      <PageHeader title={title} description={`Last updated ${LEGAL_LAST_UPDATED}`} />
      <div className="prose-th">{children}</div>
    </article>
  );
}
