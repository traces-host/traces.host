import type { HTMLAttributes } from "react";
import { cn } from "@/lib/cn";

export type BadgeTone = "neutral" | "accent" | "danger" | "warn" | "info" | "success" | "outline";

const tones: Record<BadgeTone, string> = {
  neutral: "bg-bg-muted text-fg-muted",
  accent: "bg-accent-subtle text-accent-text",
  danger: "bg-danger-subtle text-danger-text",
  warn: "bg-warn-subtle text-warn-text",
  info: "bg-info-subtle text-info-text",
  success: "bg-success-subtle text-success-text",
  outline: "text-fg-muted shadow-[inset_0_0_0_1px_var(--border-strong)]",
};

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

export function Badge({ tone = "neutral", className, ...rest }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex h-5 max-w-full shrink-0 items-center gap-1 truncate rounded-[5px] px-1.5 text-xs font-medium",
        tones[tone],
        className,
      )}
      {...rest}
    />
  );
}
