import type { ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/cn";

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
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-[color,background-color,border-color,box-shadow] duration-100 select-none disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

const variants: Record<ButtonVariant, string> = {
  primary:
    "bg-accent text-accent-fg hover:bg-accent-hover shadow-[inset_0_1px_0_rgb(255_255_255/0.12)]",
  secondary: "bg-bg-muted text-fg hover:bg-bg-inset",
  outline:
    "border border-border bg-bg text-fg shadow-[0_1px_1px_rgb(0_0_0/0.03)] hover:border-border-strong hover:bg-bg-subtle",
  ghost: "text-fg-muted hover:bg-bg-muted hover:text-fg",
  danger: "bg-danger text-white hover:bg-danger/90",
  "danger-outline":
    "border border-border bg-bg text-danger-text shadow-[0_1px_1px_rgb(0_0_0/0.03)] hover:border-danger/40 hover:bg-danger-subtle",
  "danger-ghost": "text-danger-text hover:bg-danger-subtle",
  link: "h-auto! px-0! text-accent-text underline-offset-4 hover:underline",
};

const sizes: Record<ButtonSize, string> = {
  sm: "h-8 px-2.5 text-[13px]",
  md: "h-9 px-3.5 text-sm",
  lg: "h-10 px-4.5 text-sm",
  icon: "h-9 w-9",
  "icon-sm": "h-8 w-8",
  "icon-xs": "h-7 w-7",
};

/** Class string for button-looking links (`<Link className={buttonClasses()}>`). */
export function buttonClasses(
  opts: { variant?: ButtonVariant; size?: ButtonSize; className?: string } = {},
): string {
  return cn(base, variants[opts.variant ?? "primary"], sizes[opts.size ?? "md"], opts.className);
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
