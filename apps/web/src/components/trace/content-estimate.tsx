import type { ContentEstimate } from "@traces-host/api-contract";
import { SIGNAL_LABELS, type SignalCode } from "@traces-host/quality";
import { cn } from "@/lib/cn";
import { formatQuality } from "@/lib/format";

/** Signals whose effect is too small to be worth a line. */
const MIN_IMPACT = 0.05;

export function signalLabel(code: string): string {
  return SIGNAL_LABELS[code as SignalCode] ?? code.replace(/_/g, " ");
}

/** The signals worth showing, strongest effect first. */
export function visibleSignals(estimate: ContentEstimate): ContentEstimate["signals"] {
  return estimate.signals
    .filter((s) => Math.abs(s.impact) >= MIN_IMPACT)
    .sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact));
}

export function contentEstimateSummary(estimate: ContentEstimate): string {
  return `${formatQuality(estimate.score)} · ${formatQuality(estimate.confidence)} confidence`;
}

/**
 * What the content-based quality estimate found (tests after edits, loops, corrections …).
 * Purely presentational, so it renders in server and client components alike.
 */
export function ContentSignalList({
  estimate,
  className,
}: {
  estimate: ContentEstimate;
  className?: string;
}) {
  const signals = visibleSignals(estimate);
  if (signals.length === 0) {
    return <p className={cn("text-fg-subtle", className)}>Nothing stood out either way.</p>;
  }
  return (
    <ul className={cn("flex flex-col gap-2", className)}>
      {signals.map((s) => {
        const positive = s.impact > 0;
        return (
          <li key={s.code} className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className={cn(
                "mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full",
                positive ? "bg-success" : "bg-danger",
              )}
            />
            <span className="min-w-0 text-fg-muted">
              <span className="sr-only">{positive ? "Positive: " : "Negative: "}</span>
              <span className="text-fg">{signalLabel(s.code)}</span>
              {s.detail ? <span className="break-words">: {s.detail}</span> : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
