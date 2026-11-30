"use client";

import { useState } from "react";
import { CheckIcon, CopyIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";

export function CopyCommand({ command, className }: { command: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      className={cn(
        "flex h-10 items-center gap-2.5 rounded-lg border border-border bg-code pr-1 pl-3.5 font-mono text-[13px]",
        className,
      )}
    >
      <span aria-hidden="true" className="text-fg-subtle select-none">
        $
      </span>
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-fg">{command}</code>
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
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-bg-muted hover:text-fg"
        aria-label={copied ? "Copied" : `Copy command: ${command}`}
        title={copied ? "Copied" : "Copy"}
      >
        {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
      </button>
    </div>
  );
}
