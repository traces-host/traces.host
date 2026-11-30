"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Header navigation link with an active state for the current section. */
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
  const prefix = match ?? href;
  const current = pathname === prefix || pathname.startsWith(`${prefix}/`);
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "rounded-md px-2.5 py-1.5 text-sm transition-colors",
        current ? "font-medium text-fg" : "text-fg-muted hover:text-fg",
        className,
      )}
    >
      {children}
    </Link>
  );
}
