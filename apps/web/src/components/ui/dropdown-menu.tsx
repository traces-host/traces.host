"use client";

import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";

export type MenuItem =
  | {
      type?: "item";
      label: ReactNode;
      description?: ReactNode;
      icon?: ReactNode;
      onSelect?: () => void;
      href?: string;
      /** For download links. */
      download?: boolean;
      danger?: boolean;
      disabled?: boolean;
    }
  | { type: "separator" }
  | { type: "label"; label: ReactNode };

/** Accessible menu button (WAI-ARIA menu pattern): arrows, Home/End, Escape, outside click. */
export function DropdownMenu({
  trigger,
  items,
  align = "end",
  className,
  triggerClassName,
  label,
}: {
  trigger: ReactNode;
  items: MenuItem[];
  align?: "start" | "end";
  className?: string;
  triggerClassName?: string;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLElement | null)[]>([]);
  const menuId = useId();

  const focusable = useCallback(
    () =>
      items
        .map((it, i) => ({ it, i }))
        .filter(({ it }) => (it.type ?? "item") === "item" && !("disabled" in it && it.disabled))
        .map(({ i }) => i),
    [items],
  );

  const focusAt = useCallback((idx: number | undefined) => {
    if (idx === undefined) return;
    itemRefs.current[idx]?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    requestAnimationFrame(() => focusAt(focusable()[0]));
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open, focusable, focusAt]);

  function close(returnFocus = true) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }

  function onMenuKey(e: KeyboardEvent) {
    const order = focusable();
    const current = order.indexOf(itemRefs.current.indexOf(document.activeElement as HTMLElement));
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusAt(order[(current + 1) % order.length]);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusAt(order[(current - 1 + order.length) % order.length]);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusAt(order[0]);
    } else if (e.key === "End") {
      e.preventDefault();
      focusAt(order[order.length - 1]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Tab") {
      close(false);
    }
  }

  return (
    <div ref={rootRef} className={cn("relative inline-block", className)}>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={triggerClassName}
      >
        {trigger}
      </button>
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          tabIndex={-1}
          onKeyDown={onMenuKey}
          className={cn(
            "absolute z-50 mt-1.5 min-w-52 overflow-hidden rounded-lg bg-bg p-1 shadow-overlay animate-fade-in",
            align === "end" ? "right-0" : "left-0",
          )}
        >
          {items.map((it, i) => {
            if (it.type === "separator")
              // biome-ignore lint/suspicious/noArrayIndexKey: static menu structure
              return <hr key={i} className="-mx-1 my-1 border-border" />;
            if (it.type === "label")
              return (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: static menu structure
                  key={i}
                  className="truncate px-2 pt-1.5 pb-1 text-xs text-fg-subtle"
                >
                  {it.label}
                </div>
              );
            const cls = cn(
              "flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left text-sm outline-none hover:bg-bg-muted focus-visible:bg-bg-muted",
              it.danger ? "text-danger-text" : "text-fg",
              it.disabled && "pointer-events-none opacity-50",
            );
            const body = (
              <>
                {it.icon ? (
                  <span className={cn("mt-0.5", it.danger ? "" : "text-fg-subtle")}>{it.icon}</span>
                ) : null}
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span>{it.label}</span>
                  {it.description ? (
                    <span className="text-xs text-fg-subtle">{it.description}</span>
                  ) : null}
                </span>
              </>
            );
            return it.href ? (
              <a
                // biome-ignore lint/suspicious/noArrayIndexKey: static menu structure
                key={i}
                ref={(el) => {
                  itemRefs.current[i] = el;
                }}
                role="menuitem"
                tabIndex={-1}
                href={it.href}
                download={it.download || undefined}
                aria-disabled={it.disabled || undefined}
                className={cls}
                onClick={() => {
                  it.onSelect?.();
                  close(false);
                }}
              >
                {body}
              </a>
            ) : (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: static menu structure
                key={i}
                ref={(el) => {
                  itemRefs.current[i] = el;
                }}
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={it.disabled}
                className={cls}
                onClick={() => {
                  close();
                  it.onSelect?.();
                }}
              >
                {body}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
