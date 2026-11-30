import Link from "next/link";
import type { ReactNode } from "react";
import { Avatar, RepBadge } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { buttonClasses } from "@/components/ui/button";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { formatRelative } from "@/lib/format";

export interface AdminUserLike {
  username: string;
  avatarUrl: string | null;
  reputation: number;
  bannedAt: Date | null;
  role?: string;
}

/**
 * Avatar, @username and reputation. Banned users have no public profile, so they link to their
 * row in the admin user list instead.
 */
export function AdminUserChip({
  user,
  showRep = true,
  className,
}: {
  user: AdminUserLike;
  showRep?: boolean;
  className?: string;
}) {
  const href = user.bannedAt
    ? `/admin/users?q=${encodeURIComponent(user.username)}`
    : `/u/${encodeURIComponent(user.username)}`;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <Link
        href={href}
        className="inline-flex min-w-0 items-center gap-1.5 text-fg-muted transition-colors hover:text-fg"
      >
        <Avatar user={user} size={18} />
        <span className="truncate">@{user.username}</span>
      </Link>
      {showRep ? <RepBadge reputation={user.reputation} /> : null}
      {user.bannedAt ? <Badge tone="danger">Banned</Badge> : null}
    </span>
  );
}

/** Relative time with the exact UTC timestamp on hover. */
export function TimeAgo({ date, className }: { date: Date | null; className?: string }) {
  if (!date) return null;
  const iso = date.toISOString();
  return (
    <time dateTime={iso} title={`${iso.replace("T", " ").slice(0, 16)} UTC`} className={className}>
      {formatRelative(iso)}
    </time>
  );
}

/** Bordered list with dividers, matching TraceList. */
export function AdminList({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <ul className={cn("divide-y divide-border rounded-lg border border-border bg-bg", className)}>
      {children}
    </ul>
  );
}

/** Newer/older pagination links (either side may be absent). */
export function Pager({
  newerHref,
  olderHref,
  newerLabel = "Newer",
  olderLabel = "Older",
}: {
  newerHref?: string | null;
  olderHref?: string | null;
  newerLabel?: string;
  olderLabel?: string;
}) {
  if (!newerHref && !olderHref) return null;
  return (
    <nav aria-label="Pagination" className="flex justify-between">
      {newerHref ? (
        <Link href={newerHref} className={buttonClasses({ variant: "ghost", size: "sm" })}>
          <ChevronLeftIcon />
          {newerLabel}
        </Link>
      ) : (
        <span />
      )}
      {olderHref ? (
        <Link href={olderHref} className={buttonClasses({ variant: "outline", size: "sm" })}>
          {olderLabel}
          <ChevronRightIcon />
        </Link>
      ) : null}
    </nav>
  );
}

/** Builds `/path?a=1&b=2`, dropping empty values. */
export function hrefWith(path: string, params: Record<string, string | number | null | undefined>) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== null && v !== undefined && v !== "") qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `${path}?${s}` : path;
}
