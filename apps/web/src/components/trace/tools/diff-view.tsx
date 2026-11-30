"use client";

import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/cn";
import { type DiffLine, diffToText, type FoldedLine, foldContext } from "@/lib/diff";
import { hasPlaceholderOf } from "@/lib/placeholders";
import type { FileDiff } from "@/lib/tool-view";
import { guessLanguage } from "@/lib/trace-rows";
import { CodeBlock, CopyButton } from "../code-block";
import { RichText } from "../redaction-chip";
import { useReveal } from "../reveal";

/** Rows rendered before a long diff collapses behind "Show all". */
const PREVIEW_ROWS = 60;
/** Extra rows allowed before a diff collapses (collapsing to hide a handful isn't worth it). */
const PREVIEW_SLACK = 10;

/**
 * What to open so every placeholder of `category` in a diff is on the page: the folds holding
 * one, and "Show all" when one sits past the preview (exported for tests).
 */
export function diffReveal(
  folded: readonly FoldedLine[],
  openFolds: ReadonlySet<number>,
  category: string | null,
): { folds: Set<number>; showAll: boolean } {
  const matches = (l: DiffLine) => l.type !== "hunk" && hasPlaceholderOf(l.text, category);
  const folds = new Set(openFolds);
  let row = 0;
  let lastMatch = -1;
  folded.forEach((l, i) => {
    if (l.type === "fold") {
      if (l.lines.some(matches)) folds.add(i);
      if (folds.has(i)) {
        for (const inner of l.lines) {
          if (matches(inner)) lastMatch = row;
          row++;
        }
      } else row++;
    } else {
      if (matches(l)) lastMatch = row;
      row++;
    }
  });
  const collapsible = row > PREVIEW_ROWS + PREVIEW_SLACK;
  return { folds, showAll: collapsible && lastMatch >= PREVIEW_ROWS };
}

/** `+12 −4` in the diff colors (used in tool headers and file headers). */
export function DiffStat({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) return null;
  return (
    <span className="font-mono text-xs tabular-nums" title={`${added} added, ${removed} removed`}>
      {added > 0 ? <span className="text-success-text">+{added}</span> : null}
      {added > 0 && removed > 0 ? " " : null}
      {removed > 0 ? <span className="text-danger-text">−{removed}</span> : null}
    </span>
  );
}

const OP_LABEL = { add: "New file", delete: "Deleted", update: null } as const;

/**
 * One file's changes as a unified diff: tinted added/removed lines, unchanged runs folded, and
 * line numbers when the source diff had them. Too-large diffs fall back to before/after blocks.
 */
export function FileDiffView({ file }: { file: FileDiff }) {
  const lang = guessLanguage({ path: file.path ?? file.moveTo });
  const prose = lang === "markdown" || lang === "text";
  const [copied, setCopied] = useState(false);

  if (!file.lines) {
    return (
      <div className="grid gap-2">
        <FileHeaderText file={file} />
        <p className="text-xs text-fg-subtle">
          Change too large to diff; showing before and after.
        </p>
        <CodeBlock code={file.before ?? ""} lang={lang} label="before" previewLines={20} />
        <CodeBlock code={file.after ?? ""} lang={lang} label="after" previewLines={20} />
      </div>
    );
  }
  const lines = file.lines;

  async function copy() {
    try {
      await navigator.clipboard.writeText(diffToText(lines));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  }

  return (
    <div className="overflow-hidden rounded-md border border-border bg-code">
      <div className="flex h-8 items-center gap-2 border-b border-border pr-1 pl-3 text-xs text-fg-subtle">
        <FileHeaderText file={file} />
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <DiffStat added={file.added} removed={file.removed} />
          <CopyButton copied={copied} onCopy={copy} />
        </span>
      </div>
      {lines.length === 0 ? (
        <p className="px-3 py-2.5 text-xs text-fg-subtle italic">
          {file.op === "delete" ? "File deleted." : "No line changes."}
        </p>
      ) : (
        <DiffBody lines={lines} wrap={prose} />
      )}
    </div>
  );
}

function FileHeaderText({ file }: { file: FileDiff }) {
  const op = OP_LABEL[file.op];
  return (
    <span className="flex min-w-0 items-center gap-2">
      {op ? <Badge tone={file.op === "add" ? "success" : "danger"}>{op}</Badge> : null}
      {file.moveTo ? <Badge tone="info">Renamed</Badge> : null}
      {file.replaceAll ? <Badge>Replace all</Badge> : null}
      <span className="min-w-0 truncate font-mono" title={file.path ?? undefined}>
        {file.path ? <RichText text={file.path} /> : "(unknown file)"}
        {file.moveTo ? (
          <>
            {" → "}
            <RichText text={file.moveTo} />
          </>
        ) : null}
      </span>
    </span>
  );
}

function DiffBody({ lines, wrap }: { lines: DiffLine[]; wrap: boolean }) {
  const [openFolds, setOpenFolds] = useState<ReadonlySet<number>>(() => new Set());
  const [showAll, setShowAll] = useState(false);
  const folded = useMemo(() => foldContext(lines), [lines]);
  const numbered = useMemo(() => lines.some((l) => l.oldNo !== null || l.newNo !== null), [lines]);
  const rows = useMemo(() => {
    const out: { key: string; line: FoldedLine; foldIndex: number | null }[] = [];
    folded.forEach((l, i) => {
      if (l.type === "fold" && openFolds.has(i))
        l.lines.forEach((inner, j) => {
          out.push({ key: `${i}.${j}`, line: inner, foldIndex: null });
        });
      else out.push({ key: String(i), line: l, foldIndex: l.type === "fold" ? i : null });
    });
    return out;
  }, [folded, openFolds]);
  const width = useMemo(() => {
    let max = 0;
    for (const l of lines) max = Math.max(max, l.oldNo ?? 0, l.newNo ?? 0);
    return `${String(max).length}ch`;
  }, [lines]);
  useReveal((category) => {
    const r = diffReveal(folded, openFolds, category);
    if (r.folds.size !== openFolds.size) setOpenFolds(r.folds);
    if (r.showAll) setShowAll(true);
  });
  const collapsible = rows.length > PREVIEW_ROWS + PREVIEW_SLACK;
  const visible = collapsible && !showAll ? rows.slice(0, PREVIEW_ROWS) : rows;

  return (
    <>
      <pre
        className={cn(
          "overflow-auto py-1.5 font-mono text-[12.5px] leading-5",
          wrap ? "break-words whitespace-pre-wrap" : "whitespace-pre",
        )}
        style={collapsible && showAll && rows.length > 400 ? { maxHeight: "48rem" } : undefined}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region must be keyboard reachable
        tabIndex={0}
      >
        <code className={cn("block", wrap ? "w-full" : "w-max min-w-full")}>
          {visible.map(({ key, line, foldIndex }) =>
            line.type === "fold" ? (
              <button
                key={key}
                type="button"
                onClick={() => setOpenFolds((s) => new Set(s).add(foldIndex as number))}
                className="diff-fold block w-full px-3 text-left text-fg-subtle select-none hover:text-fg"
              >
                {`⋯ ${line.count} unchanged ${line.count === 1 ? "line" : "lines"}`}
              </button>
            ) : line.type === "hunk" ? (
              <span key={key} className="diff-hunk block px-3 text-fg-subtle select-none">
                {line.text ? `@@ ${line.text}` : "⋯"}
              </span>
            ) : (
              <span
                key={key}
                className={cn(
                  "diff-line block pr-3",
                  line.type === "add" && "diff-add",
                  line.type === "del" && "diff-del",
                )}
              >
                {numbered ? (
                  <>
                    <span className="diff-ln" data-ln={line.oldNo ?? ""} style={{ width }} />
                    <span className="diff-ln" data-ln={line.newNo ?? ""} style={{ width }} />
                  </>
                ) : null}
                <span
                  className="diff-sign"
                  data-sign={line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
                />
                <RichText text={line.text} />
                {"\n"}
              </span>
            ),
          )}
        </code>
      </pre>
      {collapsible ? (
        <button
          type="button"
          onClick={() => setShowAll((s) => !s)}
          aria-expanded={showAll}
          className="flex w-full items-center justify-center border-t border-border py-1.5 text-xs font-medium text-fg-muted transition-colors hover:bg-bg-muted hover:text-fg"
        >
          {showAll ? "Show fewer lines" : `Show all ${rows.length.toLocaleString("en-US")} lines`}
        </button>
      ) : null}
    </>
  );
}
