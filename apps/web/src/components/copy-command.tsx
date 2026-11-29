"use client";

import { useState } from "react";
import { cn } from "@/lib/cn";

export function CopyCommand({ command, className }: { command: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      className={cn(
        "flex items-center gap-2 rounded-xl border border-border bg-code py-1.5 pr-1.5 pl-4 font-mono text-sm shadow-card",
        className,
      )}
    >
      <span aria-hidden="true" className="text-fg-subtle select-none">
        $
      </span>
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap">{command}</code>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(command);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {
            /* ignore */
          }
        }}
        className="shrink-0 rounded-lg border border-border bg-bg px-2.5 py-1 font-sans text-xs text-fg-muted hover:text-fg"
        aria-label={`Copy command: ${command}`}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
