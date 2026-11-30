import type { HTMLAttributes } from "react";
import { cn } from "@/lib/cn";

/** M3 card types (medium shape, 12px). */
export type CardVariant = "outlined" | "filled" | "elevated";

const cardVariants: Record<CardVariant, string> = {
  outlined: "border border-outline-variant bg-surface",
  filled: "bg-surface-container-highest",
  elevated: "bg-surface-container-low shadow-elevation-1",
};

/** Class string for card-looking elements that aren't a plain div (links, list containers). */
export function cardClasses(
  opts: { variant?: CardVariant; interactive?: boolean; className?: string } = {},
): string {
  return cn(
    "rounded-md",
    cardVariants[opts.variant ?? "outlined"],
    opts.interactive && "state-layer",
    opts.className,
  );
}

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  variant?: CardVariant;
}

export function Card({ variant, className, ...rest }: CardProps) {
  return <div className={cardClasses({ variant, className })} {...rest} />;
}

export function CardHeader({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1 px-4 pt-4 pb-3", className)} {...rest} />;
}

export function CardTitle({ className, ...rest }: HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn("text-title-medium", className)} {...rest} />;
}

export function CardDescription({ className, ...rest }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn("text-body-medium text-on-surface-variant", className)} {...rest} />;
}

export function CardContent({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("px-4 pb-4", className)} {...rest} />;
}

/** Actions row; M3 cards keep actions inside the card surface, aligned to the end. */
export function CardFooter({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("flex items-center justify-end gap-2 px-4 pt-2 pb-4", className)}
      {...rest}
    />
  );
}
