"use client";

import {
  type CSSProperties,
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ThemedToken } from "shiki/core";
import { CheckIcon, CopyIcon } from "@/components/ui/icons";
import { cn } from "@/lib/cn";
import { highlight, resolveLang } from "@/lib/highlighter";
import { hasPlaceholderOf, segmentTokens } from "@/lib/placeholders";
import { RedactionChip, RichText } from "./redaction-chip";
import { useReveal } from "./reveal";

/** Number of lines in `text` (a trailing newline doesn't start a new line). */
export function countLines(text: string): number {
  if (text === "") return 0;
  let n = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++;
  return text.endsWith("\n") ? n - 1 : n;
}

/** The first `n` lines of `text`. */
export function firstLines(text: string, n: number): string {
  let idx = -1;
  for (let i = 0; i < n; i++) {
    idx = text.indexOf("\n", idx + 1);
    if (idx === -1) return text;
  }
  return text.slice(0, idx);
}

/** Lines shown beyond `previewLines` before the block bothers collapsing at all. */
const PREVIEW_SLACK = 4;

/**
 * Code with lazy Shiki highlighting: renders plain text immediately, highlights once the block
 * scrolls near the viewport. Redaction placeholders inside code still render as chips.
 *
 * - `startLine` adds a line-number gutter (numbers are CSS-generated, so copy/paste skips them).
 * - `previewLines` shows only the first lines of long code with a "Show all N lines" toggle,
 *   instead of a nested scroll area.
 */
export const CodeBlock = memo(function CodeBlock({
  code,
  lang,
  className,
  maxHeight = "28rem",
  wrap = false,
  label,
  startLine = null,
  previewLines,
  headerExtra,
}: {
  code: string;
  lang?: string | null;
  className?: string;
  maxHeight?: string;
  wrap?: boolean;
  label?: ReactNode;
  startLine?: number | null;
  previewLines?: number;
  /** Rendered in the header next to the copy button. */
  headerExtra?: ReactNode;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const [tokens, setTokens] = useState<ThemedToken[][] | null>(null);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const resolved = resolveLang(lang);
  const total = useMemo(() => countLines(code), [code]);
  const collapsible = previewLines !== undefined && total > previewLines + PREVIEW_SLACK;
  const collapsed = collapsible && !expanded;
  const shown = useMemo(
    () => (collapsed ? firstLines(code, previewLines!) : code),
    [code, collapsed, previewLines],
  );
  // Redaction navigation: expand when a matching placeholder is past the preview.
  useReveal((category) => {
    if (
      collapsible &&
      hasPlaceholderOf(code.slice(firstLines(code, previewLines!).length), category)
    )
      setExpanded(true);
  });
  // Collapsible blocks grow with their content; only very long expanded output scrolls.
  const height = collapsible ? (expanded && total > 400 ? "48rem" : undefined) : maxHeight;

  useEffect(() => {
    setTokens(null);
    if (!resolved || !ref.current) return;
    let cancelled = false;
    const el = ref.current;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        highlight(shown, resolved)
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
  }, [shown, resolved]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }

  const lastLine = startLine === null ? 0 : startLine + Math.max(countLines(shown), 1) - 1;
  const gutter =
    startLine === null
      ? undefined
      : ({ "--ln-w": `${String(lastLine).length}ch` } as CSSProperties);

  return (
    <div
      className={cn(
        "group/code relative overflow-hidden rounded-md border border-border bg-code",
        className,
      )}
    >
      {label || resolved || headerExtra ? (
        <div className="flex h-8 items-center justify-between gap-2 border-b border-border pr-1 pl-3 text-xs text-fg-subtle">
          <span className="min-w-0 truncate font-mono">{label ?? resolved}</span>
          <span className="flex shrink-0 items-center gap-2">
            {headerExtra}
            <CopyButton copied={copied} onCopy={copy} />
          </span>
        </div>
      ) : (
        <CopyButton
          copied={copied}
          onCopy={copy}
          className="absolute top-1 right-1 z-10 bg-code opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100"
        />
      )}
      <pre
        ref={ref}
        className={cn(
          "overflow-auto px-3 py-2.5 font-mono text-[12.5px] leading-5",
          wrap ? "break-words whitespace-pre-wrap" : "whitespace-pre",
          startLine !== null && "code-ln",
        )}
        style={{ maxHeight: height, ...gutter }}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region must be keyboard reachable
        tabIndex={0}
      >
        <code>
          {tokens ? (
            tokens.map((line, i) => (
              <Line
                // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
                key={i}
                n={startLine === null ? null : startLine + i}
                last={i === tokens.length - 1}
              >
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
              </Line>
            ))
          ) : startLine !== null ? (
            shown.split("\n").map((text, i, all) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
              <Line key={i} n={startLine + i} last={i === all.length - 1}>
                <RichText text={text} />
              </Line>
            ))
          ) : (
            <RichText text={shown} />
          )}
        </code>
      </pre>
      {collapsible ? (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          aria-expanded={expanded}
          className="flex w-full items-center justify-center gap-1 border-t border-border py-1.5 text-xs font-medium text-fg-muted transition-colors hover:bg-bg-muted hover:text-fg"
        >
          {expanded ? "Show fewer lines" : `Show all ${total.toLocaleString("en-US")} lines`}
        </button>
      ) : null}
    </div>
  );
});

function Line({ n, last, children }: { n: number | null; last: boolean; children: ReactNode }) {
  return (
    <span className={n === null ? undefined : "code-line"} data-ln={n ?? undefined}>
      {children}
      {last ? null : "\n"}
    </span>
  );
}

export function CopyButton({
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
        "inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-fg-subtle transition-[color,opacity] hover:text-fg",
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
