import type { CollectionSummary } from "@traces-host/api-contract";
import Link from "next/link";
import { AuthorLink } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { formatRelative, pluralize } from "@/lib/format";

export function CollectionCard({
  collection,
  showOwner = false,
}: {
  collection: CollectionSummary;
  showOwner?: boolean;
}) {
  return (
    <article className="relative flex flex-col gap-1.5 rounded-xl border border-border p-4 transition-colors hover:border-border-strong">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate font-semibold">
          <Link
            href={`/c/${collection.id}`}
            className="after:absolute after:inset-0 after:rounded-xl hover:underline"
          >
            {collection.title}
          </Link>
        </h3>
        {collection.visibility === "private" ? <Badge tone="outline">private</Badge> : null}
      </div>
      {collection.description ? (
        <p className="line-clamp-2 text-sm text-fg-muted">{collection.description}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 text-xs text-fg-subtle">
        {showOwner ? (
          <span className="relative z-10">
            <AuthorLink user={collection.owner} />
          </span>
        ) : null}
        <span>{pluralize(collection.itemCount, "trace")}</span>
        <span>updated {formatRelative(collection.updatedAt)}</span>
      </div>
    </article>
  );
}
