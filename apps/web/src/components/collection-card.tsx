import { type CollectionSummary, collectionPath } from "@traces-host/api-contract";
import Link from "next/link";
import { AuthorLink, MetaLine } from "@/components/trace/trace-card";
import { HeartIcon, LockIcon } from "@/components/ui/icons";
import { formatInt, formatRelative, pluralize } from "@/lib/format";

/** Card for a collection (dashboard, profiles, Explore). */
export function CollectionCard({
  collection,
  showOwner = false,
}: {
  collection: CollectionSummary;
  showOwner?: boolean;
}) {
  const href = collection.name
    ? collectionPath(collection.owner.username, collection.name)
    : `/c/${collection.id}`;
  const count = collection.publishedCount ?? collection.itemCount;
  return (
    <article className="group relative flex h-full flex-col gap-1.5 rounded-lg border border-border p-4 transition-colors hover:border-border-strong hover:bg-bg-subtle has-[h3_a:focus-visible]:outline-2 has-[h3_a:focus-visible]:outline-offset-2 has-[h3_a:focus-visible]:outline-ring">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-[15px] font-medium">
          <Link
            href={href}
            className="after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none"
          >
            {collection.title}
          </Link>
        </h3>
        {collection.role === "contributor" ? (
          <span className="rounded-full bg-bg-muted px-2 py-0.5 text-[11px] text-fg-muted">
            contributor
          </span>
        ) : null}
        {collection.visibility === "private" ? (
          <span title="Private" className="text-fg-subtle">
            <LockIcon className="h-3.5 w-3.5" />
            <span className="sr-only">Private</span>
          </span>
        ) : null}
      </div>
      {collection.name ? (
        <p className="truncate font-mono text-xs text-fg-subtle">
          {collection.owner.username}/{collection.name}
        </p>
      ) : null}
      {collection.description ? (
        <p className="line-clamp-2 text-sm text-fg-muted">{collection.description}</p>
      ) : null}
      {collection.tags.length ? (
        <p className="flex flex-wrap gap-1">
          {collection.tags.slice(0, 4).map((t) => (
            <span
              key={t}
              className="rounded-full bg-bg-muted px-2 py-0.5 text-[11px] text-fg-muted"
            >
              {t}
            </span>
          ))}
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
            {pluralize(count, "trace")}
          </span>,
          collection.likeCount ? (
            <span key="l" className="inline-flex items-center gap-1 tabular-nums" title="Likes">
              <HeartIcon className="h-3.5 w-3.5" />
              {formatInt(collection.likeCount)}
            </span>
          ) : null,
          <span key="u">updated {formatRelative(collection.updatedAt)}</span>,
        ]}
      />
    </article>
  );
}
