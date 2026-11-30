"use client";

import type { Trace } from "@traces-host/format";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Spinner } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { CheckIcon, ChevronDownIcon } from "@/components/ui/icons";
import { ApiClientError, api, errorMessage } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import { buildRows, estimateRowHeight, type TraceRow } from "@/lib/trace-rows";
import { RowView, type ViewerPrefs, ViewerPrefsContext } from "./message-parts";
import { WINDOWING_THRESHOLD, WindowedList, type WindowedListHandle } from "./windowed-list";

/**
 * Conversation viewer. Receives the canonical trace from the server when it is small, or fetches
 * it from /api/v1/traces/:id/content (owners also get drafts) for large traces.
 */
export function TraceViewer({
  traceId,
  initial,
  revision,
}: {
  traceId: string;
  initial: Trace | null;
  /** Changes when the trace is re-processed or manually redacted → refetch. */
  revision: number;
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
    api<Trace>(`/traces/${encodeURIComponent(traceId)}/content`)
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
  }, [traceId, initial, revision]);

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
        className="flex items-center gap-2.5 rounded-md bg-surface-container-low px-4 py-10 text-body-medium text-on-surface-variant"
        aria-busy="true"
      >
        <Spinner className="text-on-surface-subtle" /> Loading conversation…
      </div>
    );
  }
  return <Conversation trace={trace} />;
}

function Conversation({ trace }: { trace: Trace }) {
  const { rows, turns, turnStarts } = useMemo(
    () => buildRows(trace.messages, trace.subagents),
    [trace],
  );
  const [prefs, setPrefs] = useState<ViewerPrefs>({
    expandTools: false,
    expandReasoning: false,
    version: 0,
  });
  const handle = useRef<WindowedListHandle | null>(null);
  const onReady = useCallback((h: WindowedListHandle) => {
    handle.current = h;
  }, []);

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
  const render = useCallback((r: TraceRow) => <RowView row={r} />, []);

  return (
    <ViewerPrefsContext.Provider value={prefs}>
      <div className="sticky top-16 z-20 mb-5 flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-outline-variant bg-surface py-2.5">
        <span className="text-body-medium text-on-surface-subtle tabular-nums">
          {turns} {turns === 1 ? "turn" : "turns"} · {rows.length.toLocaleString("en-US")} blocks
          {rows.length > WINDOWING_THRESHOLD ? (
            <span className="sr-only"> (rendered progressively as you scroll)</span>
          ) : null}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {turns > 1 ? (
            <label className="relative">
              <span className="sr-only">Jump to turn</span>
              <select
                className="state-layer h-8 cursor-pointer appearance-none rounded-sm border border-outline-variant bg-transparent pr-8 pl-3 text-label-large text-on-surface-variant"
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
              <ChevronDownIcon className="pointer-events-none absolute top-1/2 right-2.5 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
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
            pressed={prefs.expandTools}
            onClick={() =>
              setPrefs((p) => ({ ...p, expandTools: !p.expandTools, version: p.version + 1 }))
            }
          >
            {prefs.expandTools ? "Collapse tools" : "Expand tools"}
          </ToggleChip>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="py-10 text-center text-body-medium text-on-surface-variant">
          This trace has no messages.
        </p>
      ) : (
        <WindowedList
          items={rows}
          getKey={getKey}
          estimate={estimateRowHeight}
          renderItem={render}
          onReady={onReady}
        />
      )}
    </ViewerPrefsContext.Provider>
  );
}

/** M3 filter chip: outlined at rest, secondary-container with a check when selected. */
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
        "state-layer inline-flex h-8 items-center gap-2 rounded-sm border px-3 text-label-large",
        pressed
          ? "border-transparent bg-secondary-container pl-2 text-on-secondary-container"
          : "border-outline-variant text-on-surface-variant",
      )}
    >
      {pressed ? <CheckIcon className="h-[18px] w-[18px]" /> : null}
      {children}
    </button>
  );
}
