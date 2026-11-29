"use client";

import type { Trace } from "@traces-host/format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Spinner } from "@/components/ui/button";
import { ApiClientError, api, errorMessage } from "@/lib/api-client";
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
      <div
        role="alert"
        className="rounded-xl border border-danger/40 bg-danger-subtle p-6 text-sm text-danger-text"
      >
        Could not load the conversation: {error}
      </div>
    );
  }
  if (!trace) {
    return (
      <div
        className="flex items-center gap-3 rounded-xl border border-border p-6 text-sm text-fg-muted"
        aria-busy="true"
      >
        <Spinner /> Loading conversation…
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
      <div className="sticky top-14 z-20 -mx-1 mb-4 flex flex-wrap items-center gap-2 border-b border-border bg-bg/90 px-1 py-2 backdrop-blur">
        <span className="text-sm text-fg-muted">
          {rows.length.toLocaleString("en-US")} blocks · {turns} {turns === 1 ? "turn" : "turns"}
          {rows.length > WINDOWING_THRESHOLD ? (
            <span className="sr-only"> (rendered progressively as you scroll)</span>
          ) : null}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {turns > 1 ? (
            <label className="flex items-center gap-1.5 text-sm text-fg-muted">
              <span className="sr-only sm:not-sr-only">Jump to</span>
              <select
                className="h-8 rounded-md border border-border-strong bg-bg px-2 text-sm text-fg"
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
                  turn…
                </option>
                {turnStarts.map((start, i) => (
                  <option key={start} value={i + 1}>
                    Turn {i + 1}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            aria-pressed={prefs.expandReasoning}
            onClick={() =>
              setPrefs((p) => ({
                ...p,
                expandReasoning: !p.expandReasoning,
                version: p.version + 1,
              }))
            }
          >
            {prefs.expandReasoning ? "Collapse reasoning" : "Expand reasoning"}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            aria-pressed={prefs.expandTools}
            onClick={() =>
              setPrefs((p) => ({ ...p, expandTools: !p.expandTools, version: p.version + 1 }))
            }
          >
            {prefs.expandTools ? "Collapse tools" : "Expand tools"}
          </Button>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-fg-muted">This trace has no messages.</p>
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
