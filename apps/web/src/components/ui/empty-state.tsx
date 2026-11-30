import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Placeholder for empty lists: a short title, an optional hint and an optional action. */
export function EmptyState({
  title,
  children,
  action,
  className,
}: {
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-border-strong px-6 py-12 text-center",
        className,
      )}
    >
      <p className="text-[15px] font-medium text-fg">{title}</p>
      {children ? <div className="max-w-md text-sm text-fg-muted">{children}</div> : null}
      {action ? <div className="mt-3 flex w-full justify-center">{action}</div> : null}
    </div>
  );
}
