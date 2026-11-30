import { Fragment } from "react";
import { cn } from "@/lib/cn";
import {
  categoryLabel,
  categoryTone,
  type RedactionSegment,
  splitPlaceholders,
} from "@/lib/placeholders";

const toneClasses = {
  danger: "bg-error-container text-error ring-error/20",
  warn: "bg-warning-container text-warning ring-warning/25",
  info: "bg-info-container text-info ring-info/20",
  neutral: "bg-surface-container text-on-surface-variant ring-outline",
} as const;

/**
 * A redaction placeholder rendered as a chip. The original placeholder text stays in the DOM
 * (visually compact) so copy/paste and text selection keep the exact placeholder.
 */
export function RedactionChip({
  segment,
  highlight = false,
}: {
  segment: RedactionSegment;
  highlight?: boolean;
}) {
  const tone = categoryTone(segment.category);
  const label = categoryLabel(segment.category);
  const title = `Redacted ${label}${segment.detail ? ` (${segment.detail})` : ""}${
    segment.index !== null ? ` #${segment.index}` : ""
  }`;
  return (
    <span
      title={title}
      data-redaction={segment.category}
      className={cn(
        "mx-px inline-flex items-baseline rounded-xs px-1 py-px align-baseline font-mono text-[0.8em] leading-tight ring-1 ring-inset whitespace-nowrap",
        toneClasses[tone],
        highlight && "outline-2 outline-offset-1 outline-warning",
      )}
    >
      <span className="sr-only">{title}: </span>
      <span>{segment.value}</span>
    </span>
  );
}

/** Plain text with redaction placeholders turned into chips (whitespace preserved by caller). */
export function RichText({ text, highlight }: { text: string; highlight?: boolean }) {
  const segments = splitPlaceholders(text);
  if (segments.length === 1 && segments[0]!.type === "text") return <>{text}</>;
  return (
    <>
      {segments.map((s, i) =>
        s.type === "text" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and static
          <Fragment key={i}>{s.value}</Fragment>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and static
          <RedactionChip key={i} segment={s} highlight={highlight} />
        ),
      )}
    </>
  );
}
