import { collectionPath } from "@traces-host/api-contract";
import type { Metadata } from "next";
import Link from "next/link";
import { CollectionModerationActions } from "@/components/admin/admin-actions";
import { AdminList, hrefWith, TimeAgo } from "@/components/admin/admin-ui";
import { MetaLine } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { SearchIcon } from "@/components/ui/icons";
import { Input } from "@/components/ui/input";
import { SegmentedNav } from "@/components/ui/segmented";
import { pluralize } from "@/lib/format";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Collections · Admin", robots: { index: false } };

type Props = { searchParams: Promise<{ q?: string | string[]; filter?: string | string[] }> };

export default async function AdminCollectionsPage({ searchParams }: Props) {
  const { viewer } = await requirePageUser("/admin/collections", { admin: true });
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim().slice(0, 100) : "";
  const hiddenOnly = sp.filter === "hidden";
  const services = await getServices();
  const rows = await services.collections.adminList(viewer, { q, hiddenOnly, limit: 100 });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <search className="min-w-60 flex-1">
          <form action="/admin/collections" method="get" className="flex gap-2">
            {hiddenOnly ? <input type="hidden" name="filter" value="hidden" /> : null}
            <div className="relative flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-subtle" />
              <Input
                type="search"
                name="q"
                defaultValue={q}
                placeholder="Search title, name, owner or id"
                aria-label="Search collections"
                maxLength={100}
                className="pl-9"
              />
            </div>
            <button type="submit" className={buttonClasses({ variant: "outline" })}>
              Search
            </button>
          </form>
        </search>
        <SegmentedNav
          label="Filter collections"
          items={[
            {
              key: "all",
              label: "Newest",
              current: !hiddenOnly,
              href: hrefWith("/admin/collections", { q }),
            },
            {
              key: "hidden",
              label: "Hidden",
              current: hiddenOnly,
              href: hrefWith("/admin/collections", { q, filter: "hidden" }),
            },
          ]}
        />
      </div>
      {rows.length ? (
        <AdminList>
          {rows.map(({ collection: c, owner }) => (
            <li key={c.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="flex items-center gap-2">
                  <Link
                    href={collectionPath(owner.username, c.name)}
                    className="truncate font-medium hover:underline"
                  >
                    {c.title}
                  </Link>
                  {c.visibility === "private" ? <Badge tone="outline">Private</Badge> : null}
                  {c.hiddenAt ? <Badge tone="danger">Hidden</Badge> : null}
                </p>
                <MetaLine
                  className="text-[13px]"
                  items={[
                    <span key="n" className="font-mono text-xs">
                      {owner.username}/{c.name}
                    </span>,
                    <span key="i">{pluralize(c.itemCount, "item")}</span>,
                    <span key="l">{pluralize(c.likeCount, "like")}</span>,
                    <TimeAgo key="t" date={c.createdAt} />,
                    c.hiddenReason ? <span key="r">“{c.hiddenReason}”</span> : null,
                  ]}
                />
              </div>
              <CollectionModerationActions
                collectionId={c.id}
                title={c.title}
                hidden={Boolean(c.hiddenAt)}
              />
            </li>
          ))}
        </AdminList>
      ) : (
        <EmptyState title={hiddenOnly ? "No hidden collections" : "No collections found"} />
      )}
    </div>
  );
}
