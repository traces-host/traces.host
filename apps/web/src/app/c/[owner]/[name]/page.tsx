import { collectionPath } from "@traces-host/api-contract";
import Link from "next/link";
import { CollectionSidebar } from "@/components/collection/collection-sidebar";
import { Markdown } from "@/components/trace/markdown";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ArrowRightIcon, BookIcon, PencilIcon } from "@/components/ui/icons";
import { loadCollectionByName } from "@/server/loaders";
import { orNotFound } from "@/server/pages";

type Props = { params: Promise<{ owner: string; name: string }> };

/** Card tab: README (or a placeholder), a peek at the first traces, and the stats sidebar. */
export default async function CollectionCardPage({ params }: Props) {
  const p = await params;
  const { detail } = await orNotFound(
    loadCollectionByName(decodeURIComponent(p.owner), decodeURIComponent(p.name)),
  );
  const path = collectionPath(detail.owner.username, detail.name);
  const preview = detail.items.slice(0, 5);

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_17rem] lg:gap-10">
      <div className="flex min-w-0 flex-col gap-8">
        <section aria-labelledby="readme-h" className="rounded-lg border border-border">
          <div className="flex items-center gap-2 border-b border-border px-4 py-2.5">
            <BookIcon className="text-fg-subtle" />
            <h2 id="readme-h" className="flex-1 text-sm font-medium">
              README
            </h2>
            {detail.role === "owner" ? (
              <Link
                href={`${path}/settings#readme`}
                className={buttonClasses({ variant: "ghost", size: "sm" })}
              >
                <PencilIcon />
                Edit
              </Link>
            ) : null}
          </div>
          <div className="px-5 py-4">
            {detail.readme ? (
              <Markdown text={detail.readme} className="prose-th" />
            ) : (
              <p className="text-sm text-fg-subtle">
                {detail.role === "owner"
                  ? "No README yet. Describe what's in this collection, how the traces were chosen and what they're good for."
                  : "This collection has no README yet."}
                {detail.role === "owner" ? (
                  <>
                    {" "}
                    <Link href={`${path}/settings#readme`} className="font-medium underline">
                      Add a README
                    </Link>
                  </>
                ) : null}
              </p>
            )}
          </div>
        </section>

        <section aria-labelledby="peek-h" className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <h2 id="peek-h" className="text-sm font-semibold">
              Traces
            </h2>
            {detail.items.length > preview.length ? (
              <Link
                href={`${path}/traces`}
                className="inline-flex items-center gap-1 text-[13px] text-fg-muted hover:text-fg"
              >
                View all
                <ArrowRightIcon className="h-3.5 w-3.5" />
              </Link>
            ) : null}
          </div>
          {preview.length ? (
            <TraceList ordered>
              {preview.map((item) => (
                <li key={item.trace.id}>
                  <TraceCardView
                    trace={item.trace}
                    note={item.note}
                    showStatus={item.trace.status !== "published"}
                  />
                </li>
              ))}
            </TraceList>
          ) : (
            <EmptyState title="No traces yet">
              {detail.role
                ? "Upload with the CLI (“Upload here”) or add existing traces from the Traces tab."
                : "Nothing has been published here yet."}
            </EmptyState>
          )}
        </section>
      </div>
      <CollectionSidebar detail={detail} />
    </div>
  );
}
