import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/**
 * M3 empty state: an optional icon, a headline, supporting text and an optional action, on a
 * low-emphasis surface container.
 */
export function EmptyState({
  title,
  children,
  action,
  icon,
  className,
}: {
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-2 rounded-lg bg-surface-container-low px-6 py-12 text-center",
        className,
      )}
    >
      {icon ? (
        <span className="mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-surface-container-highest text-on-surface-variant [&>svg]:h-6 [&>svg]:w-6">
          {icon}
        </span>
      ) : null}
      <p className="text-title-medium text-on-surface">{title}</p>
      {children ? (
        <div className="max-w-md text-body-medium text-on-surface-variant">{children}</div>
      ) : null}
      {action ? <div className="mt-4 flex w-full justify-center">{action}</div> : null}
    </div>
  );
}
