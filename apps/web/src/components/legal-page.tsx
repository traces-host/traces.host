import type { ReactNode } from "react";
import { Callout } from "@/components/ui/callout";
import { PageHeader } from "@/components/ui/page-header";

export const LEGAL_LAST_UPDATED = "2026-11-28";

/** Shared shell for the legal templates (clearly marked as needing legal review). */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="mx-auto flex max-w-3xl flex-col gap-8">
      <PageHeader title={title} description={`Last updated ${LEGAL_LAST_UPDATED}`} />
      <Callout tone="warn" role="note" title="Template — needs legal review">
        <p>
          This text is a starting point written for the traces.host project. It has not been
          reviewed by a lawyer and must be adapted to the operator&apos;s jurisdiction and entity
          before relying on it.
        </p>
      </Callout>
      <div className="prose-th">{children}</div>
    </article>
  );
}
