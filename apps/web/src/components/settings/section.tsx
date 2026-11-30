import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Settings block: title + description on the left, controls on the right (stacked on mobile). */
export function SettingsSection({
  id,
  title,
  description,
  children,
  className,
}: {
  id: string;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-labelledby={id}
      className={cn(
        "grid gap-4 border-t border-outline-variant pt-8 first:border-t-0 first:pt-0 md:grid-cols-[15rem_minmax(0,1fr)] md:gap-10",
        className,
      )}
    >
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-title-medium">
          {title}
        </h2>
        {description ? (
          <div className="text-body-medium text-on-surface-variant">{description}</div>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  );
}
