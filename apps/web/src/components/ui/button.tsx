import type { ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/cn";

/**
 * M3 common buttons. The variant names predate the M3 pass and map onto M3 types:
 *   primary → filled, secondary → filled tonal, outline → outlined, ghost → text
 *   (standard icon button at icon sizes), danger* → the same types in the error color,
 *   link → inline text link.
 */
export type ButtonVariant =
  | "primary"
  | "secondary"
  | "outline"
  | "ghost"
  | "danger"
  | "danger-outline"
  | "danger-ghost"
  | "link";
/** Sizes are complete: don't override height/width/text color through className (no class merging). */
export type ButtonSize = "sm" | "md" | "lg" | "icon" | "icon-sm" | "icon-xs";

const base =
  "state-layer inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full font-medium select-none disabled:pointer-events-none";

/* M3 disabled styles: container on-surface 12%, content on-surface 38%. */
const disabledFilled = "disabled:bg-on-surface/12 disabled:text-on-surface/38 disabled:shadow-none";
const disabledOutlined = "disabled:border-on-surface/12 disabled:text-on-surface/38";
const disabledText = "disabled:text-on-surface/38";

const variants: Record<ButtonVariant, string> = {
  primary: cn("bg-primary text-on-primary hover:shadow-elevation-1", disabledFilled),
  secondary: cn(
    "bg-secondary-container text-on-secondary-container hover:shadow-elevation-1",
    disabledFilled,
  ),
  outline: cn("border border-outline-variant text-on-surface-variant", disabledOutlined),
  ghost: cn("text-primary", disabledText),
  danger: cn("bg-error text-on-error hover:shadow-elevation-1", disabledFilled),
  "danger-outline": cn("border border-outline-variant text-error", disabledOutlined),
  "danger-ghost": cn("text-error", disabledText),
  link: cn(
    "h-auto! rounded-xs! bg-none! px-0! text-primary underline-offset-4 hover:underline",
    disabledText,
  ),
};

/* Ghost at icon sizes is an M3 standard icon button: neutral, not primary. */
const iconGhost = cn("text-on-surface-variant", disabledText);

/* M3 button heights: extra-small 32, small 40 (the default), medium 48 (lg). */
const sizes: Record<ButtonSize, string> = {
  sm: "h-8 px-3 text-label-large",
  md: "h-10 px-4 text-label-large",
  lg: "h-12 px-6 text-title-medium",
  icon: "h-10 w-10",
  "icon-sm": "h-8 w-8",
  "icon-xs": "h-7 w-7",
};

/** Class string for button-looking links (`<Link className={buttonClasses()}>`). */
export function buttonClasses(
  opts: { variant?: ButtonVariant; size?: ButtonSize; className?: string } = {},
): string {
  const variant = opts.variant ?? "primary";
  const size = opts.size ?? "md";
  const isIcon = size.startsWith("icon");
  return cn(
    base,
    variant === "ghost" && isIcon ? iconGhost : variants[variant],
    sizes[size],
    opts.className,
  );
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

export function Button({
  variant,
  size,
  loading,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonClasses({ variant, size, className })}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
}

/** M3 circular progress indicator (indeterminate). */
export function Spinner({ className }: { className?: string }) {
  return (
    <svg
      className={cn("h-4 w-4 shrink-0 animate-spin", className)}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
