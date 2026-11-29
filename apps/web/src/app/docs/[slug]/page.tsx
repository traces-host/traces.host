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
    <div className="grid gap-10 lg:grid-cols-[13rem_minmax(0,1fr)_13rem]">
      <nav
        aria-label="Docs"
        className="flex flex-col gap-1 text-sm lg:sticky lg:top-20 lg:self-start"
      >
        <Link
          href="/docs"
          className="mb-1 text-xs font-semibold tracking-wide text-fg-subtle uppercase"
        >
          Docs
        </Link>
        {DOCS.map((d) => (
          <Link
            key={d.slug}
            href={`/docs/${d.slug}`}
            aria-current={d.slug === doc.slug ? "page" : undefined}
            className={cn(
              "rounded-md px-2 py-1",
              d.slug === doc.slug
                ? "bg-bg-muted font-medium text-fg"
                : "text-fg-muted hover:text-fg",
            )}
          >
            {d.title}
          </Link>
        ))}
      </nav>
      <article className="min-w-0">
        <DocMarkdown source={source} />
      </article>
      {toc.length ? (
        <nav
          aria-label="On this page"
          className="hidden flex-col gap-1 text-sm lg:sticky lg:top-20 lg:flex lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-y-auto"
        >
          <span className="mb-1 text-xs font-semibold tracking-wide text-fg-subtle uppercase">
            On this page
          </span>
          {toc.map((h) => (
            <a
              key={`${h.id}-${h.depth}`}
              href={`#${h.id}`}
              className={cn("text-fg-muted hover:text-fg", h.depth === 3 && "pl-3 text-xs")}
            >
              {h.text}
            </a>
          ))}
        </nav>
      ) : null}
    </div>
  );
}
