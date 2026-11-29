import type { ReactNode } from "react";

export const LEGAL_LAST_UPDATED = "2026-11-28";

/** Shared shell for the legal templates (clearly marked as needing legal review). */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="mx-auto flex max-w-3xl flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
        <p className="text-sm text-fg-subtle">Last updated {LEGAL_LAST_UPDATED}</p>
      </header>
      <div
        role="note"
        className="rounded-xl border border-warn/40 bg-warn-subtle p-4 text-sm text-warn-text"
      >
        <strong>Template — needs legal review.</strong> This text is a starting point written for
        the traces.host project. It has not been reviewed by a lawyer and must be adapted to the
        operator&apos;s jurisdiction and entity before relying on it.
      </div>
      <div className="prose-th">{children}</div>
    </article>
  );
}
