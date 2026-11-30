"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { cn } from "@/lib/cn";

/*
 * M3 primary tabs: 48px tall, title-small labels, on-surface-variant at rest and primary when
 * active, a 3px rounded indicator under the label, state layers, and a full-width divider.
 */
const tabClass = (active: boolean) =>
  cn(
    "state-layer flex h-12 shrink-0 items-center justify-center px-4 text-title-small whitespace-nowrap focus-visible:-outline-offset-3",
    active ? "text-primary" : "text-on-surface-variant",
  );

function TabLabel({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <span className="relative flex h-full items-center">
      {children}
      {active ? (
        <span
          aria-hidden="true"
          className="absolute inset-x-0 bottom-0 h-[3px] rounded-t-[3px] bg-primary"
        />
      ) : null}
    </span>
  );
}

export interface TabItem {
  id: string;
  label: ReactNode;
  content: ReactNode;
}

/** WAI-ARIA tabs with roving focus (arrow keys, Home/End). */
export function Tabs({
  items,
  defaultTab,
  className,
}: {
  items: TabItem[];
  defaultTab?: string;
  className?: string;
}) {
  const [active, setActive] = useState(defaultTab ?? items[0]?.id);
  const base = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);

  function onKey(e: KeyboardEvent, i: number) {
    let next = i;
    if (e.key === "ArrowRight") next = (i + 1) % items.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else return;
    e.preventDefault();
    setActive(items[next]!.id);
    refs.current[next]?.focus();
  }

  return (
    <div className={className}>
      <div role="tablist" className="flex overflow-x-auto border-b border-outline-variant">
        {items.map((t, i) => {
          const selected = t.id === active;
          return (
            <button
              key={t.id}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`${base}-tab-${t.id}`}
              aria-selected={selected}
              aria-controls={`${base}-panel-${t.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActive(t.id)}
              onKeyDown={(e) => onKey(e, i)}
              className={tabClass(selected)}
            >
              <TabLabel active={selected}>{t.label}</TabLabel>
            </button>
          );
        })}
      </div>
      {items.map((t) => (
        <div
          key={t.id}
          role="tabpanel"
          id={`${base}-panel-${t.id}`}
          aria-labelledby={`${base}-tab-${t.id}`}
          hidden={t.id !== active}
          className="pt-4"
        >
          {t.id === active ? t.content : null}
        </div>
      ))}
    </div>
  );
}

/** Navigation tabs for sub-pages (links, current page marked with aria-current). */
export function NavTabs({ items }: { items: { href: string; label: ReactNode }[] }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Sections" className="flex overflow-x-auto border-b border-outline-variant">
      {items.map((t) => {
        const current = pathname === t.href || pathname.startsWith(`${t.href}/`);
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={current ? "page" : undefined}
            className={tabClass(current)}
          >
            <TabLabel active={current}>{t.label}</TabLabel>
          </Link>
        );
      })}
    </nav>
  );
}
