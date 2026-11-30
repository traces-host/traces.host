import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { CheckIcon } from "./icons";

/**
 * M3 segmented button (single select) built from links, so it works server-rendered: an
 * outlined pill split into segments, the current one filled with secondary-container and
 * marked with a check and aria-current. Dense height (32px).
 */
export function SegmentedNav({
  label,
  items,
  className,
}: {
  label: string;
  items: { href: string; label: ReactNode; current: boolean; key?: string }[];
  className?: string;
}) {
  return (
    <nav
      aria-label={label}
      className={cn(
        "inline-flex max-w-full items-stretch overflow-x-auto rounded-full border border-outline",
        className,
      )}
    >
      {items.map((it) => (
        <Link
          key={it.key ?? it.href}
          href={it.href}
          aria-current={it.current ? "page" : undefined}
          className={cn(
            "state-layer flex h-8 shrink-0 items-center gap-1.5 border-l focus-visible:-outline-offset-3 border-outline px-3 text-label-large whitespace-nowrap first:border-l-0",
            it.current ? "bg-secondary-container text-on-secondary-container" : "text-on-surface",
          )}
        >
          {it.current ? <CheckIcon className="h-[18px] w-[18px]" /> : null}
          {it.label}
        </Link>
      ))}
    </nav>
  );
}
