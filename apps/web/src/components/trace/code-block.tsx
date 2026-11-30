"use client";

import { type CSSProperties, memo, useEffect, useRef, useState } from "react";
import type { ThemedToken } from "shiki/core";
import { CheckIcon, CopyIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { highlight, resolveLang } from "@/lib/highlighter";
import { segmentTokens } from "@/lib/placeholders";
import { RedactionChip, RichText } from "./redaction-chip";

/**
 * Code with lazy Shiki highlighting: renders plain text immediately, highlights once the block
 * scrolls near the viewport. Redaction placeholders inside code still render as chips.
 */
export const CodeBlock = memo(function CodeBlock({
  code,
  lang,
  className,
  maxHeight = "28rem",
  wrap = false,
  label,
}: {
  code: string;
  lang?: string | null;
  className?: string;
  maxHeight?: string;
  wrap?: boolean;
  label?: string;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const [tokens, setTokens] = useState<ThemedToken[][] | null>(null);
  const [copied, setCopied] = useState(false);
  const resolved = resolveLang(lang);

  useEffect(() => {
    setTokens(null);
    if (!resolved || !ref.current) return;
    let cancelled = false;
    const el = ref.current;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        highlight(code, resolved)
          .then((t) => {
            if (!cancelled) setTokens(t);
          })
          .catch(() => {});
      },
      { rootMargin: "400px" },
    );
    io.observe(el);
    return () => {
      cancelled = true;
      io.disconnect();
    };
  }, [code, resolved]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }

  return (
    <div
      className={cn(
        "group/code relative overflow-hidden rounded-sm border border-outline-variant bg-surface-container-low",
        className,
      )}
    >
      {label || resolved ? (
        <div className="flex h-8 items-center justify-between gap-2 border-b border-outline-variant pr-1 pl-3 text-body-small text-on-surface-subtle">
          <span className="truncate font-mono">{label ?? resolved}</span>
          <CopyButton copied={copied} onCopy={copy} />
        </div>
      ) : (
        <CopyButton
          copied={copied}
          onCopy={copy}
          className="absolute top-1 right-1 bg-surface-container-low opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100"
        />
      )}
      <pre
        ref={ref}
        className={cn(
          "overflow-auto px-3 py-2.5 font-mono text-[12.5px] leading-5",
          wrap ? "break-words whitespace-pre-wrap" : "whitespace-pre",
        )}
        style={{ maxHeight }}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region must be keyboard reachable
        tabIndex={0}
      >
        <code>
          {tokens ? (
            tokens.map((line, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
              <span key={i}>
                {segmentTokens(line).map((piece, j) =>
                  piece.type === "token" ? (
                    <span
                      // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional
                      key={j}
                      className="shiki-token"
                      style={tokenStyle(piece.token)}
                    >
                      {piece.content}
                    </span>
                  ) : (
                    // biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional
                    <RedactionChip key={j} segment={piece.segment} />
                  ),
                )}
                {i < tokens.length - 1 ? "\n" : null}
              </span>
            ))
          ) : (
            <RichText text={code} />
          )}
        </code>
      </pre>
    </div>
  );
});

function CopyButton({
  copied,
  onCopy,
  className,
}: {
  copied: boolean;
  onCopy: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onCopy}
      className={cn(
        "state-layer inline-flex h-6 items-center gap-1 rounded-full px-2 text-label-medium text-on-surface-variant hover:text-on-surface",
        className,
      )}
      aria-label={copied ? "Copied" : "Copy code"}
    >
      {copied ? <CheckIcon className="h-3.5 w-3.5" /> : <CopyIcon className="h-3.5 w-3.5" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

function tokenStyle(t: ThemedToken): CSSProperties | undefined {
  const s = t.htmlStyle;
  if (!s) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(s)) {
    if (k.startsWith("--shiki-")) out[k] = v;
  }
  if (t.fontStyle && t.fontStyle & 1) out.fontStyle = "italic";
  if (t.fontStyle && t.fontStyle & 2) out.fontWeight = "600";
  return out as CSSProperties;
}
