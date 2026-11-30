import type {
  InputHTMLAttributes,
  LabelHTMLAttributes,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from "react";
import { cn } from "@/lib/cn";
import { ChevronDownIcon } from "./icons";

/*
 * M3 outlined text field at dense height (40px): extra-small shape, outline-colored border that
 * darkens on hover and becomes a 2px primary border on focus (drawn with an inset shadow so the
 * text doesn't shift). Error state uses the error color.
 */
const field =
  "w-full rounded-xs border border-outline bg-transparent px-3 text-body-large text-on-surface placeholder:text-on-surface-subtle transition-[border-color,box-shadow] hover:border-on-surface focus-visible:border-primary focus-visible:shadow-[inset_0_0_0_1px_var(--md-primary)] focus-visible:outline-none disabled:cursor-not-allowed disabled:border-on-surface/12 disabled:text-on-surface/38 aria-invalid:border-error aria-invalid:focus-visible:shadow-[inset_0_0_0_1px_var(--md-error)]";

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(field, "h-10", className)} {...rest} />;
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(field, "min-h-24 py-2", className)} {...rest} />;
}

/** Native select (accessible by default), styled as an M3 outlined field. */
export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <div className={cn("relative", className)}>
      <select className={cn(field, "h-10 cursor-pointer appearance-none pr-9")} {...rest}>
        {children}
      </select>
      <ChevronDownIcon className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-on-surface-variant" />
    </div>
  );
}

export function Label({ className, ...rest }: LabelHTMLAttributes<HTMLLabelElement>) {
  // biome-ignore lint/a11y/noLabelWithoutControl: callers pass htmlFor or nest the control
  return <label className={cn("text-label-large text-on-surface-variant", className)} {...rest} />;
}

export function Checkbox({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      type="checkbox"
      className={cn(
        "h-[18px] w-[18px] shrink-0 cursor-pointer rounded-[2px] accent-[var(--md-primary)]",
        className,
      )}
      {...rest}
    />
  );
}

/** Label + control + supporting text, stacked (M3 outlined field with the label above). */
export function Field({
  label,
  htmlFor,
  hint,
  className,
  children,
}: {
  label: React.ReactNode;
  htmlFor: string;
  hint?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint ? <FieldHint>{hint}</FieldHint> : null}
    </div>
  );
}

export function FieldHint({ className, ...rest }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn("text-body-small text-on-surface-variant", className)} {...rest} />;
}
