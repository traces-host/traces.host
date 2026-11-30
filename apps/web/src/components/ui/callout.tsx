import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { AlertIcon, CircleCheckIcon, CircleXIcon, InfoIcon } from "./icons";

export type CalloutTone = "neutral" | "info" | "warn" | "danger" | "success";

/* M3 container colors: no border, the tone's container fill with its on-container text. */
const tones: Record<CalloutTone, { box: string; icon: string; Icon: typeof InfoIcon }> = {
  neutral: {
    box: "bg-surface-container-high text-on-surface-variant",
    icon: "text-on-surface-variant",
    Icon: InfoIcon,
  },
  info: { box: "bg-info-container text-on-info-container", icon: "text-info", Icon: InfoIcon },
  warn: {
    box: "bg-warning-container text-on-warning-container",
    icon: "text-warning",
    Icon: AlertIcon,
  },
  danger: {
    box: "bg-error-container text-on-error-container",
    icon: "text-error",
    Icon: CircleXIcon,
  },
  success: {
    box: "bg-success-container text-on-success-container",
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
      className={cn("flex gap-3 rounded-md px-4 py-3 text-body-medium", t.box, className)}
    >
      <span className={cn("mt-0.5", t.icon)}>{icon ?? <t.Icon />}</span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {title ? <p className="text-title-small">{title}</p> : null}
        {children ? <div className="flex flex-col gap-1.5">{children}</div> : null}
      </div>
    </div>
  );
}
