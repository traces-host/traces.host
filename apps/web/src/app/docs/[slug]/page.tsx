import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DocMarkdown } from "@/components/doc-markdown";
import { cn } from "@/lib/cn";
import { DOCS, extractToc, findDoc } from "@/lib/docs";
import { readDoc } from "@/server/docs";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const doc = findDoc((await params).slug);
  if (!doc) return { title: "Not found" };
  return {
    title: doc.title,
    description: doc.summary,
    alternates: { canonical: `/docs/${doc.slug}` },
    openGraph: { title: doc.title, description: doc.summary, url: `/docs/${doc.slug}` },
  };
}

export default async function DocPage({ params }: Props) {
  const { slug } = await params;
  const doc = findDoc(slug);
  if (!doc) notFound();
  const source = await readDoc(doc);
  const toc = extractToc(source);

  return (
    <div className="grid gap-10 lg:grid-cols-[12rem_minmax(0,1fr)] xl:grid-cols-[12rem_minmax(0,1fr)_12rem]">
      <nav aria-label="Docs" className="flex flex-col gap-0.5 lg:sticky lg:top-24 lg:self-start">
        <Link
          href="/docs"
          className="mb-2 px-4 text-title-small text-on-surface-variant hover:text-on-surface"
        >
          Documentation
        </Link>
        {DOCS.map((d) => (
          <Link
            key={d.slug}
            href={`/docs/${d.slug}`}
            aria-current={d.slug === doc.slug ? "page" : undefined}
            className={cn(
              "state-layer flex h-10 items-center rounded-full px-4 text-label-large",
              d.slug === doc.slug
                ? "bg-secondary-container text-on-secondary-container"
                : "text-on-surface-variant",
            )}
          >
            {d.title}
          </Link>
        ))}
      </nav>
      <article className="min-w-0 max-w-3xl">
        <DocMarkdown source={source} />
      </article>
      {toc.length ? (
        <nav
          aria-label="On this page"
          className="hidden flex-col gap-2 border-l border-outline-variant pl-4 text-body-medium xl:sticky xl:top-24 xl:flex xl:max-h-[calc(100vh-7rem)] xl:self-start xl:overflow-y-auto"
        >
          <span className="mb-1 text-title-small text-on-surface">On this page</span>
          {toc.map((h) => (
            <a
              key={`${h.id}-${h.depth}`}
              href={`#${h.id}`}
              className={cn(
                "text-on-surface-subtle transition-colors hover:text-on-surface",
                h.depth === 3 && "pl-3",
              )}
            >
              {h.text}
            </a>
          ))}
        </nav>
      ) : null}
    </div>
  );
}
