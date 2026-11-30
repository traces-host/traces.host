import type { AdminUserFilter } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import { UserActions } from "@/components/admin/admin-actions";
import { AdminList, hrefWith, Pager, TimeAgo } from "@/components/admin/admin-ui";
import { Avatar, MetaLine, RepBadge } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { SearchIcon } from "@/components/ui/icons";
import { Input } from "@/components/ui/input";
import { SegmentedNav } from "@/components/ui/segmented";
import { formatDate, pluralize } from "@/lib/format";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Users · Admin", robots: { index: false } };

const PAGE = 50;
const FILTERS: { key: AdminUserFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "banned", label: "Banned" },
  { key: "admins", label: "Admins" },
];

type Props = {
  searchParams: Promise<{
    q?: string | string[];
    filter?: string | string[];
    offset?: string | string[];
  }>;
};

export default async function AdminUsersPage({ searchParams }: Props) {
  const { viewer } = await requirePageUser("/admin/users", { admin: true });
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim().slice(0, 100) : "";
  const filter = FILTERS.find((f) => f.key === sp.filter)?.key ?? "all";
  const offset = Math.max(0, Math.min(Number.parseInt(String(sp.offset ?? "0"), 10) || 0, 100_000));
  const services = await getServices();
  const [page, counts] = await Promise.all([
    services.moderation.listUsers(viewer, { query: q, filter, limit: PAGE, offset }),
    services.moderation.overview(viewer),
  ]);
  const href = (patch: { filter?: string; offset?: number }) =>
    hrefWith("/admin/users", {
      q,
      filter: (patch.filter ?? filter) === "all" ? null : (patch.filter ?? filter),
      offset: patch.offset || null,
    });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <search className="min-w-60 flex-1">
          <form action="/admin/users" method="get" className="flex gap-2">
            {filter !== "all" ? <input type="hidden" name="filter" value={filter} /> : null}
            <div className="relative flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-subtle" />
              <Input
                type="search"
                name="q"
                defaultValue={q}
                placeholder="Search username, name or GitHub login"
                aria-label="Search users"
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
          label="Filter users"
          items={FILTERS.map((f) => ({
            key: f.key,
            href: href({ filter: f.key, offset: 0 }),
            label:
              f.key === "banned" && counts.bannedUsers > 0
                ? `${f.label} (${counts.bannedUsers})`
                : f.label,
            current: f.key === filter,
          }))}
        />
      </div>

      {page.items.length ? (
        <AdminList>
          {page.items.map(({ user: u, publishedTraces }) => (
            <li key={u.id} className="flex items-start gap-3 px-4 py-3">
              <Avatar user={u} size={36} />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {u.bannedAt ? (
                    <span className="truncate text-sm font-medium">@{u.username}</span>
                  ) : (
                    <Link
                      href={`/u/${encodeURIComponent(u.username)}`}
                      className="truncate text-sm font-medium hover:underline"
                    >
                      @{u.username}
                    </Link>
                  )}
                  {u.displayName && u.displayName !== u.username ? (
                    <span className="truncate text-sm text-fg-muted">{u.displayName}</span>
                  ) : null}
                  <RepBadge reputation={u.reputation} />
                  {u.role === "admin" ? <Badge tone="accent">Admin</Badge> : null}
                  {u.bannedAt ? <Badge tone="danger">Banned</Badge> : null}
                </div>
                <MetaLine
                  items={[
                    <span key="p">{pluralize(publishedTraces, "published trace")}</span>,
                    <span key="j">joined {formatDate(u.createdAt)}</span>,
                    u.githubUsername && u.githubUsername !== u.username ? (
                      <span key="g">GitHub {u.githubUsername}</span>
                    ) : null,
                  ]}
                />
                {u.bannedAt ? (
                  <p className="mt-1 text-sm text-danger-text">
                    Banned <TimeAgo date={u.bannedAt} />
                    {u.banReason ? <span className="text-fg-muted"> · {u.banReason}</span> : null}
                  </p>
                ) : null}
              </div>
              <UserActions
                username={u.username}
                banned={Boolean(u.bannedAt)}
                isSelf={u.id === viewer.userId}
              />
            </li>
          ))}
        </AdminList>
      ) : (
        <EmptyState title={q ? "No users match" : "No users"}>
          {q ? (
            <>
              Nothing matches “{q}”
              {filter !== "all" ? ` in ${filter === "banned" ? "banned users" : "admins"}` : ""}.
            </>
          ) : undefined}
        </EmptyState>
      )}

      <Pager
        newerHref={offset > 0 ? href({ offset: Math.max(0, offset - PAGE) }) : null}
        olderHref={page.nextOffset !== null ? href({ offset: page.nextOffset }) : null}
        newerLabel="Previous"
        olderLabel="Next"
      />
    </div>
  );
}
