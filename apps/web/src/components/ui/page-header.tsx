import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Page title block (M3 headline-medium): optional eyebrow (breadcrumb), title, description and right-aligned actions. */
export function PageHeader({
  title,
  description,
  eyebrow,
  actions,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  eyebrow?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("flex flex-wrap items-end gap-x-6 gap-y-4", className)}>
      <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1.5">
        {eyebrow ? <div className="text-label-large text-on-surface-variant">{eyebrow}</div> : null}
        <h1 className="text-headline-medium">{title}</h1>
        {description ? (
          <p className="max-w-2xl text-body-large text-on-surface-variant">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

/** Section heading inside a page (M3 title-large h2 + optional description and actions). */
export function SectionHeader({
  id,
  title,
  description,
  actions,
  className,
}: {
  id?: string;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-end justify-between gap-x-4 gap-y-2", className)}>
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={id} className="text-title-large">
          {title}
        </h2>
        {description ? (
          <p className="text-body-medium text-on-surface-variant">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
    </div>
  );
}
