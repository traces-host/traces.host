import { type ReactNode, useId } from "react";
import { cn } from "@/lib/cn";

/**
 * CSS-only tooltip (hover and keyboard focus), linked with aria-describedby.
 * Works in server components; the trigger should be focusable for keyboard users.
 */
export function Tooltip({
  content,
  children,
  side = "top",
  className,
}: {
  content: ReactNode;
  children: ReactNode;
  side?: "top" | "bottom";
  className?: string;
}) {
  const id = useId();
  return (
    <span className={cn("group/tt relative inline-flex", className)} aria-describedby={id}>
      {children}
      <span
        role="tooltip"
        id={id}
        className={cn(
          "pointer-events-none invisible absolute left-1/2 z-50 w-max max-w-64 -translate-x-1/2 rounded-md bg-fg px-2 py-1 text-xs leading-4 font-normal text-bg opacity-0 shadow-overlay transition-opacity duration-100 group-hover/tt:visible group-hover/tt:opacity-100 group-focus-within/tt:visible group-focus-within/tt:opacity-100",
          side === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5",
        )}
      >
        {content}
      </span>
    </span>
  );
}
