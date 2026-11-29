import type { Metadata } from "next";
import Link from "next/link";
import { DOCS } from "@/lib/docs";

export const metadata: Metadata = {
  title: "Docs",
  description: "traces.host documentation: CLI, trace format, redaction and REST API.",
};

export default function DocsIndex() {
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Documentation</h1>
        <p className="text-fg-muted">
          Everything about sharing, reading and using coding-agent traces.
        </p>
      </header>
      <ul className="grid gap-3 sm:grid-cols-2">
        {DOCS.map((d) => (
          <li key={d.slug}>
            <Link
              href={`/docs/${d.slug}`}
              className="flex h-full flex-col gap-1 rounded-xl border border-border p-5 transition-colors hover:border-border-strong"
            >
              <span className="font-semibold">{d.title}</span>
              <span className="text-sm text-fg-muted">{d.summary}</span>
            </Link>
          </li>
        ))}
        <li>
          <a
            href="/schema/v1.json"
            className="flex h-full flex-col gap-1 rounded-xl border border-border p-5 transition-colors hover:border-border-strong"
          >
            <span className="font-semibold">JSON Schema</span>
            <span className="text-sm text-fg-muted">
              Machine-readable schema for traces.host/v1.
            </span>
          </a>
        </li>
      </ul>
    </div>
  );
}
