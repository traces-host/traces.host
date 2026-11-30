"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/** True when `pathname` is `prefix` or below it. */
export function isCurrentSection(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Top app bar destination. The current section gets the M3 active indicator (a
 * secondary-container pill, as in the navigation rail and drawer); every item has a state layer.
 */
export function NavLink({
  href,
  match,
  className,
  children,
}: {
  href: string;
  /** Path prefix that counts as "this section" (defaults to href). */
  match?: string;
  className?: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const current = isCurrentSection(pathname, match ?? href);
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "state-layer inline-flex h-10 items-center rounded-full px-4 text-label-large",
        current ? "bg-secondary-container text-on-secondary-container" : "text-on-surface-variant",
        className,
      )}
    >
      {children}
    </Link>
  );
}
