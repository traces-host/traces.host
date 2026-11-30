"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { BookIcon, CompassIcon, DashboardIcon, MenuIcon, PencilIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { isCurrentSection } from "./nav-link";

const ICONS = {
  explore: CompassIcon,
  docs: BookIcon,
  drafts: PencilIcon,
  dashboard: DashboardIcon,
} as const;

export interface DrawerDestination {
  href: string;
  label: string;
  icon: keyof typeof ICONS;
  /** Path prefix that counts as "this section" (defaults to href). */
  match?: string;
}

/**
 * M3 modal navigation drawer for compact windows, opened from the top app bar's menu button.
 * Built on the native <dialog> element (`showModal()` gives the scrim, focus trap, inert page
 * and Escape to close). It closes on navigation and on a scrim click.
 */
export function NavDrawer({
  destinations,
  className,
}: {
  destinations: DrawerDestination[];
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const pathname = usePathname();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  // Close after client-side navigation (a link inside the drawer, or back/forward).
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname is the trigger, not an input
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Open navigation"
        aria-haspopup="dialog"
        aria-expanded={open}
        className={cn(
          "state-layer inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-on-surface-variant",
          className,
        )}
      >
        <MenuIcon className="h-6 w-6" />
      </button>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: scrim click is a pointer shortcut; Escape (native cancel) is the keyboard path */}
      <dialog
        ref={ref}
        aria-label="Navigation"
        onClose={() => setOpen(false)}
        onCancel={() => setOpen(false)}
        onClick={(e) => {
          // A click on the dialog element itself (outside the sheet) is a scrim click.
          if (e.target === e.currentTarget) setOpen(false);
        }}
        className="fixed inset-y-0 left-0 m-0 h-dvh max-h-dvh w-[min(22.5rem,calc(100vw-3.5rem))] max-w-none rounded-r-lg border-0 bg-surface-container-low p-0 text-on-surface shadow-elevation-1 backdrop:bg-scrim/32 backdrop:animate-scrim-in open:animate-drawer-in"
      >
        {open ? (
          <nav aria-label="Main" className="flex h-full flex-col gap-1 overflow-y-auto p-3">
            <p className="px-4 pt-4 pb-3 text-title-small text-on-surface-variant">traces.host</p>
            {destinations.map((d) => {
              const Icon = ICONS[d.icon];
              const current = isCurrentSection(pathname, d.match ?? d.href);
              return (
                <Link
                  key={d.href}
                  href={d.href}
                  aria-current={current ? "page" : undefined}
                  onClick={() => setOpen(false)}
                  className={cn(
                    "state-layer flex h-14 shrink-0 items-center gap-3 rounded-full px-4 text-label-large focus-visible:-outline-offset-3",
                    current
                      ? "bg-secondary-container text-on-secondary-container"
                      : "text-on-surface-variant",
                  )}
                >
                  <Icon className="h-6 w-6" />
                  {d.label}
                </Link>
              );
            })}
          </nav>
        ) : null}
      </dialog>
    </>
  );
}
