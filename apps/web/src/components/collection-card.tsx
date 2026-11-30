import type { CollectionSummary } from "@traces-host/api-contract";
import Link from "next/link";
import { AuthorLink, MetaLine } from "@/components/trace/trace-card";
import { cardClasses } from "@/components/ui/card";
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
    <article
      className={cardClasses({
        interactive: true,
        className:
          "group relative flex h-full flex-col gap-1.5 p-4 has-[h3_a:focus-visible]:outline-3 has-[h3_a:focus-visible]:outline-offset-2 has-[h3_a:focus-visible]:outline-secondary",
      })}
    >
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-title-medium">
          <Link
            href={`/c/${collection.id}`}
            className="after:absolute after:inset-0 after:rounded-md focus-visible:outline-none"
          >
            {collection.title}
          </Link>
        </h3>
        {collection.visibility === "private" ? (
          <span title="Private" className="text-on-surface-subtle">
            <LockIcon className="h-4 w-4" />
            <span className="sr-only">Private</span>
          </span>
        ) : null}
      </div>
      {collection.description ? (
        <p className="line-clamp-2 text-body-medium text-on-surface-variant">
          {collection.description}
        </p>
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
