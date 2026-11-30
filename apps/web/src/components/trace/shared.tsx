"use client";

import { createContext, type ReactNode, useState } from "react";
import { ChevronRightIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { formatDuration } from "@/lib/format";
import { hasPlaceholderOf } from "@/lib/placeholders";
import { Markdown } from "./markdown";
import { useReveal } from "./reveal";

/**
 * How tool calls open:
 * - "default": each kind decides (todo lists and questions open, everything else closed);
 * - "expanded" / "collapsed": the viewer's toggle forces every tool call open or closed.
 */
export type ToolsMode = "default" | "expanded" | "collapsed";

export interface ViewerPrefs {
  tools: ToolsMode;
  expandReasoning: boolean;
  /** Bumped when the user toggles "expand/collapse all" so <details> remount with new defaults. */
  version: number;
}

export const ViewerPrefsContext = createContext<ViewerPrefs>({
  tools: "default",
  expandReasoning: false,
  version: 0,
});

/** Text longer than this is cut in the viewer (the download has everything). */
export const MAX_INLINE_CHARS = 200_000;

export function clip(text: string): { text: string; clipped: number } {
  if (text.length <= MAX_INLINE_CHARS) return { text, clipped: 0 };
  return { text: text.slice(0, MAX_INLINE_CHARS), clipped: text.length - MAX_INLINE_CHARS };
}

export function ClippedNote({ clipped }: { clipped: number }) {
  if (clipped <= 0) return null;
  return (
    <p className="text-xs text-fg-subtle">
      …{clipped.toLocaleString("en-US")} more characters (download the trace for the full output)
    </p>
  );
}

export function Chevron() {
  return (
    <ChevronRightIcon className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-150 group-open:rotate-90" />
  );
}

export function Offset({ t }: { t?: number | null }) {
  if (t === null || t === undefined) return null;
  return (
    <span className="font-mono text-[11px] text-fg-subtle tabular-nums" title="Time since start">
      +{formatDuration(t)}
    </span>
  );
}

export function OmittedImage({ mime }: { mime: string | null }) {
  return (
    <span className="my-1 inline-flex items-center gap-1.5 rounded-md border border-dashed border-border-strong px-2 py-1 text-xs text-fg-subtle">
      Image omitted{mime ? ` (${mime})` : ""} — images are never uploaded
    </span>
  );
}

/** Small uppercase-free caption above a block inside a tool call ("Prompt", "Result"…). */
export function SectionLabel({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-xs text-fg-subtle">
      <span className="font-medium">{children}</span>
      {extra}
    </div>
  );
}

const CLAMP_CHARS = 1_200;
const CLAMP_LINES = 18;

/** Markdown in a bordered box; long text starts clamped with a "Show more" toggle. */
export function ClampedMarkdown({ text, className }: { text: string; className?: string }) {
  const { text: shown, clipped } = clip(text);
  const long =
    shown.length > CLAMP_CHARS || shown.split("\n", CLAMP_LINES + 1).length > CLAMP_LINES;
  const [open, setOpen] = useState(false);
  useReveal((category) => {
    if (long && hasPlaceholderOf(shown, category)) setOpen(true);
  });
  const clamped = long && !open;
  return (
    <div className={cn("overflow-hidden rounded-md border border-border bg-bg", className)}>
      <div className={cn("relative px-3 py-2.5", clamped && "max-h-[18rem] overflow-hidden")}>
        <Markdown text={shown} />
        {clamped ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-bg to-transparent"
          />
        ) : null}
      </div>
      {long ? (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex w-full items-center justify-center border-t border-border py-1.5 text-xs font-medium text-fg-muted transition-colors hover:bg-bg-muted hover:text-fg"
        >
          {open ? "Show less" : "Show more"}
        </button>
      ) : null}
      {clipped > 0 ? (
        <div className="border-t border-border px-3 py-1.5">
          <ClippedNote clipped={clipped} />
        </div>
      ) : null}
    </div>
  );
}
