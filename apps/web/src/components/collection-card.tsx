import type { CollectionSummary } from "@traces-host/api-contract";
import Link from "next/link";
import { AuthorLink, MetaLine } from "@/components/trace/trace-card";
import { LockIcon } from "@/components/ui/icons";
import { formatRelative, pluralize } from "@/lib/format";

export function CollectionCard({
  collection,
  showOwner = false,
}: {
  collection: CollectionSummary;
  showOwner?: boolean;
}) {
  return (
    <article className="group relative flex h-full flex-col gap-1.5 rounded-lg border border-border p-4 transition-colors hover:border-border-strong hover:bg-bg-subtle has-[h3_a:focus-visible]:outline-2 has-[h3_a:focus-visible]:outline-offset-2 has-[h3_a:focus-visible]:outline-ring">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-[15px] font-medium">
          <Link
            href={`/c/${collection.id}`}
            className="after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none"
          >
            {collection.title}
          </Link>
        </h3>
        {collection.visibility === "private" ? (
          <span title="Private" className="text-fg-subtle">
            <LockIcon className="h-3.5 w-3.5" />
            <span className="sr-only">Private</span>
          </span>
        ) : null}
      </div>
      {collection.description ? (
        <p className="line-clamp-2 text-sm text-fg-muted">{collection.description}</p>
      ) : null}
      <MetaLine
        className="mt-auto pt-1"
        items={[
          showOwner ? (
            <span key="o" className="relative z-10">
              <AuthorLink user={collection.owner} />
            </span>
          ) : null,
          <span key="n" className="tabular-nums">
            {pluralize(collection.itemCount, "trace")}
          </span>,
          <span key="u">updated {formatRelative(collection.updatedAt)}</span>,
        ]}
      />
    </article>
  );
}
