import type { Metadata } from "next";
import Link from "next/link";
import { cardClasses } from "@/components/ui/card";
import { ArrowRightIcon, ExternalIcon } from "@/components/ui/icons";
import { PageHeader } from "@/components/ui/page-header";
import { DOCS } from "@/lib/docs";

export const metadata: Metadata = {
  title: "Docs",
  description: "traces.host documentation: CLI, trace format, redaction and REST API.",
};

export default function DocsIndex() {
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-8">
      <PageHeader
        title="Documentation"
        description="Everything about sharing, reading and using coding-agent traces."
      />
      <ul className="grid gap-3 sm:grid-cols-2">
        {DOCS.map((d) => (
          <li key={d.slug}>
            <Link
              href={`/docs/${d.slug}`}
              className={cardClasses({
                interactive: true,
                className: "group flex h-full flex-col gap-1 p-4",
              })}
            >
              <span className="flex items-center justify-between gap-2 text-title-medium">
                {d.title}
                <ArrowRightIcon className="h-4 w-4 text-on-surface-variant transition-transform group-hover:translate-x-0.5" />
              </span>
              <span className="text-body-medium text-on-surface-variant">{d.summary}</span>
            </Link>
          </li>
        ))}
        <li>
          <a
            href="/schema/v1.json"
            className={cardClasses({
              interactive: true,
              className: "group flex h-full flex-col gap-1 p-4",
            })}
          >
            <span className="flex items-center justify-between gap-2 text-title-medium">
              JSON Schema
              <ExternalIcon className="h-4 w-4 text-on-surface-variant" />
            </span>
            <span className="text-body-medium text-on-surface-variant">
              Machine-readable schema for traces.host/v1.
            </span>
          </a>
        </li>
      </ul>
    </div>
  );
}
