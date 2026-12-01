import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DocMarkdown } from "@/components/doc-markdown";
import { cn } from "@/lib/cn";
import { DOC_GROUPS, DOCS, extractToc, findDoc } from "@/lib/docs";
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
      <nav
        aria-label="Docs"
        className="flex flex-col gap-0.5 text-sm lg:sticky lg:top-24 lg:self-start"
      >
        <Link
          href="/docs"
          className="mb-2 px-2 text-[13px] font-medium text-fg-subtle hover:text-fg"
        >
          Documentation
        </Link>
        {DOC_GROUPS.map((group) => (
          <div key={group} className="flex flex-col gap-0.5 pb-3">
            <span className="px-2 pb-1 text-xs text-fg-subtle">{group}</span>
            {DOCS.filter((d) => d.group === group).map((d) => (
              <Link
                key={d.slug}
                href={`/docs/${d.slug}`}
                aria-current={d.slug === doc.slug ? "page" : undefined}
                className={cn(
                  "rounded-md px-2 py-1.5 transition-colors",
                  d.slug === doc.slug
                    ? "bg-bg-muted font-medium text-fg"
                    : "text-fg-muted hover:bg-bg-subtle hover:text-fg",
                )}
              >
                {d.title}
              </Link>
            ))}
          </div>
        ))}
      </nav>
      <article className="min-w-0 max-w-3xl">
        <DocMarkdown source={source} />
      </article>
      {toc.length ? (
        <nav
          aria-label="On this page"
          className="hidden flex-col gap-2 border-l border-border pl-4 text-[13px] xl:sticky xl:top-24 xl:flex xl:max-h-[calc(100vh-7rem)] xl:self-start xl:overflow-y-auto"
        >
          <span className="mb-1 font-medium text-fg">On this page</span>
          {toc.map((h) => (
            <a
              key={`${h.id}-${h.depth}`}
              href={`#${h.id}`}
              className={cn(
                "text-fg-subtle transition-colors hover:text-fg",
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
