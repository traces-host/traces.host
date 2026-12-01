import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowRightIcon, ExternalIcon } from "@/components/ui/icons";
import { PageHeader } from "@/components/ui/page-header";
import { DOC_GROUPS, DOCS } from "@/lib/docs";

export const metadata: Metadata = {
  title: "Docs",
  description:
    "traces.host documentation: getting started, the traces CLI, reviewing and publishing, redaction, collections and datasets, Traces Code, the trace format and the REST API.",
};

const card =
  "group flex h-full flex-col gap-1 rounded-lg border border-border p-4 transition-colors hover:border-border-strong hover:bg-bg-subtle";

function CardTitle({ children, external }: { children: ReactNode; external?: boolean }) {
  return (
    <span className="flex items-center justify-between gap-2 font-medium">
      {children}
      {external ? (
        <ExternalIcon className="h-3.5 w-3.5 text-fg-subtle" />
      ) : (
        <ArrowRightIcon className="h-3.5 w-3.5 text-fg-subtle transition-transform group-hover:translate-x-0.5" />
      )}
    </span>
  );
}

/** Machine-readable files listed under Reference after the pages. */
const FILES = [
  {
    href: "/schema/v1.json",
    title: "JSON Schema",
    summary: "Machine-readable schema for traces.host/v1.",
  },
  {
    href: "/docs/llms.txt",
    title: "llms.txt",
    summary: "Every docs page in one plain-text file, for language models.",
  },
];

export default function DocsIndex() {
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-10">
      <PageHeader
        title="Documentation"
        description="Everything about sharing, reading and using coding-agent traces. New here? Start with Getting started."
      />
      {DOC_GROUPS.map((group) => (
        <section key={group} className="flex flex-col gap-3" aria-labelledby={`docs-${group}`}>
          <h2 id={`docs-${group}`} className="text-sm font-medium text-fg-subtle">
            {group}
          </h2>
          <ul className="grid gap-3 sm:grid-cols-2">
            {DOCS.filter((d) => d.group === group).map((d) => (
              <li key={d.slug}>
                <Link href={`/docs/${d.slug}`} className={card}>
                  <CardTitle>{d.title}</CardTitle>
                  <span className="text-sm text-fg-muted">{d.summary}</span>
                </Link>
              </li>
            ))}
            {group === "Reference"
              ? FILES.map((f) => (
                  <li key={f.href}>
                    <a href={f.href} className={card}>
                      <CardTitle external>{f.title}</CardTitle>
                      <span className="text-sm text-fg-muted">{f.summary}</span>
                    </a>
                  </li>
                ))
              : null}
          </ul>
        </section>
      ))}
    </div>
  );
}
