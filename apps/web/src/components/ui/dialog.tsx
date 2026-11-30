"use client";

import { type ReactNode, useEffect, useId, useRef } from "react";
import { cn } from "@/lib/cn";
import { XIcon } from "./icons";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
}

/**
 * M3 basic dialog built on the native <dialog> element: `showModal()` gives focus trapping, inert
 * background, Escape to close and top-layer rendering without any dependency. Dialogs with a
 * `footer` follow M3 (actions only, aligned to the end); dialogs whose actions live in their
 * body keep a close icon button.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop click is a pointer shortcut; Escape (native cancel) is the keyboard path
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onClose={() => onOpenChange(false)}
      onCancel={() => onOpenChange(false)}
      onClick={(e) => {
        // Click on the backdrop (the dialog element itself, outside the panel) closes.
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
      className={cn(
        "m-auto w-[min(30rem,calc(100vw-2rem))] rounded-xl border-0 bg-surface-container-high p-0 text-on-surface shadow-elevation-3 backdrop:bg-scrim/32 open:animate-fade-in",
        className,
      )}
    >
      {open ? (
        <div className="flex max-h-[85dvh] flex-col">
          <div className="flex items-start justify-between gap-4 px-6 pt-6">
            <div className="flex flex-col gap-4">
              <h2 id={titleId} className="text-headline-small">
                {title}
              </h2>
              {description ? (
                <p id={descId} className="text-body-medium text-on-surface-variant">
                  {description}
                </p>
              ) : null}
            </div>
            {footer ? null : (
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="state-layer -mt-2 -mr-3 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-on-surface-variant"
                aria-label="Close dialog"
              >
                <XIcon className="h-5 w-5" />
              </button>
            )}
          </div>
          <div className="overflow-y-auto px-6 pt-4 pb-6">{children}</div>
          {footer ? (
            <div className="flex flex-wrap items-center justify-end gap-2 px-6 pb-6">{footer}</div>
          ) : null}
        </div>
      ) : null}
    </dialog>
  );
}
