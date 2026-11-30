import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Link-based segmented control (server-rendered; the current item has aria-current). */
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
        "inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-bg-muted p-0.5",
        className,
      )}
    >
      {items.map((it) => (
        <Link
          key={it.key ?? it.href}
          href={it.href}
          aria-current={it.current ? "page" : undefined}
          className={cn(
            "rounded-md px-3 py-1 text-[13px] font-medium whitespace-nowrap transition-colors",
            it.current
              ? "bg-bg text-fg shadow-[0_1px_2px_rgb(0_0_0/0.08),0_0_0_1px_rgb(0_0_0/0.03)]"
              : "text-fg-muted hover:text-fg",
          )}
        >
          {it.label}
        </Link>
      ))}
    </nav>
  );
}
