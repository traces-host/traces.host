import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { AlertIcon, CircleCheckIcon, CircleXIcon, InfoIcon } from "./icons";

export type CalloutTone = "neutral" | "info" | "warn" | "danger" | "success";

const tones: Record<CalloutTone, { box: string; icon: string; Icon: typeof InfoIcon }> = {
  neutral: {
    box: "border-border bg-bg-subtle text-fg-muted",
    icon: "text-fg-subtle",
    Icon: InfoIcon,
  },
  info: { box: "border-info/20 bg-info-subtle text-info-text", icon: "text-info", Icon: InfoIcon },
  warn: { box: "border-warn/25 bg-warn-subtle text-warn-text", icon: "text-warn", Icon: AlertIcon },
  danger: {
    box: "border-danger/20 bg-danger-subtle text-danger-text",
    icon: "text-danger",
    Icon: CircleXIcon,
  },
  success: {
    box: "border-success/20 bg-success-subtle text-success-text",
    icon: "text-success",
    Icon: CircleCheckIcon,
  },
};

/** Inline notice: an icon, an optional bold title and a body. */
export function Callout({
  tone = "neutral",
  title,
  children,
  icon,
  role = "status",
  className,
}: {
  tone?: CalloutTone;
  title?: ReactNode;
  children?: ReactNode;
  icon?: ReactNode;
  role?: "status" | "alert" | "note";
  className?: string;
}) {
  const t = tones[tone];
  return (
    <div
      role={role}
      className={cn("flex gap-3 rounded-lg border px-4 py-3 text-sm leading-6", t.box, className)}
    >
      <span className={cn("mt-1", t.icon)}>{icon ?? <t.Icon />}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {title ? <p className="font-medium">{title}</p> : null}
        {children ? <div className="flex flex-col gap-1.5">{children}</div> : null}
      </div>
    </div>
  );
}
