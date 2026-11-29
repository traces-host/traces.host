import type { HTMLAttributes } from "react";
import { cn } from "@/lib/cn";

export type BadgeTone = "neutral" | "accent" | "danger" | "warn" | "info" | "success" | "outline";

const tones: Record<BadgeTone, string> = {
  neutral: "bg-bg-muted text-fg-muted border-transparent",
  accent: "bg-accent-subtle text-accent-text border-transparent",
  danger: "bg-danger-subtle text-danger-text border-transparent",
  warn: "bg-warn-subtle text-warn-text border-transparent",
  info: "bg-info-subtle text-info-text border-transparent",
  success: "bg-success-subtle text-success-text border-transparent",
  outline: "bg-transparent text-fg-muted border-border-strong",
};

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

export function Badge({ tone = "neutral", className, ...rest }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1 truncate rounded-md border px-1.5 py-0.5 text-xs font-medium leading-4",
        tones[tone],
        className,
      )}
      {...rest}
    />
  );
}
