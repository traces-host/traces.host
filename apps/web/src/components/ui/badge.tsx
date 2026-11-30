import type { HTMLAttributes } from "react";
import { cn } from "@/lib/cn";

export type BadgeTone = "neutral" | "accent" | "danger" | "warn" | "info" | "success" | "outline";

/* Static label styled after a compact M3 chip: small shape, label type, container colors. */
const tones: Record<BadgeTone, string> = {
  neutral: "bg-surface-container-high text-on-surface-variant",
  accent: "bg-primary-container text-on-primary-container",
  danger: "bg-error-container text-on-error-container",
  warn: "bg-warning-container text-on-warning-container",
  info: "bg-info-container text-on-info-container",
  success: "bg-success-container text-on-success-container",
  outline: "text-on-surface-variant shadow-[inset_0_0_0_1px_var(--md-outline-variant)]",
};

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

export function Badge({ tone = "neutral", className, ...rest }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex h-6 max-w-full shrink-0 items-center gap-1 truncate rounded-sm px-2 text-label-medium",
        tones[tone],
        className,
      )}
      {...rest}
    />
  );
}
