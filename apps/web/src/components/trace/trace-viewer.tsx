"use client";

import type { Trace } from "@traces-host/format";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Spinner } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { ChevronDownIcon } from "@/components/ui/icons";
import { ApiClientError, api, errorMessage } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import { buildRows, estimateRowHeight, type TraceRow } from "@/lib/trace-rows";
import { RowView, type ViewerPrefs, ViewerPrefsContext } from "./message-parts";
import { RedactionNavigator, useRedactionNav } from "./redaction-nav";
import { RevealContext } from "./reveal";
import { WINDOWING_THRESHOLD, WindowedList, type WindowedListHandle } from "./windowed-list";

/**
 * Conversation viewer. Receives the canonical trace from the server when it is small, or fetches
 * it from /api/v1/traces/:id/content (owners also get drafts) for large traces.
 */
export function TraceViewer({
  traceId,
  initial,
  revision,
  redactionNav = false,
  pending = false,
}: {
  traceId: string;
  initial: Trace | null;
  /** Changes when the trace is re-processed or manually redacted → refetch. */
  revision: number;
  /** Prev/next redaction stepper in the toolbar (draft review). */
  redactionNav?: boolean;
  /** Show the owner's pending revision (`?revision=pending`) instead of the live one. */
  pending?: boolean;
}) {
  const [trace, setTrace] = useState<Trace | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const loadedRevision = useRef<number | null>(initial ? revision : null);

  useEffect(() => {
    if (initial && loadedRevision.current === revision) {
      setTrace(initial);
      return;
    }
    if (initial) {
      setTrace(initial);
      loadedRevision.current = revision;
      return;
    }
    let cancelled = false;
    setError(null);
    api<Trace>(
      `/traces/${encodeURIComponent(traceId)}/content${pending ? "?revision=pending" : ""}`,
    )
      .then((t) => {
        if (!cancelled) {
          setTrace(t);
          loadedRevision.current = revision;
        }
      })
      .catch((err) => {
        if (!cancelled)
          setError(
            err instanceof ApiClientError && err.status === 404
              ? "This trace is no longer available."
              : errorMessage(err),
          );
      });
    return () => {
      cancelled = true;
    };
  }, [traceId, initial, revision, pending]);

  if (error) {
    return (
      <Callout tone="danger" role="alert" title="Could not load the conversation">
        <p>{error}</p>
      </Callout>
    );
  }
  if (!trace) {
    return (
      <div
        className="flex items-center gap-2.5 rounded-lg border border-border px-4 py-10 text-sm text-fg-muted"
        aria-busy="true"
      >
        <Spinner className="text-fg-subtle" /> Loading conversation…
      </div>
    );
  }
  return <Conversation trace={trace} redactionNav={redactionNav} />;
}

function Conversation({ trace, redactionNav }: { trace: Trace; redactionNav: boolean }) {
  const { rows, turns, turnStarts } = useMemo(
    () => buildRows(trace.messages, trace.subagents),
    [trace],
  );
  const [prefs, setPrefs] = useState<ViewerPrefs>({
    tools: "default",
    expandReasoning: false,
    version: 0,
  });
  const handle = useRef<WindowedListHandle | null>(null);
  const onReady = useCallback((h: WindowedListHandle) => {
    handle.current = h;
  }, []);
  const listRef = useRef<HTMLDivElement>(null);
  const nav = useRedactionNav({ rows, enabled: redactionNav, listRef, handle });
  const reveal = nav.reveal;

  // Deep links: #turn-3 jumps to the third user turn.
  useEffect(() => {
    const go = () => {
      const m = /^#turn-(\d+)$/.exec(window.location.hash);
      if (!m) return;
      const idx = turnStarts[Number.parseInt(m[1]!, 10) - 1];
      if (idx !== undefined) requestAnimationFrame(() => handle.current?.scrollToIndex(idx));
    };
    go();
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, [turnStarts]);

  const getKey = useCallback((r: TraceRow) => r.key, []);
  // Always wrapped (null when not targeted) so a row doesn't remount when a jump targets it.
  const render = useCallback(
    (r: TraceRow, i: number) => (
      <RevealContext.Provider value={reveal?.row === i ? reveal.request : null}>
        <RowView row={r} />
      </RevealContext.Provider>
    ),
    [reveal],
  );
  // A continued assistant message sits closer to the one before it (they read as one reply).
  const gapAfter = useCallback(
    (i: number) => {
      const next = rows[i + 1];
      return next?.kind === "assistant" && next.continued ? 4 : 16;
    },
    [rows],
  );

  return (
    <ViewerPrefsContext.Provider value={prefs}>
      <div className="sticky top-14 z-20 mb-5 flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-header py-2.5 backdrop-blur-md">
        <span className="text-[13px] text-fg-subtle tabular-nums">
          {turns} {turns === 1 ? "turn" : "turns"} · {rows.length.toLocaleString("en-US")} blocks
          {rows.length > WINDOWING_THRESHOLD ? (
            <span className="sr-only"> (rendered progressively as you scroll)</span>
          ) : null}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {redactionNav ? <RedactionNavigator nav={nav} /> : null}
          {turns > 1 ? (
            <label className="relative">
              <span className="sr-only">Jump to turn</span>
              <select
                className="h-7 cursor-pointer appearance-none rounded-md border border-border bg-bg pr-7 pl-2.5 text-[13px] text-fg-muted transition-colors hover:border-border-strong hover:text-fg"
                defaultValue=""
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
                  const idx = turnStarts[n - 1];
                  if (idx !== undefined) {
                    history.replaceState(null, "", `#turn-${n}`);
                    handle.current?.scrollToIndex(idx);
                  }
                }}
              >
                <option value="" disabled>
                  Jump to turn
                </option>
                {turnStarts.map((start, i) => (
                  <option key={start} value={i + 1}>
                    Turn {i + 1}
                  </option>
                ))}
              </select>
              <ChevronDownIcon className="pointer-events-none absolute top-1/2 right-2 h-3.5 w-3.5 -translate-y-1/2 text-fg-subtle" />
            </label>
          ) : null}
          <ToggleChip
            pressed={prefs.expandReasoning}
            onClick={() =>
              setPrefs((p) => ({
                ...p,
                expandReasoning: !p.expandReasoning,
                version: p.version + 1,
              }))
            }
          >
            {prefs.expandReasoning ? "Collapse reasoning" : "Expand reasoning"}
          </ToggleChip>
          <ToggleChip
            pressed={prefs.tools === "expanded"}
            onClick={() =>
              setPrefs((p) => ({
                ...p,
                tools: p.tools === "expanded" ? "collapsed" : "expanded",
                version: p.version + 1,
              }))
            }
          >
            {prefs.tools === "expanded" ? "Collapse tools" : "Expand tools"}
          </ToggleChip>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="py-10 text-center text-sm text-fg-muted">This trace has no messages.</p>
      ) : (
        <div ref={listRef}>
          <WindowedList
            items={rows}
            getKey={getKey}
            estimate={estimateRowHeight}
            renderItem={render}
            gapAfter={gapAfter}
            onReady={onReady}
          />
        </div>
      )}
    </ViewerPrefsContext.Provider>
  );
}

function ToggleChip({
  pressed,
  onClick,
  children,
}: {
  pressed: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center rounded-md border px-2.5 text-[13px] transition-colors",
        pressed
          ? "border-border-strong bg-bg-muted text-fg"
          : "border-border bg-bg text-fg-muted hover:border-border-strong hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}
